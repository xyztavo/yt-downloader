package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

type strategy struct {
	Name       string
	Client     string
	UseCookies bool
}

type formatMeta struct {
	Ext      string
	Protocol string
	Vcodec   string
	Acodec   string
	Height   float64
	FPS      float64
	TBR      float64
	Title    string
	ID       string
}

type extractedVideo struct {
	Strategy strategy
	Formats  map[string]formatMeta
	Title    string
	ID       string
	Updated  time.Time
}

type Engine struct {
	ytdlp     string
	ffmpeg    string
	jsRuntime string
	version   string

	mu         sync.Mutex
	cache      map[string]*extractedVideo
	lastGood   strategy
	lastGoodAt time.Time

	sem chan struct{}
}

func (e *Engine) acquire(ctx context.Context) bool {
	select {
	case e.sem <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (e *Engine) release() {
	<-e.sem
}

func executableFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode()&0o111 != 0
}

func ytDlpAssetName() (string, error) {
	switch runtime.GOOS {
	case "linux":
		switch runtime.GOARCH {
		case "amd64":
			return "yt-dlp_linux", nil
		case "arm64":
			return "yt-dlp_linux_aarch64", nil
		case "arm":
			return "yt-dlp_linux_armv7l", nil
		}
	case "darwin":
		return "yt-dlp_macos", nil
	case "windows":
		if runtime.GOARCH == "arm64" {
			return "yt-dlp_arm64.exe", nil
		}
		return "yt-dlp.exe", nil
	}
	return "", fmt.Errorf("no prebuilt yt-dlp for %s/%s", runtime.GOOS, runtime.GOARCH)
}

func downloadYtDlp(dest string) error {
	asset, err := ytDlpAssetName()
	if err != nil {
		return err
	}
	url := "https://github.com/yt-dlp/yt-dlp/releases/latest/download/" + asset
	client := &http.Client{Timeout: 3 * time.Minute}
	resp, err := client.Get(url)
	if err != nil {
		return fmt.Errorf("download yt-dlp: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download yt-dlp: HTTP %s", resp.Status)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	tmp := dest + ".download"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dest)
}

func ensureYtDlp(cfg *Config) (string, error) {
	if cfg.YtDlpPath != "" {
		if !executableFile(cfg.YtDlpPath) {
			return "", fmt.Errorf("YTDLP_PATH %q is not an executable file", cfg.YtDlpPath)
		}
		return cfg.YtDlpPath, nil
	}
	if p, err := exec.LookPath("yt-dlp"); err == nil && executableFile(p) {
		return p, nil
	}
	name := "yt-dlp"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	cachePath := filepath.Join(cfg.CacheDir, name)
	if executableFile(cachePath) {
		return cachePath, nil
	}
	log.Printf("yt-dlp not found; downloading %s to %s", name, cachePath)
	if err := downloadYtDlp(cachePath); err != nil {
		return "", err
	}
	return cachePath, nil
}

func resolveFFmpeg(cfg *Config) string {
	if cfg.FFmpegPath != "" && executableFile(cfg.FFmpegPath) {
		return cfg.FFmpegPath
	}
	if p, err := exec.LookPath("ffmpeg"); err == nil {
		return p
	}
	return ""
}

func detectJSRuntime() string {
	for _, name := range []string{"deno", "node", "bun"} {
		if p, err := exec.LookPath(name); err == nil && p != "" {
			return name
		}
	}
	return ""
}

func NewEngine(cfg *Config) (*Engine, error) {
	bin, err := ensureYtDlp(cfg)
	if err != nil {
		return nil, err
	}
	version := "unknown"
	if out, err := exec.Command(bin, "--version").Output(); err == nil {
		version = strings.TrimSpace(string(out))
	}
	return &Engine{
		ytdlp:     bin,
		ffmpeg:    resolveFFmpeg(cfg),
		jsRuntime: detectJSRuntime(),
		version:   version,
		cache:     make(map[string]*extractedVideo),
		sem:       make(chan struct{}, max(1, cfg.MaxWorkers)),
	}, nil
}

func (e *Engine) baseArgs() []string {
	args := make([]string, 0, 4)
	if e.jsRuntime != "" {
		args = append(args, "--js-runtimes", e.jsRuntime)
	}
	return args
}

func extractStrategies(hasCookies bool) []strategy {
	var list []strategy
	add := func(s strategy) {
		for _, existing := range list {
			if existing.Name == s.Name {
				return
			}
		}
		list = append(list, s)
	}
	if hasCookies {
		add(strategy{Name: "default+cookies", UseCookies: true})
		add(strategy{Name: "clients+cookies", Client: "web_safari,tv,mweb,android_vr,ios,web", UseCookies: true})
		add(strategy{Name: "web_embedded+cookies", Client: "web_embedded", UseCookies: true})
		add(strategy{Name: "web_embedded", Client: "web_embedded"})
		add(strategy{Name: "clients-no-cookies", Client: "web_safari,tv,mweb,android_vr,ios,web,web_embedded"})
	} else {
		add(strategy{Name: "default"})
		add(strategy{Name: "web_embedded", Client: "web_embedded"})
		add(strategy{Name: "clients", Client: "web_safari,tv,mweb,android_vr,ios,web,web_embedded"})
	}
	return list
}

func writeCookies(dir, cookies string) (string, error) {
	if strings.TrimSpace(cookies) == "" {
		return "", nil
	}
	if !strings.HasSuffix(cookies, "\n") {
		cookies += "\n"
	}
	path := filepath.Join(dir, "cookies.txt")
	if err := os.WriteFile(path, []byte(cookies), 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// A guest/incomplete cookies.txt only has VISITOR_INFO1_LIVE/PREF/YSC etc.
// and YouTube ignores it for bot checks. Only bother sending cookies when the
// file has the signed-in session cookies (SAPISID, __Secure-*PSID, LOGIN_INFO).
func cookiesLookSignedIn(cookies string) bool {
	if strings.TrimSpace(cookies) == "" {
		return false
	}
	var hasSAPISID, hasPSID, hasLogin bool
	scanner := bufio.NewScanner(strings.NewReader(cookies))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#HttpOnly_") {
			line = strings.TrimPrefix(line, "#HttpOnly_")
		} else if strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 7 {
			continue
		}
		switch parts[5] {
		case "SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID":
			hasSAPISID = true
		case "__Secure-1PSID", "__Secure-3PSID", "SID":
			hasPSID = true
		case "LOGIN_INFO":
			hasLogin = true
		}
	}
	return hasSAPISID && hasPSID && hasLogin
}

func cookieError(text string) bool {
	lower := strings.ToLower(text)
	return strings.Contains(lower, "cookies are no longer valid") ||
		strings.Contains(lower, "does not look like a netscape") ||
		strings.Contains(lower, "not a netscape format")
}

func summarizeYtDlpError(stderr string, err error) string {
	stderr = strings.ReplaceAll(stderr, "\r", "\n")
	lines := strings.Split(stderr, "\n")
	var picked []string
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "[debug]") {
			continue
		}
		if strings.HasPrefix(line, "ERROR:") ||
			strings.Contains(strings.ToLower(line), "cookies are no longer valid") ||
			strings.HasPrefix(line, "WARNING:") {
			picked = append(picked, line)
		}
	}
	if len(picked) == 0 {
		for _, raw := range lines {
			if line := strings.TrimSpace(raw); line != "" && !strings.HasPrefix(line, "[debug]") {
				picked = append(picked, line)
			}
		}
	}
	if len(picked) > 10 {
		keep := make([]string, 0, 10)
		keep = append(keep, picked[:3]...)
		keep = append(keep, picked[len(picked)-7:]...)
		picked = keep
	}
	msg := strings.Join(picked, "\n")
	if msg == "" && err != nil {
		msg = err.Error()
	}
	if len(msg) > 8000 {
		msg = msg[len(msg)-8000:]
	}
	return msg
}

