package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const maxFile = 10 << 20
const maxWork = 50 << 20

type work struct {
	ID    string  `json:"id"`
	Title string  `json:"title"`
	Parts []*part `json:"parts"`
	demo  bool
}
type part struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	MIME        string `json:"mime"`
	Fingerprint string `json:"fingerprint"`
	file        *os.File
	digest      chan string
	Size        int64 `json:"size"`
}

func (a *work) find(id string) *part {
	if a != nil {
		for _, p := range a.Parts {
			if p.ID == id {
				return p
			}
		}
	}
	return nil
}
func (a *work) close() {
	if a != nil {
		for _, p := range a.Parts {
			p.file.Close()
		}
	}
}

// Only the generated 1 MiB fixture may be made public automatically at boot.
func (s *session) loadDemo(name string) {
	f, err := os.Open(name)
	if err != nil {
		log.Print("Demo file not found.")
		return
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, (1<<20)+1))
	sum := fmt.Sprintf("%x", h.Sum(nil))
	if err != nil || n != 1<<20 || sum != "4b17221e6bea7067121bd1f5501727658e2465737a8eb6afb9314c32040a01c0" {
		f.Close()
		log.Print("Skipped unrecognized demo file.")
		return
	}
	p := &part{ID: newID(), Name: "demo-1MiB.pdf", MIME: "application/pdf", Fingerprint: sum, file: f, Size: n}
	s.work = &work{ID: newID(), Parts: []*part{p}, demo: true}
}

func (s *session) download(w http.ResponseWriter, r *http.Request) {
	s.Lock()
	p := s.work.find(r.URL.Query().Get("id"))
	if p == nil {
		empty := s.work == nil
		s.Unlock()
		if empty {
			http.Error(w, "No file available.", 404)
		} else {
			http.Error(w, "The piece has changed.", 409)
		}
		return
	}
	// A replacement may close the session's descriptor during this download.
	fd, err := syscall.Dup(int(p.file.Fd()))
	s.Unlock()
	if err != nil {
		http.Error(w, "Could not read the file.", 503)
		return
	}
	file := os.NewFile(uintptr(fd), "score")
	defer file.Close()
	http.NewResponseController(w).SetWriteDeadline(time.Now().Add(90 * time.Second))
	w.Header().Set("Content-Type", p.MIME)
	w.Header().Set("Content-Disposition", "attachment")
	// Each reader has its own offset, including concurrent PDF range requests.
	http.ServeContent(w, r, "", time.Time{}, io.NewSectionReader(file, 0, p.Size))
}

type uploadError struct {
	code    int
	message string
}

func (e uploadError) Error() string { return e.message }

// The Mango mounts the stick synchronously. Only use tmpfs when the entire
// upload fits and there is headroom for the router and concurrent downloads.
func canSpool(dir string, size int64) bool {
	if dir == "" || size <= 0 || size > maxFile {
		return false
	}
	var fs syscall.Statfs_t
	if syscall.Statfs(dir, &fs) != nil || uint64(fs.Bavail)*uint64(fs.Bsize) < uint64(size)+(16<<20) {
		return false
	}
	info, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return false
	}
	_, available, ok := strings.Cut(string(info), "MemAvailable:")
	var kb int64
	if ok {
		fmt.Sscan(available, &kb)
	}
	return kb*1024 >= size+(32<<20)
}

