package main

import (
	"crypto/subtle"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

type Server struct {
	cfg        *Config
	engine     *Engine
	jobs       *JobManager
	mux        *http.ServeMux
	uiOverride fs.FS
}

func originAllowed(origin string, allowed []string) bool {
	if origin == "" {
		return false
	}
	for _, pattern := range allowed {
		if pattern == "" || pattern == "*" {
			continue
		}
		if strings.HasSuffix(pattern, ":*") {
			prefix := strings.TrimSuffix(pattern, "*")
			if strings.HasPrefix(origin, prefix) {
				port := strings.TrimPrefix(origin, prefix)
				if port != "" && isAllDigits(port) {
					return true
				}
			}
			continue
		}
		if origin == pattern {
			return true
		}
	}
	return false
}

func isAllDigits(value string) bool {
	for _, r := range value {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func sameKey(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Local web app + static assets are public (the UI served on 127.0.0.1
	// has no tunnel/proxy). API and the legacy relay still require the key.
	if isUIRequest(r) {
		s.handleUI(w, r)
		return
	}

	origin := r.Header.Get("Origin")
	sameOrigin := origin == "" || origin == "http://"+r.Host || origin == "https://"+r.Host
	if !sameOrigin && !originAllowed(origin, s.cfg.AllowedOrigins) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, "Origin not allowed")
		return
	}
	if origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
	}
	w.Header().Set(
		"Access-Control-Expose-Headers",
		"X-Ytdlp-Status, X-Ytdlp-Reason, X-Ytdlp-Response-Headers, X-Ytdlp-Name, X-Ytdlp-Mime, Content-Disposition, Content-Length",
	)

	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "X-Ytdlp-Headers, X-Ytdlp-Key, Content-Type, Range")
		w.Header().Set("Access-Control-Max-Age", "86400")
		if r.Header.Get("Access-Control-Request-Private-Network") == "true" {
			w.Header().Set("Access-Control-Allow-Private-Network", "true")
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}

	if !sameKey(r.Header.Get("X-Ytdlp-Key"), s.cfg.AccessKey) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, "Invalid access key")
		return
	}

	s.mux.ServeHTTP(w, r)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{"error": message})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"engine":     "go",
		"maxWorkers": s.cfg.MaxWorkers,
		"ytDlp":      s.engine.version,
		"ffmpeg":     s.engine.ffmpeg != "",
		"jsRuntime":  s.engine.jsRuntime,
	})
}

type extractRequest struct {
	URL         string `json:"url"`
	Cookies     string `json:"cookies"`
	NoPlaylist  *bool  `json:"noplaylist"`
	ExtractFlat bool   `json:"extract_flat"`
}

func (s *Server) handleExtract(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
	var req extractRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	if !isValidYouTubeURL(req.URL) {
		writeJSONError(w, http.StatusBadRequest, "Invalid YouTube URL")
		return
	}
	noplaylist := true
	if req.NoPlaylist != nil {
		noplaylist = *req.NoPlaylist
	}
	if req.ExtractFlat {
		noplaylist = false
	}
	info, err := s.engine.extract(r.Context(), strings.TrimSpace(req.URL), req.Cookies, noplaylist, req.ExtractFlat)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		writeJSONError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, info)
}

type jobRequest struct {
	URL        string `json:"url"`
	Format     string `json:"format"`
	Cookies    string `json:"cookies"`
	AudioOnly  bool   `json:"audioOnly"`
	MP3Bitrate int    `json:"mp3Bitrate"`
}

var formatIDPattern = regexp.MustCompile(`^[A-Za-z0-9_.+-]{1,64}$`)