func hasCodec(value any) bool {
	s := strings.ToLower(strings.TrimSpace(stringValue(value)))
	return s != "" && s != "none"
}

func stringValue(value any) string {
	if value == nil {
		return ""
	}
	if s, ok := value.(string); ok {
		return s
	}
	return fmt.Sprint(value)
}

func floatValue(value any) float64 {
	switch v := value.(type) {
	case float64:
		return v
	case float32:
		return float64(v)
	case int:
		return float64(v)
	case int64:
		return float64(v)
	case json.Number:
		f, _ := v.Float64()
		return f
	}
	return 0
}

func lowerString(value any) string {
	return strings.ToLower(strings.TrimSpace(stringValue(value)))
}

// normalizeInfo marks muxed HLS formats as downloadable https progressive
// formats. The Go backend downloads and remuxes them with ffmpeg, so the
// browser's format picker can offer the 720p60 HLS fallback from web_embedded.
func normalizeInfo(info map[string]any) {
	formats, ok := info["formats"].([]any)
	if !ok {
		return
	}
	for _, raw := range formats {
		f, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		proto := lowerString(f["protocol"])
		if !strings.HasPrefix(proto, "m3u8") {
			continue
		}
		if lowerString(f["ext"]) != "mp4" {
			continue
		}
		if !hasCodec(f["vcodec"]) || !hasCodec(f["acodec"]) {
			continue
		}
		f["protocol"] = "https"
	}
}

