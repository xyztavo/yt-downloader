package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOriginAllowed(t *testing.T) {
	allowed := []string{"http://localhost:*", "https://xyztavo.github.io"}
	cases := []struct {
		origin string
		want   bool
	}{
		{"http://localhost:5173", true},
		{"http://localhost:9999", true},
		{"http://localhost:", false},
		{"http://localhost:abc", false},
		{"https://xyztavo.github.io", true},
		{"https://evil.example", false},
		{"", false},
	}
	for _, tc := range cases {
		if got := originAllowed(tc.origin, allowed); got != tc.want {
			t.Errorf("originAllowed(%q) = %v, want %v", tc.origin, got, tc.want)
		}
	}
}

func TestProxyHosts(t *testing.T) {
	cases := map[string]bool{
		"www.youtube.com":          true,
		"youtube.com":              true,
		"youtu.be":                 true,
		"rr1---sn.googlevideo.com": true,
		"youtube.com.evil.example": false,
		"google.com":               false,
		"youtube.com..evil":        false,
		"":                         false,
	}
	for host, want := range cases {
		if got := isAllowedProxyHost(host); got != want {
			t.Errorf("isAllowedProxyHost(%q) = %v, want %v", host, got, want)
		}
	}
}

func TestNormalizeInfoMarksMuxedHLSAsHTTPS(t *testing.T) {
	raw := `{
		"id": "abc123",
		"title": "Test",
		"formats": [
			{"format_id": "300", "ext": "mp4", "protocol": "m3u8_native", "vcodec": "avc1.4D4020", "acodec": "mp4a.40.2", "height": 720, "fps": 60, "tbr": 3901.4},
			{"format_id": "137", "ext": "mp4", "protocol": "https", "vcodec": "avc1.640028", "acodec": "none", "height": 1080},
			{"format_id": "91", "ext": "mp4", "protocol": "m3u8_native", "vcodec": "avc1", "acodec": "none", "height": 144}
		]
	}`
	var info map[string]any
	if err := json.Unmarshal([]byte(raw), &info); err != nil {
		t.Fatal(err)
	}
	normalizeInfo(info)
	formats := info["formats"].([]any)
	wantProtocols := []string{"https", "https", "m3u8_native"}
	for i, want := range wantProtocols {
		got := formats[i].(map[string]any)["protocol"]
		if got != want {
			t.Errorf("format %d protocol = %v, want %v", i, got, want)
		}
	}
}

func TestParseProgressLine(t *testing.T) {
	line := "__PROG__1024|NA|39936.0|3953.5|NA"
	ev := parseProgressLine(line)
	if ev == nil {
		t.Fatal("expected progress event")
	}
	if ev.DownloadedBytes == nil || *ev.DownloadedBytes != 1024 {
		t.Errorf("downloaded = %v", ev.DownloadedBytes)
	}
	if ev.TotalBytes == nil || *ev.TotalBytes != 39936 {
		t.Errorf("total = %v", ev.TotalBytes)
	}
	if ev.Speed == nil || *ev.Speed != 3953.5 {
		t.Errorf("speed = %v", ev.Speed)
	}
	if ev.Eta != nil {
		t.Errorf("eta = %v, want nil", *ev.Eta)
	}
	if ev2 := parseProgressLine("not a progress line"); ev2 != nil {
		t.Error("non-progress line parsed as progress")
	}
}

