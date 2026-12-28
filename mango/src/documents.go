package main

import (
	"bufio"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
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
	size        int64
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
	p := &part{ID: newID(), Name: "demo-1MiB.pdf", MIME: "application/pdf", Fingerprint: sum, file: f, size: n}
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
	w.Header().Set("Content-Length", strconv.FormatInt(p.size, 10))
	w.Header().Set("Content-Disposition", "attachment")
	io.Copy(w, io.NewSectionReader(file, 0, p.size))
}

type uploadError struct {
	code    int
	message string
}

func (e uploadError) Error() string { return e.message }

func (s *session) storePart(name, mime string, src io.Reader, remaining int64) (*part, error) {
	if mime != "application/pdf" && mime != "image/png" && mime != "image/jpeg" {
		return nil, uploadError{415, "Choose a PDF, PNG or JPEG file."}
	}
	if name == "" || utf8.RuneCountInString(name) > 255 {
		return nil, uploadError{400, "Invalid file name."}
	}
	file, err := os.CreateTemp(s.dir, "part-")
	if err != nil {
		return nil, err
	}
	// Unlink before writing any user content. The kernel frees the space on
	// the last close, even after an interrupted upload or service restart.
	if err = os.Remove(file.Name()); err != nil {
		file.Close()
		return nil, err
	}
	h := sha256.New()
	out := bufio.NewWriterSize(file, 256<<10)
	size, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(src, min(maxFile, remaining)+1))
	if err == nil {
		err = out.Flush()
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
	return &part{ID: newID(), Name: name, MIME: mime, Fingerprint: fmt.Sprintf("%x", h.Sum(nil)), size: size, file: file}, nil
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
		p, err := s.storePart(name, mime, r.Body, maxFile)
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
		p, err := s.storePart(f.FileName(), f.Header.Get("Content-Type"), f, remaining)
		if err != nil {
			return err
		}
		remaining -= p.size
		a.Parts = append(a.Parts, p)
	}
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
	s.uploading = true
	s.Unlock()
	defer func() { s.Lock(); s.uploading = false; s.Unlock() }()
	title, err := url.PathUnescape(r.Header.Get("X-Work-Title"))
	title = strings.TrimSpace(title)
	if err != nil || utf8.RuneCountInString(title) > 120 {
		http.Error(w, "Invalid piece title.", 400)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxWork+(64<<10))
	next := &work{ID: newID(), Title: title}
	if err := s.readParts(next, r); err != nil {
		next.close()
		var invalid uploadError
		var tooLarge *http.MaxBytesError
		switch {
		case errors.As(err, &invalid):
			http.Error(w, invalid.message, invalid.code)
		case errors.As(err, &tooLarge):
			http.Error(w, "Piece too large.", 413)
		default:
			http.Error(w, "Could not write the file. Check the USB drive.", 507)
		}
		return
	}
	s.Lock()
	defer s.Unlock()
	// Each new leader has a fresh secret. Recheck after the slow USB write.
	if !s.authorized(r) {
		next.close()
		http.Error(w, "The leader has changed.", 403)
		return
	}
	s.work.close()
	s.work = next
	s.positions = map[string]position{}
	s.broadcast()
	w.WriteHeader(204)
}
