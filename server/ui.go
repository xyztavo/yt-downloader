package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// The built frontend (dist/) is copied into server/ui by scripts/embed-ui.mjs
// before building the binary, so the Go server can serve the whole app from
// http://127.0.0.1:8787/ with no tunnel, proxy or CORS involved.
//
//go:embed all:ui
var embeddedUI embed.FS

// uiFS returns the embedded UI when present, otherwise a dist/ directory on
// disk (useful with `go run .` before the embed step). The bool reports
// whether the UI came from the binary.
func (s *Server) uiFS() (fs.FS, bool) {
	if s.uiOverride != nil {
		return s.uiOverride, false
	}
	if sub, err := fs.Sub(embeddedUI, "ui"); err == nil {
		if info, statErr := fs.Stat(sub, "index.html"); statErr == nil && !info.IsDir() {
			return sub, true
		}
	}
	candidates := []string{os.Getenv("YT_UI_DIR"), "dist", filepath.Join("..", "dist")}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates, filepath.Join(dir, "dist"), filepath.Join(dir, "..", "dist"))
	}
	for _, dir := range candidates {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		if info, err := os.Stat(filepath.Join(dir, "index.html")); err == nil && !info.IsDir() {
			return os.DirFS(dir), false
		}
	}
	return nil, false
}

// isUIRequest matches page/static requests (GET/HEAD outside /api and without
// the legacy relay's ?url= target). Those never need the API key: the page and
// its JS are public static files.
func isUIRequest(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if r.URL.Query().Get("url") != "" {
		return false
	}
	p := r.URL.Path
	return p != "/api" && !strings.HasPrefix(p, "/api/")
}

func localConfigScript(r *http.Request, cfg *Config) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	payload, err := json.Marshal(map[string]string{
		"url": scheme + "://" + r.Host + "/",
		"key": cfg.AccessKey,
	})
	if err != nil {
		return ""
	}
	return "<script>window.__YTDLP_LOCAL__=" + string(payload) + ";</script>"
}

func injectLocalConfig(html string, r *http.Request, cfg *Config) string {
	script := localConfigScript(r, cfg)
	if script == "" {
		return html
	}
	if i := strings.Index(strings.ToLower(html), "</head>"); i >= 0 {
		return html[:i] + script + html[i:]
	}
	return script + html
}

func (s *Server) handleUI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	fsys, embedded := s.uiFS()
	if fsys == nil {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, "Frontend not built.\nRun `npm run build && npm run build:server` (or `npm run app`) and start the server again.\n")
		return
	}

	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" || name == "." {
		name = "index.html"
	}
	info, err := fs.Stat(fsys, name)
	if err != nil || info.IsDir() {
		if r.URL.Path == "/" {
			name = "index.html"
			info, err = fs.Stat(fsys, name)
		}
	}
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}

	if name == "index.html" {
		raw, readErr := fs.ReadFile(fsys, name)
		if readErr != nil {
			http.Error(w, "Could not read index.html", http.StatusInternalServerError)
			return
		}
		html := injectLocalConfig(string(raw), r, s.cfg)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(html)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, html)
		}
		return
	}

	f, openErr := fsys.Open(name)
	if openErr != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	contentType := mime.TypeByExtension(path.Ext(name))
	switch strings.ToLower(path.Ext(name)) {
	case ".js", ".mjs":
		contentType = "text/javascript; charset=utf-8"
	case ".css":
		contentType = "text/css; charset=utf-8"
	case ".wasm":
		contentType = "application/wasm"
	case ".json":
		contentType = "application/json; charset=utf-8"
	case ".html":
		contentType = "text/html; charset=utf-8"
	case ".bin":
		contentType = "application/octet-stream"
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.Header().Set("Content-Length", fmt.Sprintf("%d", info.Size()))
	if strings.HasSuffix(strings.ToLower(name), ".html") {
		// Any other HTML route is served without local config injection; only
		// the SPA index at / needs it.
		if name == "index.html" {
			w.Header().Set("Cache-Control", "no-store")
		}
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, f)
	}
	_ = embedded
}

// handleRoot keeps the legacy relay protocol (?url=...) for the Pyodide
// fallback and serves the local web app for every other GET.
func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("url") != "" || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		s.handleProxy(w, r)
		return
	}
	s.handleUI(w, r)
}
