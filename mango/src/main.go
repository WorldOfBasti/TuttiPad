// TuttiPad runs as nobody on the Mango. The executable contains the whole UI.
package main

import (
	"compress/gzip"
	"embed"
	"flag"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"time"
)

//go:embed all:web
var assets embed.FS
var address = "127.0.0.1:4174"
var revision string

var types = map[string]string{
	".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
	".mjs": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml",
	".webmanifest": "application/manifest+json", ".png": "image/png", ".gif": "image/gif", ".wasm": "application/wasm",
}

func static(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" {
		name = "index.html"
	}
	if !fs.ValidPath(name) {
		http.NotFound(w, r)
		return
	}
	file, err := assets.Open("web/" + name + ".gz")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	// Revalidate bundled code on plain HTTP. Scores and session data stay no-store.
	if revision != "" && strings.HasPrefix(name, "assets/") {
		tag := `W/"` + revision + `"`
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("ETag", tag)
		if r.Header.Get("If-None-Match") == tag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	mime := types[path.Ext(name)]
	if name == "api/invite" {
		mime = "application/json"
	}
	if mime == "" {
		mime = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Vary", "Accept-Encoding")
	for enc := range strings.SplitSeq(r.Header.Get("Accept-Encoding"), ",") {
		if strings.TrimSpace(enc) == "gzip" {
			info, _ := file.Stat()
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
			if r.Method != "HEAD" {
				io.Copy(w, file)
			}
			return
		}
	}
	if r.Method != "HEAD" {
		reader, err := gzip.NewReader(file)
		if err != nil {
			http.Error(w, "Could not read the file.", 500)
			return
		}
		defer reader.Close()
		io.Copy(w, reader)
	}
}

func handler(s *session) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /", static)
	s.routes(mux)
	protected := http.NewCrossOriginProtection().Handler(mux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		if r.Host != address || !(strings.HasPrefix(host, "192.168.8.") || host == "127.0.0.1") {
			http.Error(w, "Only available on the local rehearsal network.", 403)
			return
		}
		protected.ServeHTTP(w, r)
	})
}

func main() {
	directory := flag.String("dir", "", "USB directory for the current piece")
	ram := flag.String("ram-dir", "", "optional tmpfs directory for single PDFs")
	usb := flag.String("usb-dir", "", "optional read-only Noten library")
	demo := flag.String("demo", "", "optional approved 1 MiB demo file")
	flag.Parse()
	if os.Geteuid() == 0 {
		log.Fatal("Run the server as an unprivileged user.")
	}
	if _, err := assets.Open("web/index.html.gz"); err != nil {
		log.Fatal("Missing web assets. Run npm run mango:build first.")
	}
	if dir, err := os.Stat(*directory); err != nil || !dir.IsDir() {
		log.Fatal("Missing session directory.")
	}
	runtime.GOMAXPROCS(1)
	debug.SetMemoryLimit(24 << 20)
	s := newSession(*directory)
	s.ramDir = *ram
	s.usbDir = *usb
	if *demo != "" {
		s.loadDemo(*demo)
	}
	server := &http.Server{Addr: address, Handler: handler(s), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 90 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10}
	log.Println("TuttiPad listening on", address)
	log.Fatal(server.ListenAndServe())
}