func (e *Engine) remember(info map[string]any, used strategy) {
	e.mu.Lock()
	e.lastGood = used
	e.lastGoodAt = time.Now()
	e.mu.Unlock()
	id := stringValue(info["id"])
	if id == "" {
		return
	}
	formats := make(map[string]formatMeta)
	if list, ok := info["formats"].([]any); ok {
		for _, raw := range list {
			f, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			formatID := stringValue(f["format_id"])
			if formatID == "" {
				continue
			}
			formats[formatID] = formatMeta{
				Ext:      lowerString(f["ext"]),
				Protocol: lowerString(f["protocol"]),
				Vcodec:   stringValue(f["vcodec"]),
				Acodec:   stringValue(f["acodec"]),
				Height:   floatValue(f["height"]),
				FPS:      floatValue(f["fps"]),
				TBR:      floatValue(f["tbr"]),
				Title:    stringValue(info["title"]),
				ID:       id,
			}
		}
	}
	entry := &extractedVideo{
		Strategy: used,
		Formats:  formats,
		Title:    stringValue(info["title"]),
		ID:       id,
		Updated:  time.Now(),
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.cache) >= 512 {
		var oldestKey string
		var oldest time.Time
		for key, value := range e.cache {
			if oldestKey == "" || value.Updated.Before(oldest) {
				oldestKey = key
				oldest = value.Updated
			}
		}
		if oldestKey != "" {
			delete(e.cache, oldestKey)
		}
	}
	e.cache[id] = entry
}

// strategyOrder returns the extraction strategies to try for one URL: the
// strategy cached for that video, then the most recent strategy that worked
// on this server (for 10 minutes), then the standard fallback chain. On a
// flagged IP the default clients fail every time, so trying the known-good
// web_embedded strategy first saves a failed yt-dlp round per playlist item.
func (e *Engine) strategyOrder(rawURL string, hasCookies bool) []strategy {
	var out []strategy
	seen := make(map[string]bool, 6)
	add := func(st strategy) {
		if st.Name == "" || (st.UseCookies && !hasCookies) || seen[st.Name] {
			return
		}
		seen[st.Name] = true
		out = append(out, st)
	}
	if cached, ok := e.cachedStrategy(rawURL, hasCookies); ok {
		add(cached)
	}
	e.mu.Lock()
	lastGood := e.lastGood
	lastGoodAt := e.lastGoodAt
	e.mu.Unlock()
	if lastGood.Name != "" && time.Since(lastGoodAt) < 10*time.Minute {
		add(lastGood)
	}
	for _, st := range extractStrategies(hasCookies) {
		add(st)
	}
	return out
}

