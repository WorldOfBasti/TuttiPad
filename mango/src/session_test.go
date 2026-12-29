package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func TestUSBSelectionStagesTheExactBytesCheckedByTheLeader(t *testing.T) {
	s := newSession(t.TempDir())
	s.usbDir = t.TempDir()
	leader := identity{newID(), "test"}
	s.clients[leader.tab] = &client{identity: leader, updates: make(chan []byte, 1)}
	s.setLeader(leader)
	defer func() { s.discardStage(); s.work.close() }()
	serve := handler(s)
	const name = "Zweites Stück #2 & 50%.pdf"
	const relative = "Big Band/" + name
	const original = "original bytes"
	if err := os.Mkdir(s.usbDir+"/Big Band", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.usbDir+"/"+relative, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("Big Band", s.usbDir+"/link"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(relative, s.usbDir+"/link.pdf"); err != nil {
		t.Fatal(err)
	}
	request := func(file, id, secret string) *httptest.ResponseRecorder {
		endpoint := "stage"
		if id != "" {
			endpoint = "document"
		}
		r := httptest.NewRequest("POST", "http://"+address+"/api/"+endpoint, nil)
		r.RemoteAddr = "192.168.8.11:40000"
		r.Header.Set("X-TuttiPad-Tab", leader.tab)
		r.AddCookie(&http.Cookie{Name: "tuttipad-leader", Value: secret})
		r.Header.Set("Content-Type", "application/pdf")
		r.Header.Set("X-TuttiPad-USB", url.PathEscape(file))
		r.Header.Set("X-TuttiPad-Stage", id)
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, r)
		return w
	}
	if request(relative, "", "wrong").Code != 403 {
		t.Fatal("Only the leader may import a USB file")
	}
	for _, file := range []string{"../outside.pdf", "/absolute.pdf", "other.txt", ".hidden.pdf", "Big Band/.hidden.pdf", "link.pdf", "link/" + name} {
		if res := request(file, "", leader.secret); res.Code < 400 || s.staged != nil {
			t.Fatalf("Unexpected import of %q", file)
		}
	}
	res := request(relative, "", leader.secret)
	id := res.Header().Get("X-TuttiPad-Stage")
	if res.Code != 200 || id == "" || res.Body.String() != original || s.work != nil {
		t.Fatal("Expected a private copy for validation", res.Code)
	}
	if err := os.Remove(s.usbDir + "/" + relative); err != nil {
		t.Fatal(err)
	}
	if request("", id, leader.secret).Code != 204 {
		t.Fatal("Could not publish the checked snapshot")
	}
	p := s.work.find(id)
	if p == nil || p.Name != name || p.Fingerprint != fmt.Sprintf("%x", sha256.Sum256([]byte(original))) {
		t.Fatal("The validated document and shared metadata differ")
	}
	if request(relative, "", leader.secret).Code != 404 || s.work.find(id) != p {
		t.Fatal("A missing file changed the shared score")
	}
}

func TestReplaceStalledLeaderStream(t *testing.T) {
	s := newSession(t.TempDir())
	leader := identity{newID(), "test"}
	s.setLeader(leader)
	server := httptest.NewServer(http.HandlerFunc(s.events))
	defer server.Close()
	httpClient := &http.Client{Timeout: 3 * time.Second}
	view := newID()
	connect := func() io.ReadCloser {
		req, _ := http.NewRequest("GET", server.URL+"?tab="+leader.tab+"&view="+view, nil)
		req.AddCookie(&http.Cookie{Name: "tuttipad-leader", Value: leader.secret})
		res, err := httpClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		lines := bufio.NewScanner(res.Body)
		for lines.Scan() {
			if data, ok := strings.CutPrefix(lines.Text(), "data: {"); ok {
				var state snapshot
				if json.Unmarshal([]byte("{"+data), &state) == nil && state.Clients == 1 && state.Role == "leader" {
					return res.Body
				}
				break
			}
		}
		res.Body.Close()
		t.Fatal("Replacement did not keep a single leader")
		return nil
	}
	first := connect()
	defer first.Close()
	second := connect()
	defer second.Close()
	if _, err := io.Copy(io.Discard, first); err != nil {
		t.Fatal("Old connection did not close", err)
	}
	s.Lock()
	defer s.Unlock()
	if s.clients[leader.tab] == nil || s.release != nil {
		t.Fatal("Old connection removed its replacement")
	}
}

func TestPreviewDuringUploadAndCancellation(t *testing.T) {
	s := newSession(t.TempDir())
	leader := identity{newID(), "test"}
	s.clients[leader.tab] = &client{identity: leader, updates: make(chan []byte, 1)}
	s.setLeader(leader)
	serve := handler(s)
	token := newID()
	request := func(method, path, mime string, body io.Reader) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://"+address+"/api/"+path, body)
		r.RemoteAddr = "192.168.8.11:40000"
		r.Header.Set("X-TuttiPad-Tab", leader.tab)
		r.AddCookie(&http.Cookie{Name: "tuttipad-leader", Value: leader.secret})
		r.Header.Set("X-TuttiPad-Preview", token)
		r.Header.Set("Content-Type", mime)
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, r)
		return w
	}
	var sheet bytes.Buffer
	if err := jpeg.Encode(&sheet, image.NewGray(image.Rect(0, 0, 4, 4)), nil); err != nil {
		t.Fatal(err)
	}
	reader, writer := io.Pipe()
	defer writer.Close()
	done := make(chan int, 1)
	go func() { done <- request("POST", "stage", "application/pdf", reader).Code }()
	if _, err := io.WriteString(writer, "first bytes"); err != nil {
		t.Fatal(err)
	}
	s.Lock()
	p := s.pending
	s.Unlock()
	if p == nil || p.Ready {
		t.Fatal("Missing upload announcement")
	}
	get := func() *httptest.ResponseRecorder { return request("GET", "preview?id="+p.ID, "", nil) }
	send := func(body io.Reader) int { return request("POST", "preview", "image/jpeg", body).Code }
	if get().Code != 404 || send(strings.NewReader("invalid")) != 400 ||
		send(bytes.NewReader(make([]byte, (192<<10)+1))) != 413 {
		t.Fatal("Unchecked or oversized image")
	}
	if send(bytes.NewReader(sheet.Bytes())) != 204 || !bytes.Equal(get().Body.Bytes(), sheet.Bytes()) {
		t.Fatal("First sheet unavailable during upload")
	}
	if send(nil) != 204 || get().Code != 404 || send(bytes.NewReader(sheet.Bytes())) != 409 {
		t.Fatal("Cancelled preview stayed accessible")
	}
	writer.Close()
	if <-done != 409 || s.staged != nil || s.work != nil || s.pending != nil {
		t.Fatal("Cancelled upload survived")
	}
}

