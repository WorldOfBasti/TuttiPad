package main

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sync"
	"time"
)

type position struct {
	Page   int     `json:"page"`
	Offset float64 `json:"offset"`
	Seq    uint64  `json:"seq"`
}
type snapshot struct {
	Work      *work               `json:"work"`
	Positions map[string]position `json:"positions"`
	Mode      string              `json:"mode"`
	Clients   int                 `json:"clients"`
	Role      string              `json:"role"`
	CanLead   bool                `json:"canLead"`
}
type identity struct{ tab, secret string }
type client struct {
	identity
	updates chan []byte
}
type session struct {
	sync.Mutex
	dir       string
	clients   map[string]*client
	leader    identity
	release   *time.Timer
	work      *work
	positions map[string]position
	mode      string
	sequence  uint64
	uploading bool
}

func newSession(dir string) *session {
	return &session{dir: dir, clients: make(map[string]*client), mode: "self", positions: map[string]position{}}
}
func (s *session) routes(m *http.ServeMux) {
	m.HandleFunc("GET /api/events", s.events)
	m.HandleFunc("GET /api/document", s.download)
	m.HandleFunc("POST /api/role", s.role)
	m.HandleFunc("POST /api/position", s.position)
	m.HandleFunc("POST /api/document", s.upload)
	m.HandleFunc("GET /api/status", func(w http.ResponseWriter, r *http.Request) {
		s.Lock()
		idle := len(s.clients) == 0 && s.leader.tab == "" && !s.uploading && (s.work == nil || s.work.demo)
		count := len(s.clients)
		s.Unlock()
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"clients":%d,"readyForTest":%t}`, count, idle)
	})
}

var tabIDPattern = regexp.MustCompile(`^[a-f0-9-]{36}$`)

func newID() string {
	var b [16]byte
	rand.Read(b[:])
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
func tabID(r *http.Request) string {
	if tab := r.Header.Get("X-TuttiPad-Tab"); tab != "" {
		return tab
	}
	// Cached clients may still send the original header until they reload.
	return r.Header.Get("X-Probe-Tab")
}

func cookie(r *http.Request) string {
	if c, err := r.Cookie("tuttipad-leader"); err == nil {
		return c.Value
	}
	return ""
}
func (s *session) authorized(r *http.Request) bool {
	id := identity{tabID(r), cookie(r)}
	c := s.clients[id.tab]
	return c != nil && c.identity == id && id == s.leader
}

// All state transitions hold the lock. A slow reader gets the newest complete
// snapshot, without delaying page turns for the rest of the rehearsal.
func (s *session) broadcast() {
	state := snapshot{Work: s.work, Mode: s.mode, Positions: s.positions, Clients: len(s.clients), CanLead: s.leader.tab == ""}
	var player, leader []byte
	for _, c := range s.clients {
		msg := &player
		state.Role = "player"
		if c.identity == s.leader {
			msg = &leader
			state.Role = "leader"
		}
		if *msg == nil {
			*msg, _ = json.Marshal(state)
		}
		select {
		case <-c.updates:
		default:
		}
		c.updates <- *msg
	}
}
func (s *session) setLeader(id identity) {
	if s.release != nil {
		s.release.Stop()
		s.release = nil
	}
	s.leader = id
	s.mode = "self"
	s.positions = map[string]position{}
	s.broadcast()
}
func (s *session) disconnect(c *client) {
	s.Lock()
	defer s.Unlock()
	delete(s.clients, c.tab)
	if c.identity == s.leader {
		s.release = time.AfterFunc(5*time.Second, func() {
			s.Lock()
			defer s.Unlock()
			active := s.clients[c.tab]
			if s.leader == c.identity && (active == nil || active.identity != s.leader) {
				s.setLeader(identity{})
			}
		})
	}
	s.broadcast()
}

func (s *session) events(w http.ResponseWriter, r *http.Request) {
	tab := r.URL.Query().Get("tab")
	if !tabIDPattern.MatchString(tab) {
		http.Error(w, "Invalid tab ID.", 400)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	s.Lock()
	if s.clients[tab] != nil {
		s.Unlock()
		time.Sleep(100 * time.Millisecond)
		s.Lock()
		if s.clients[tab] != nil {
			s.Unlock()
			fmt.Fprintf(w, "event: newtab\ndata: %s\n\n", newID())
			return
		}
	}
	if len(s.clients) >= 64 {
		s.Unlock()
		http.Error(w, "Rehearsal is full.", 503)
		return
	}
	c := &client{identity{tab, cookie(r)}, make(chan []byte, 1)}
	s.clients[tab] = c
	if c.identity == s.leader && s.release != nil {
		s.release.Stop()
		s.release = nil
	}
	s.broadcast()
	s.Unlock()
	defer s.disconnect(c)
	ctl := http.NewResponseController(w)
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	io.WriteString(w, "retry: 1000\n\n")
	for {
		select {
		case <-r.Context().Done():
			return
		case msg := <-c.updates:
			ctl.SetWriteDeadline(time.Now().Add(10 * time.Second))
			fmt.Fprintf(w, "data: %s\n\n", msg)
		case <-ping.C:
			ctl.SetWriteDeadline(time.Now().Add(10 * time.Second))
			io.WriteString(w, ": ping\n\n")
		}
		if ctl.Flush() != nil {
			return
		}
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, into any) bool {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	if err != nil || json.Unmarshal(b, into) != nil {
		http.Error(w, "Invalid request.", 400)
		return false
	}
	return true
}
func (s *session) role(w http.ResponseWriter, r *http.Request) {
	var req struct{ Role string }
	if !readJSON(w, r, &req) {
		return
	}
	s.Lock()
	defer s.Unlock()
	c := s.clients[tabID(r)]
	if c == nil {
		http.Error(w, "Join the rehearsal first.", 403)
		return
	}
	switch req.Role {
	case "leader":
		if s.leader.tab != "" {
			if !s.authorized(r) {
				http.Error(w, "This rehearsal already has a leader.", 409)
				return
			}
		} else {
			c.secret = rand.Text()
			http.SetCookie(w, &http.Cookie{Name: "tuttipad-leader", Value: c.secret, Path: "/api/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			s.setLeader(c.identity)
		}
	case "player":
		if !s.authorized(r) {
			http.Error(w, "You are not the leader.", 403)
			return
		}
		s.setLeader(identity{})
	default:
		http.Error(w, "Unknown role.", 400)
		return
	}
	w.WriteHeader(204)
}

func (s *session) position(w http.ResponseWriter, r *http.Request) {
	s.Lock()
	allowed := s.authorized(r)
	s.Unlock()
	if !allowed {
		http.Error(w, "Only the leader can change this.", 403)
		return
	}
	var req struct {
		Work, Part, Mode string
		Page             int
		Offset           *float64
	}
	if !readJSON(w, r, &req) {
		return
	}
	s.Lock()
	defer s.Unlock()
	if !s.authorized(r) {
		http.Error(w, "Only the leader can change this.", 403)
		return
	}
	source := s.work.find(req.Part)
	if source == nil || s.work.ID != req.Work {
		http.Error(w, "The piece has changed.", 409)
		return
	}
	if req.Mode == "all" {
		req.Mode = "part"
	}
	if (req.Mode != "part" && req.Mode != "self") || req.Page < 1 || req.Offset == nil || *req.Offset < 0 || *req.Offset > 1 {
		http.Error(w, "Invalid page position.", 400)
		return
	}
	s.mode = req.Mode
	s.positions = map[string]position{}
	if req.Mode == "part" {
		s.sequence++
		for _, p := range s.work.Parts {
			if p.Fingerprint == source.Fingerprint {
				s.positions[p.ID] = position{req.Page, *req.Offset, s.sequence}
			}
		}
	}
	s.broadcast()
	w.WriteHeader(204)
}