func (s *session) storePart(name, mime string, src io.Reader, remaining, sizeHint int64, usb bool) (*part, error) {
	if mime != "application/pdf" && mime != "image/png" && mime != "image/jpeg" {
		return nil, uploadError{415, "Choose a PDF, PNG or JPEG file."}
	}
	if name == "" || utf8.RuneCountInString(name) > 255 {
		return nil, uploadError{400, "Invalid file name."}
	}
	var file *os.File
	var err error
	if mime == "application/pdf" && canSpool(s.ramDir, sizeHint) {
		file, err = os.CreateTemp(s.ramDir, "part-")
	}
	if file == nil {
		file, err = os.CreateTemp(s.dir, "part-")
	}
	if err != nil {
		return nil, err
	}
	// Unlink before writing any user content. The kernel frees the space on
	// the last close, even after an interrupted upload or service restart.
	if err = os.Remove(file.Name()); err != nil {
		file.Close()
		return nil, err
	}
	var size int64
	var digest string
	limited := io.LimitReader(src, min(maxFile, remaining)+1)
	if usb {
		size, err = io.Copy(file, limited)
	} else {
		h := sha256.New()
		out := bufio.NewWriterSize(file, 256<<10)
		size, err = io.Copy(io.MultiWriter(out, h), limited)
		if err == nil {
			err = out.Flush()
		}
		digest = fmt.Sprintf("%x", h.Sum(nil))
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	if size == 0 {
		file.Close()
		return nil, uploadError{400, "File is empty."}
	}
	if size > maxFile || size > remaining {
		file.Close()
		return nil, uploadError{413, "Maximum size is 10 MiB per file and 50 MiB per piece."}
	}
	return &part{ID: newID(), Name: name, MIME: mime, Fingerprint: digest, Size: size, file: file}, nil
}

// Only the read-only library mount is eligible. Snapshot the selected file
// before validation so a removed or replaced stick cannot change the score.
func (s *session) readUSB(a *work, encoded string) error {
	invalid := uploadError{400, "Invalid file selection."}
	missing := uploadError{404, "Could not read the file."}
	name, err := url.PathUnescape(encoded)
	if s.usbDir == "" || err != nil || !fs.ValidPath(name) || !strings.EqualFold(path.Ext(name), ".pdf") ||
		strings.HasPrefix(name, ".") || strings.Contains(name, "/.") || strings.Contains(name, `\`) ||
		strings.IndexFunc(name, func(r rune) bool { return r < 32 }) >= 0 {
		return invalid
	}
	root, err := os.OpenRoot(s.usbDir)
	if err != nil {
		return missing
	}
	defer root.Close()
	for i := range name {
		if name[i] == '/' {
			if dir, err := root.Lstat(name[:i]); err != nil || !dir.IsDir() {
				return missing
			}
		}
	}
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() {
		return missing
	}
	if info.Size() > maxFile {
		return uploadError{413, "Maximum file size is 10 MiB."}
	}
	file, err := root.Open(name)
	if err != nil {
		return missing
	}
	defer file.Close()
	p, err := s.storePart(path.Base(name), "application/pdf", file, maxFile, info.Size(), true)
	if err != nil {
		return err
	}
	if p.Size != info.Size() {
		p.file.Close()
		return missing
	}
	a.Parts = []*part{p}
	return nil
}

func (s *session) readParts(a *work, r *http.Request) error {
	mime := r.Header.Get("Content-Type")
	if !strings.HasPrefix(mime, "multipart/form-data;") {
		if r.ContentLength > maxFile {
			return uploadError{413, "Maximum file size is 10 MiB."}
		}
		name, err := url.PathUnescape(r.Header.Get("X-File-Name"))
		if err != nil {
			return uploadError{400, "Invalid file name."}
		}
		if name == "" {
			name = "Document"
		}
		p, err := s.storePart(name, mime, r.Body, maxFile, r.ContentLength, false)
		if err == nil {
			a.Parts = []*part{p}
		}
		return err
	}
	reader, err := r.MultipartReader()
	if err != nil {
		return uploadError{400, "Invalid file selection."}
	}
	remaining := int64(maxWork)
	for {
		f, err := reader.NextPart()
		if err == io.EOF && len(a.Parts) > 0 {
			return nil
		}
		if err != nil || f.FormName() != "file" || len(a.Parts) >= 32 {
			return uploadError{400, "Choose between 1 and 32 parts."}
		}
		p, err := s.storePart(f.FileName(), f.Header.Get("Content-Type"), f, remaining, 0, false)
		if err != nil {
			return err
		}
		remaining -= p.Size
		a.Parts = append(a.Parts, p)
	}
}

// Announce an upload immediately, without exposing the staged PDF. The
// leader can send a small, checked first sheet while the PDF is in flight.
type transfer struct {
	ID    string `json:"id"`
	Ready bool   `json:"ready"`
	token string
	image []byte
}

func (s *session) preview(w http.ResponseWriter, r *http.Request) {
	s.Lock()
	p := s.pending
	if r.Method != http.MethodPost {
		if p == nil || p.ID != r.URL.Query().Get("id") || !p.Ready {
			s.Unlock()
			http.NotFound(w, r)
			return
		}
		s.Unlock()
		w.Header().Set("Content-Type", "image/jpeg")
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(p.image))
		return
	}
	if !s.authorized(r) {
		s.Unlock()
		http.Error(w, "Only the leader can change this.", 403)
		return
	}
	if p == nil || p.token != r.Header.Get("X-TuttiPad-Preview") {
		s.Unlock()
		http.Error(w, "The piece has changed.", 409)
		return
	}
	if r.ContentLength == 0 {
		s.discardStage()
		s.broadcast()
		s.Unlock()
		w.WriteHeader(204)
		return
	}
	s.Unlock()
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 192<<10))
	if err != nil {
		http.Error(w, "File too large.", 413)
		return
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width > 1800 || cfg.Height > 1800 || r.Header.Get("Content-Type") != "image/jpeg" {
		http.Error(w, "Invalid preview.", 400)
		return
	}
	s.Lock()
	defer s.Unlock()
	if !s.authorized(r) || s.pending != p || p.Ready {
		http.Error(w, "The piece has changed.", 409)
		return
	}
	p.image, p.Ready = data, true
	s.broadcast()
	w.WriteHeader(204)
}

// A staged upload is private until the leader finishes checking every page.
// The session lock protects the file and its expiry timer.
func (s *session) discardStage() {
	s.pending = nil
	if s.staged != nil {
		s.expiry.Stop()
		s.staged.close()
		s.staged = nil
	}
}

func (s *session) publish(next *work) {
	s.pending = nil
	s.work.close()
	s.work = next
	s.positions = map[string]position{}
	s.broadcast()
}

// Deliver the snapshot first. The PDF check in the browser can then run
// alongside the SHA-256 calculation, without a second trip over Wi-Fi.
func (p *part) sendSnapshot(w http.ResponseWriter) {
	defer close(p.digest)
	ctl := http.NewResponseController(w)
	ctl.SetWriteDeadline(time.Now().Add(90 * time.Second))
	w.Header().Set("Content-Type", p.MIME)
	w.Header().Set("Content-Length", fmt.Sprint(p.Size))
	if n, err := io.Copy(w, io.NewSectionReader(p.file, 0, p.Size)); err != nil || n != p.Size {
		return
	}
	ctl.Flush()
	h := sha256.New()
	if n, err := io.Copy(h, io.NewSectionReader(p.file, 0, p.Size)); err == nil && n == p.Size {
		p.digest <- fmt.Sprintf("%x", h.Sum(nil))
	}
}

// Called with the session locked, like the role and upload checks.
func (s *session) commit(w http.ResponseWriter, r *http.Request, id string) {
	defer s.Unlock()
	if s.staged == nil || s.staged.Parts[0].ID != id {
		http.Error(w, "The piece has changed.", 409)
		return
	}
	// A USB snapshot is hashed while the leader checks the PDF.
	// Never wait for the checksum with the page-turn lock held.
	next := s.staged
	if p := next.Parts[0]; p.digest != nil {
		s.uploading = true
		s.Unlock()
		digest := <-p.digest
		s.Lock()
		s.uploading = false
		if s.staged != next || !s.authorized(r) {
			http.Error(w, "The piece has changed.", 409)
			return
		}
		if digest == "" || r.Context().Err() != nil {
			s.discardStage()
			s.broadcast()
			http.Error(w, "Could not read the file.", 503)
			return
		}
		p.Fingerprint = digest
	}
	s.expiry.Stop()
	s.publish(s.staged)
	s.staged = nil
	w.WriteHeader(204)
}

func (s *session) upload(w http.ResponseWriter, r *http.Request) {
	s.Lock()
	if !s.authorized(r) {
		s.Unlock()
		http.Error(w, "Only the leader can change this.", 403)
		return
	}
	if s.uploading {
		s.Unlock()
		http.Error(w, "Upload in progress.", 409)
		return
	}
	staging := r.URL.Path == "/api/stage"
	if id := r.Header.Get("X-TuttiPad-Stage"); !staging && id != "" {
		s.commit(w, r, id)
		return
	}
	usb := r.Header.Get("X-TuttiPad-USB")
	if (staging && r.Header.Get("Content-Type") != "application/pdf") || (usb != "" && (!staging || r.ContentLength != 0)) {
		s.Unlock()
		http.Error(w, "Invalid file selection.", 400)
		return
	}
	title, err := url.PathUnescape(r.Header.Get("X-Work-Title"))
	title = strings.TrimSpace(title)
	if err != nil || utf8.RuneCountInString(title) > 120 {
		s.Unlock()
		http.Error(w, "Invalid piece title.", 400)
		return
	}
	next := &work{ID: newID(), Title: title}
	hadPending := s.pending != nil
	s.discardStage()
	s.uploading = true
	token := r.Header.Get("X-TuttiPad-Preview")
	announce := staging && tabIDPattern.MatchString(token)
	if announce {
		s.pending = &transfer{ID: next.ID, token: token}
	}
	if announce || hadPending {
		s.broadcast()
	}
	s.Unlock()

	r.Body = http.MaxBytesReader(w, r.Body, maxWork+(64<<10))
	if usb != "" {
		err = s.readUSB(next, usb)
	} else {
		err = s.readParts(next, r)
	}
	s.Lock()
	s.uploading = false
	if err != nil || !s.authorized(r) || (announce && s.pending == nil) {
		defer s.Unlock()
		next.close()
		if s.pending != nil {
			s.pending = nil
			s.broadcast()
		}
		var invalid uploadError
		var tooLarge *http.MaxBytesError
		switch {
		case !s.authorized(r):
			http.Error(w, "The leader has changed.", 403)
		case err == nil:
			http.Error(w, "The piece has changed.", 409)
		case errors.As(err, &invalid):
			http.Error(w, invalid.message, invalid.code)
		case errors.As(err, &tooLarge):
			http.Error(w, "Piece too large.", 413)
		default:
			http.Error(w, "Could not write the file. Check the USB drive.", 507)
		}
		return
	}
	if staging {
		s.staged = next
		s.expiry = time.AfterFunc(2*time.Minute, func() {
			s.Lock()
			defer s.Unlock()
			if s.staged == next {
				s.discardStage()
				s.broadcast()
			}
		})
		p := next.Parts[0]
		w.Header().Set("X-TuttiPad-Stage", p.ID)
		if usb != "" {
			p.digest = make(chan string, 1)
			s.Unlock()
			p.sendSnapshot(w)
			return
		}
	} else {
		s.publish(next)
	}
	s.Unlock()
	w.WriteHeader(204)
}