func (s *Server) handleCreateJob(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
	var req jobRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	if !isValidYouTubeURL(req.URL) {
		writeJSONError(w, http.StatusBadRequest, "Invalid YouTube URL")
		return
	}
	req.Format = strings.TrimSpace(req.Format)
	if !formatIDPattern.MatchString(req.Format) {
		writeJSONError(w, http.StatusBadRequest, "Invalid format id")
		return
	}
	if req.MP3Bitrate < 0 || req.MP3Bitrate > 320 {
		writeJSONError(w, http.StatusBadRequest, "Invalid mp3Bitrate")
		return
	}
	job, err := s.startJob(strings.TrimSpace(req.URL), req.Format, req.Cookies, req.AudioOnly, req.MP3Bitrate)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": job.ID})
}

func (s *Server) findJob(id string) *Job {
	s.jobs.mu.Lock()
	defer s.jobs.mu.Unlock()
	return s.jobs.jobs[id]
}

func (s *Server) handleJobEvents(w http.ResponseWriter, r *http.Request) {
	job := s.findJob(r.PathValue("id"))
	if job == nil {
		writeJSONError(w, http.StatusNotFound, "Job not found")
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	flush := func() {}
	if flusher != nil {
		flush = flusher.Flush
	}
	job.streamEvents(r.Context(), w, flush)
}

func (s *Server) handleJobFile(w http.ResponseWriter, r *http.Request) {
	job := s.findJob(r.PathValue("id"))
	if job == nil {
		writeJSONError(w, http.StatusNotFound, "Job not found")
		return
	}
	path, name, mimeType, size, done := job.describeFile()
	if !done {
		writeJSONError(w, http.StatusConflict, "Job is not finished")
		return
	}
	if path == "" {
		writeJSONError(w, http.StatusNotFound, "Job has no output file")
		return
	}
	f, err := os.Open(path)
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "Output file is no longer available")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Content-Disposition", "attachment; filename=\""+strings.ReplaceAll(name, "\"", "'")+"\"")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Ytdlp-Name", name)
	w.Header().Set("X-Ytdlp-Mime", mimeType)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, f)
	}
}

func (s *Server) handleDeleteJob(w http.ResponseWriter, r *http.Request) {
	job := s.findJob(r.PathValue("id"))
	if job != nil {
		s.cancelJob(job)
	}
	w.WriteHeader(http.StatusNoContent)
}

func main() {
	cfg, err := loadConfig()
	if err != nil {
		log.Fatal(err)
	}
	engine, err := NewEngine(cfg)
	if err != nil {
		log.Fatalf("initialize engine: %v", err)
	}
	s := &Server{
		cfg:    cfg,
		engine: engine,
		jobs:   newJobManager(),
	}
	s.mux = http.NewServeMux()
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("POST /api/extract", s.handleExtract)
	s.mux.HandleFunc("POST /api/jobs", s.handleCreateJob)
	s.mux.HandleFunc("GET /api/jobs/{id}/events", s.handleJobEvents)
	s.mux.HandleFunc("GET /api/jobs/{id}/file", s.handleJobFile)
	s.mux.HandleFunc("DELETE /api/jobs/{id}", s.handleDeleteJob)
	s.mux.HandleFunc("/", s.handleUI)

	go s.cleanupJobsLoop()

	addr := net.JoinHostPort(cfg.Host, cfg.Port)
	ffmpegState := "missing"
	if engine.ffmpeg != "" {
		ffmpegState = filepath.Base(engine.ffmpeg)
	}
	jsState := engine.jsRuntime
	if jsState == "" {
		jsState = "none"
	}
	uiState := "frontend not built (npm run build && npm run build:server)"
	if _, embedded := s.uiFS(); embedded {
		uiState = "embedded frontend"
	} else if fsys, _ := s.uiFS(); fsys != nil {
		uiState = "frontend from dist/"
	}
	log.Printf("yt-downloader Go server listening on http://%s (%s)", addr, uiState)
	log.Printf("open the app at http://%s/ — no tunnel or proxy needed", addr)
	log.Printf("yt-dlp %s (%s) · js runtime: %s · ffmpeg: %s · workers: %d", engine.version, engine.ytdlp, jsState, ffmpegState, cfg.MaxWorkers)
	if err := http.ListenAndServe(addr, s); err != nil {
		log.Fatalf("server error: %v", err)
	}
}