func TestVideoIDFromURL(t *testing.T) {
	cases := map[string]string{
		"https://www.youtube.com/watch?v=K4DyBUG242c":    "K4DyBUG242c",
		"https://youtu.be/K4DyBUG242c?t=10":              "K4DyBUG242c",
		"https://www.youtube.com/shorts/K4DyBUG242c":     "K4DyBUG242c",
		"https://www.youtube.com/embed/K4DyBUG242c":      "K4DyBUG242c",
		"https://www.youtube.com/playlist?list=PL123":    "",
		"https://www.youtube.com/watch?v=abc&list=PL123": "abc",
		"K4DyBUG242c": "K4DyBUG242c",
		"https://www.youtube.com/live/K4DyBUG242c?feature=share": "K4DyBUG242c",
	}
	for raw, want := range cases {
		if got := videoIDFromURL(raw); got != want {
			t.Errorf("videoIDFromURL(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestExtractStrategiesOrder(t *testing.T) {
	withCookies := extractStrategies(true)
	if len(withCookies) < 3 {
		t.Fatalf("expected several strategies, got %v", withCookies)
	}
	if !withCookies[0].UseCookies {
		t.Errorf("first strategy with cookies should use them: %+v", withCookies[0])
	}
	var webEmbedded *strategy
	for i := range withCookies {
		if withCookies[i].Name == "web_embedded" {
			webEmbedded = &withCookies[i]
		}
	}
	if webEmbedded == nil || webEmbedded.UseCookies || webEmbedded.Client != "web_embedded" {
		t.Errorf("missing cookie-less web_embedded fallback: %+v", withCookies)
	}
	noCookies := extractStrategies(false)
	for _, st := range noCookies {
		if st.UseCookies {
			t.Errorf("unexpected cookie strategy without cookies: %+v", st)
		}
	}
}

func TestCookiesLookSignedIn(t *testing.T) {
	header := "# Netscape HTTP Cookie File\n"
	// Guest-only export: no SAPISID / LOGIN_INFO → treated as not signed in.
	guest := header + ".youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tabc\n.youtube.com\tTRUE\t/\tTRUE\t0\tPREF\tf1=1\n"
	if cookiesLookSignedIn(guest) {
		t.Error("guest cookie file should not be considered signed in")
	}
	signedIn := header +
		"#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1800000000\tSAPISID\tsapisid\n" +
		".youtube.com\tTRUE\t/\tTRUE\t1800000000\t__Secure-1PSID\tpsid\n" +
		".youtube.com\tTRUE\t/\tTRUE\t1800000000\tLOGIN_INFO\tlogin\n"
	if !cookiesLookSignedIn(signedIn) {
		t.Error("signed-in cookie file should be accepted")
	}
	if cookiesLookSignedIn("") {
		t.Error("empty cookies should not be considered signed in")
	}
}

func TestOrderedStrategiesCachedFirst(t *testing.T) {
	cached := strategy{Name: "web_embedded", Client: "web_embedded"}
	list := orderedStrategies(cached, true, false)
	if len(list) == 0 || list[0].Name != "web_embedded" {
		t.Fatalf("expected cached strategy first, got %+v", list)
	}
	list = orderedStrategies(strategy{Name: "default+cookies", UseCookies: true}, true, false)
	for _, st := range list {
		if st.UseCookies {
			t.Errorf("cookie strategy included when no cookies supplied: %+v", st)
		}
	}
}

func TestAudioOnlyJobFlag(t *testing.T) {
	j := newJob("id", "https://www.youtube.com/watch?v=abc", "18", "", true, 0, t.TempDir())
	if !j.AudioOnly {
		t.Error("newJob should keep AudioOnly=true")
	}
	var req jobRequest
	if err := json.Unmarshal([]byte(`{"url":"https://www.youtube.com/watch?v=abc","format":"18","audioOnly":true,"mp3Bitrate":192}`), &req); err != nil {
		t.Fatal(err)
	}
	if !req.AudioOnly || req.Format != "18" || req.MP3Bitrate != 192 {
		t.Errorf("decoded request = %+v", req)
	}
	mp3Job := newJob("id2", "https://www.youtube.com/watch?v=abc", "140", "", false, 320, t.TempDir())
	if mp3Job.MP3Bitrate != 320 || mp3Job.AudioOnly {
		t.Errorf("mp3 job = %+v", mp3Job)
	}
}

func TestExtractAudioToM4a(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not installed")
	}
	dir := t.TempDir()
	mp4 := filepath.Join(dir, "input.mp4")
	gen := exec.Command(ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=1",
		"-c:v", "mpeg4", "-c:a", "aac", "-shortest", mp4)
	if out, err := gen.CombinedOutput(); err != nil {
		t.Skipf("ffmpeg cannot generate test media: %v: %s", err, out)
	}
	s := &Server{engine: &Engine{ffmpeg: ffmpeg}}

	out, err := s.extractAudioToM4a(context.Background(), mp4, false)
	if err != nil {
		t.Fatalf("extract from mp4: %v", err)
	}
	assertM4a(t, out)

	ts := filepath.Join(dir, "input.ts")
	toTS := exec.Command(ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", mp4, "-c", "copy", "-f", "mpegts", ts)
	if out, err := toTS.CombinedOutput(); err != nil {
		t.Skipf("ffmpeg cannot create mpegts: %v: %s", err, out)
	}
	if !isMPEGTS(ts) {
		t.Fatal("generated file was not detected as MPEG-TS")
	}
	// Same basename as input.mp4: output directory is separate (audio/).
	tsOut, err := s.extractAudioToM4a(context.Background(), ts, true)
	if err != nil {
		t.Fatalf("extract from mpegts: %v", err)
	}
	assertM4a(t, tsOut)
}

func assertM4a(t *testing.T, path string) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) < 16 || !bytes.Equal(data[4:8], []byte("ftyp")) {
		t.Errorf("%s does not look like an MP4/M4A container", filepath.Base(path))
	}
	if filepath.Ext(path) != ".m4a" {
		t.Errorf("%s: extension = %q", path, filepath.Ext(path))
	}
}

func TestStrategyOrderPrefersLastGood(t *testing.T) {
	e := &Engine{cache: make(map[string]*extractedVideo)}
	e.remember(map[string]any{"id": "vid1", "formats": []any{}}, strategy{Name: "web_embedded", Client: "web_embedded"})
	order := e.strategyOrder("https://www.youtube.com/watch?v=vid2", false)
	if len(order) == 0 || order[0].Name != "web_embedded" {
		t.Fatalf("expected last-good web_embedded first, got %+v", order)
	}
	// A per-video cached strategy wins over the global last-good one.
	e.remember(map[string]any{"id": "vid1", "formats": []any{}}, strategy{Name: "default", UseCookies: true})
	// Simulate per-video cache entry for vid3.
	e.mu.Lock()
	e.cache["vid3"] = &extractedVideo{Strategy: strategy{Name: "clients", Client: "web_safari"}, Updated: time.Now()}
	e.mu.Unlock()
	order = e.strategyOrder("https://www.youtube.com/watch?v=vid3", false)
	if order[0].Name != "clients" {
		t.Fatalf("expected per-video cached clients first, got %+v", order)
	}
	// Cookie-using strategies are skipped when no cookies are supplied.
	withCookies := e.strategyOrder("https://www.youtube.com/watch?v=vid4", true)
	if withCookies[0].Name != "default" || !withCookies[0].UseCookies {
		t.Fatalf("expected cached cookie strategy with cookies, got %+v", withCookies)
	}
	noCookies := e.strategyOrder("https://www.youtube.com/watch?v=vid4", false)
	for _, st := range noCookies {
		if st.UseCookies {
			t.Errorf("cookie strategy leaked without cookies: %+v", st)
		}
	}
}

func TestInjectLocalConfig(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/", nil)
	html := injectLocalConfig("<html><head><title>x</title></head><body></body></html>", req, &Config{AccessKey: `k"ey`})
	if !strings.Contains(html, `window.__YTDLP_LOCAL__={"key":"k\"ey","url":"http://127.0.0.1:8787/"}`) {
		t.Errorf("script not injected correctly: %s", html)
	}
	if strings.Index(html, "window.__YTDLP_LOCAL__") > strings.Index(html, "</head>") {
		t.Error("script should be inside <head>")
	}
}

func TestIsUIRequest(t *testing.T) {
	cases := []struct {
		method, target string
		want           bool
	}{
		{"GET", "/", true},
		{"HEAD", "/assets/index-abc.js", true},
		{"GET", "/?url=https%3A%2F%2Fwww.youtube.com%2F", false},
		{"GET", "/api/health", false},
		{"GET", "/api/jobs/x/file", false},
		{"POST", "/api/jobs", false},
		{"POST", "/?url=https%3A%2F%2Fwww.youtube.com%2F", false},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(tc.method, tc.target, nil)
		if got := isUIRequest(req); got != tc.want {
			t.Errorf("isUIRequest(%s %s) = %v, want %v", tc.method, tc.target, got, tc.want)
		}
	}
}

func TestServeLocalUIWithoutAuthAndAPIWithKey(t *testing.T) {
	uiDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(uiDir, "index.html"), []byte("<html><head></head><body>ui</body></html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(uiDir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uiDir, "assets", "app.js"), []byte("console.log(1)"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := &Server{
		cfg:        &Config{AccessKey: "secret", AllowedOrigins: []string{"https://xyztavo.github.io"}},
		uiOverride: os.DirFS(uiDir),
	}
	s.mux = http.NewServeMux()
	s.mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	// The local UI and its assets load without Origin or key.
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `window.__YTDLP_LOCAL__`) {
		t.Fatalf("GET / = %d %q", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/assets/app.js", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "text/javascript; charset=utf-8" || rec.Body.String() != "console.log(1)" {
		t.Fatalf("GET asset = %d %q %q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}

	// API stays protected: no key → 403 even from the same origin; with key → 200.
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/api/health", nil)
	req.Header.Set("Origin", "http://127.0.0.1:8787")
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("API without key = %d, want 403", rec.Code)
	}
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/api/health", nil)
	req.Header.Set("Origin", "http://127.0.0.1:8787")
	req.Header.Set("X-Ytdlp-Key", "secret")
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("API with key = %d %q", rec.Code, rec.Body.String())
	}

	// A foreign origin is still rejected for API calls.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8787/api/health", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("X-Ytdlp-Key", "secret")
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("foreign origin API = %d, want 403", rec.Code)
	}

	// Hosted fallback preflight: allowed origin + private network access header.
	req = httptest.NewRequest(http.MethodOptions, "http://127.0.0.1:8787/api/health", nil)
	req.Header.Set("Origin", "https://xyztavo.github.io")
	req.Header.Set("Access-Control-Request-Method", "GET")
	req.Header.Set("Access-Control-Request-Private-Network", "true")
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Private-Network") != "true" ||
		rec.Header().Get("Access-Control-Allow-Origin") != "https://xyztavo.github.io" {
		t.Fatalf("preflight = %d headers=%v", rec.Code, rec.Header())
	}
}
