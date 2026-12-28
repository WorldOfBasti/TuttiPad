package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestUSBUploadIsTemporaryAndAtomic(t *testing.T) {
	s := newSession(t.TempDir())
	defer func() { s.work.close() }()
	leader := identity{newID(), "test"}
	s.clients[leader.tab] = &client{leader, make(chan []byte, 1)}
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