func TestUSBUploadIsTemporaryAndAtomic(t *testing.T) {
	s := newSession(t.TempDir())
	defer func() { s.work.close() }()
	leader := identity{newID(), "test"}
	s.clients[leader.tab] = &client{identity: leader, updates: make(chan []byte, 1)}
	s.setLeader(leader)
	serve := handler(s)
	send := func(body io.Reader, secret string) int {
		req := httptest.NewRequest("POST", "http://"+address+"/api/document", body)
		req.RemoteAddr = "192.168.8.11:40000"
		req.Header.Set("X-TuttiPad-Tab", leader.tab)
		req.Header.Set("Content-Type", "application/pdf")
		req.AddCookie(&http.Cookie{Name: "tuttipad-leader", Value: secret})
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, req)
		return w.Code
	}
	if send(strings.NewReader("one"), "wrong") != 403 || s.work != nil {
		t.Fatal("Upload without leader cookie")
	}
	if send(strings.NewReader("one"), leader.secret) != 204 {
		t.Fatal("First upload failed")
	}
	original := s.work
	if entries, err := os.ReadDir(s.dir); err != nil || len(entries) != 0 {
		t.Fatal("A visible file remained", entries, err)
	}
	if send(strings.NewReader(""), leader.secret) != 400 || s.work != original {
		t.Fatal("Empty upload replaced the score")
	}
	reader, writer := io.Pipe()
	done := make(chan int, 1)
	go func() { done <- send(reader, leader.secret) }()
	if _, err := io.WriteString(writer, "next"); err != nil {
		t.Fatal(err)
	}
	if send(strings.NewReader("concurrent"), leader.secret) != 409 {
		t.Fatal("Parallel upload accepted")
	}
	s.Lock()
	s.setLeader(identity{})
	s.Unlock()
	writer.Close()
	if <-done != 403 || s.work != original {
		t.Fatal("Stale upload replaced the score")
	}
	got := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "http://"+address+"/api/document?id="+original.Parts[0].ID, nil)
	req.RemoteAddr = "192.168.8.10:40000"
	serve.ServeHTTP(got, req)
	if got.Code != 200 || got.Body.String() != "one" {
		t.Fatal("Original score unavailable")
	}
}

func TestOnlyLocalRehearsalAddress(t *testing.T) {
	serve := handler(newSession(t.TempDir()))
	for _, c := range []struct {
		host, remote string
		want         int
	}{
		{address, "192.168.8.11:40000", 200},
		{address, "192.168.80.11:40000", 403},
		{"other.invalid:4173", "192.168.8.11:40000", 403},
	} {
		req := httptest.NewRequest("GET", "http://"+c.host+"/api/status", nil)
		req.RemoteAddr = c.remote
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, req)
		if w.Code != c.want {
			t.Fatalf("%v got %d", c, w.Code)
		}
	}
}

func TestUnknownStartupFileStaysPrivate(t *testing.T) {
	s := newSession(t.TempDir())
	path := s.dir + "/demo-1MiB.pdf"
	if err := os.WriteFile(path, make([]byte, 1<<20), 0600); err != nil {
		t.Fatal(err)
	}
	s.loadDemo(path)
	if s.work != nil {
		t.Fatal("Unverified file became the start document")
	}
}