func (e *Engine) cachedStrategy(rawURL string, hasCookies bool) (strategy, bool) {
	id := videoIDFromURL(rawURL)
	if id == "" {
		return strategy{}, false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	entry := e.cache[id]
	if entry == nil || time.Since(entry.Updated) > 2*time.Hour {
		return strategy{}, false
	}
	if entry.Strategy.UseCookies && !hasCookies {
		return strategy{}, false
	}
	return entry.Strategy, true
}

func (e *Engine) extractArgs(rawURL, cookieFile string, st strategy, noplaylist, flat bool) []string {
	args := e.baseArgs()
	if noplaylist {
		args = append(args, "--no-playlist")
	}
	if flat {
		args = append(args, "--flat-playlist", "--playlist-end", "500")
	}
	args = append(args, "--dump-single-json", "--no-progress", "--socket-timeout", "20")
	if st.UseCookies && cookieFile != "" {
		args = append(args, "--cookies", cookieFile)
	}
	if st.Client != "" {
		args = append(args, "--extractor-args", "youtube:player_client="+st.Client)
	}
	args = append(args, rawURL)
	return args
}

func (e *Engine) extract(ctx context.Context, rawURL, cookies string, noplaylist, flat bool) (map[string]any, error) {
	if !cookiesLookSignedIn(cookies) {
		cookies = ""
	}
	var tmpDir string
	if strings.TrimSpace(cookies) != "" {
		var err error
		tmpDir, err = os.MkdirTemp("", "yt-extract-*")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(tmpDir)
	} else {
		// Still need a directory in case a strategy needs to write cookies later.
		tmpDir = ""
	}
	cookieFile := ""
	if tmpDir != "" {
		var err error
		cookieFile, err = writeCookies(tmpDir, cookies)
		if err != nil {
			return nil, err
		}
	}

	hasCookies := strings.TrimSpace(cookies) != ""
	cookieBad := false
	lastMessage := ""
	for _, st := range e.strategyOrder(rawURL, hasCookies) {
		if st.UseCookies && (!hasCookies || cookieBad) {
			continue
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		attemptCtx, cancel := context.WithTimeout(ctx, 40*time.Second)
		args := e.extractArgs(rawURL, cookieFile, st, noplaylist, flat)
		cmd := exec.CommandContext(attemptCtx, e.ytdlp, args...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if !e.acquire(ctx) {
			cancel()
			return nil, ctx.Err()
		}
		out, err := cmd.Output()
		e.release()
		timedOut := errors.Is(attemptCtx.Err(), context.DeadlineExceeded)
		cancel()
		if err == nil {
			var info map[string]any
			if jsonErr := json.Unmarshal(out, &info); jsonErr != nil {
				lastMessage = fmt.Sprintf("yt-dlp returned invalid JSON: %v", jsonErr)
				log.Printf("extract %s: invalid JSON", st.Name)
				continue
			}
			normalizeInfo(info)
			e.remember(info, st)
			return info, nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		message := summarizeYtDlpError(stderr.String(), err)
		if timedOut {
			message = "ERROR: yt-dlp extraction timed out\n" + message
		}
		if cookieError(message) {
			cookieBad = true
		}
		lastMessage = message
		log.Printf("extract strategy %s failed: %s", st.Name, briefError(message))
	}
	if lastMessage == "" {
		lastMessage = "ERROR: Could not extract YouTube info."
	}
	if cookieBad && !strings.Contains(strings.ToLower(lastMessage), "cookies are no longer valid") {
		lastMessage = "ERROR: The provided YouTube account cookies are no longer valid.\n" + lastMessage
	}
	return nil, errors.New(lastMessage)
}

func firstLine(text string) string {
	if i := strings.IndexByte(text, '\n'); i >= 0 {
		text = text[:i]
	}
	if len(text) > 250 {
		text = text[:250] + "…"
	}
	return text
}

func briefError(text string) string {
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if strings.Contains(line, "ERROR:") || strings.Contains(strings.ToLower(line), "cookies are no longer valid") {
			return firstLine(line)
		}
	}
	return firstLine(strings.TrimSpace(text))
}

func videoIDFromURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "://") {
		if u, err := url.Parse("https://www.youtube.com/watch?v=" + raw); err == nil {
			raw = u.String()
		}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "youtu.be" {
		id := strings.Trim(strings.TrimPrefix(u.Path, "/"), "/")
		if i := strings.IndexByte(id, '/'); i >= 0 {
			id = id[:i]
		}
		return id
	}
	if v := u.Query().Get("v"); v != "" {
		return v
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) >= 2 && (parts[0] == "shorts" || parts[0] == "embed" || parts[0] == "live" || parts[0] == "v") {
		return parts[1]
	}
	return ""
}

func isYouTubePageHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	allowed := []string{"youtube.com", "youtu.be", "youtube-nocookie.com"}
	for _, domain := range allowed {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
}

func isValidYouTubeURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" && u.Scheme != "http" {
		return false
	}
	return isYouTubePageHost(u.Hostname())
}
