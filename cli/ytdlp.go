package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Engine wraps the native yt-dlp and ffmpeg binaries.
type Engine struct {
	YtDlp     string
	FFmpeg    string
	JSRuntime string
	Version   string
}

type strategy struct {
	Name       string
	Client     string
	UseCookies bool
}

// Item is one video to download.
type Item struct {
	Index    int
	ID       string
	Title    string
	URL      string
	Duration float64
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
	fmt.Fprintf(os.Stderr, "ytfast: yt-dlp not found, downloading %s…\n", asset)
	client := &http.Client{Timeout: 5 * time.Minute}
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

func findYtDlp(explicit string) (string, error) {
	if explicit != "" {
		if !executableFile(explicit) {
			return "", fmt.Errorf("--ytdlp %q is not an executable file", explicit)
		}
		return explicit, nil
	}
	if env := strings.TrimSpace(os.Getenv("YTDLP_PATH")); env != "" {
		if !executableFile(env) {
			return "", fmt.Errorf("YTDLP_PATH %q is not an executable file", env)
		}
		return env, nil
	}
	if p, err := exec.LookPath("yt-dlp"); err == nil && executableFile(p) {
		return p, nil
	}
	cacheDir, err := os.UserCacheDir()
	if err != nil || cacheDir == "" {
		cacheDir = os.TempDir()
	}
	name := "yt-dlp"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	// Same cache path as the Go backend so one download serves both.
	cachePath := filepath.Join(cacheDir, "yt-downloader", name)
	if executableFile(cachePath) {
		return cachePath, nil
	}
	if err := downloadYtDlp(cachePath); err != nil {
		return "", err
	}
	return cachePath, nil
}

func findFFmpeg(explicit string) string {
	if explicit != "" {
		if executableFile(explicit) {
			return explicit
		}
		return ""
	}
	if env := strings.TrimSpace(os.Getenv("FFMPEG_PATH")); env != "" && executableFile(env) {
		return env
	}
	if p, err := exec.LookPath("ffmpeg"); err == nil && executableFile(p) {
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

func newEngine(opts *options) (*Engine, error) {
	bin, err := findYtDlp(opts.ytdlp)
	if err != nil {
		return nil, err
	}
	version := "unknown"
	if out, err := exec.Command(bin, "--version").Output(); err == nil {
		version = strings.TrimSpace(string(out))
	}
	e := &Engine{YtDlp: bin, FFmpeg: findFFmpeg(opts.ffmpeg), JSRuntime: detectJSRuntime(), Version: version}
	if (opts.mode == modeMP3 || opts.mode == modeMP4) && e.FFmpeg == "" {
		return nil, errors.New("ffmpeg is required for MP3/MP4 mode but was not found on PATH (or pass --ffmpeg)")
	}
	return e, nil
}

func (e *Engine) baseArgs() []string {
	args := make([]string, 0, 8)
	if e.JSRuntime != "" {
		args = append(args, "--js-runtimes", e.JSRuntime)
	}
	return args
}

func (e *Engine) strategies(hasCookies bool) []strategy {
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

// isTransientBotCheck matches messages that mean YouTube is refusing this IP
// with a bot check / rate limit (the whole run should stop or retry).
func isTransientBotCheck(message string) bool {
	lower := strings.ToLower(message)
	for _, marker := range []string{
		"sign in to confirm you’re not a bot",
		"sign in to confirm you're not a bot",
		"confirm you’re not a bot",
		"confirm you're not a bot",
		"not a bot",
		"http error 429",
		"too many requests",
		"rate-limited",
		"rate limited",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func isRetryableDownloadError(message string) bool {
	if isTransientBotCheck(message) {
		return true
	}
	lower := strings.ToLower(message)
	for _, marker := range []string{
		"http error 403",
		"403: forbidden",
		"forbidden",
		"url expired",
		"expired",
		"unable to download video data",
		"connection reset",
		"connection refused",
		"timed out",
		"temporary failure",
		"fragment",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// briefError picks the most useful line out of yt-dlp's stderr.
func briefError(stderr string, fallback error) string {
	lines := strings.Split(strings.ReplaceAll(stderr, "\r", "\n"), "\n")
	var last string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "ERROR:") {
			return strings.TrimSpace(strings.TrimPrefix(trimmed, "ERROR:"))
		}
		if !strings.HasPrefix(trimmed, "WARNING:") && !strings.HasPrefix(trimmed, "[") {
			last = trimmed
		}
	}
	if last != "" {
		return last
	}
	if fallback != nil {
		return fallback.Error()
	}
	return "yt-dlp failed"
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

type rawListing struct {
	Type       string         `json:"_type"`
	Title      string         `json:"title"`
	Channel    string         `json:"channel"`
	Uploader   string         `json:"uploader"`
	ID         string         `json:"id"`
	WebpageURL string         `json:"webpage_url"`
	URL        string         `json:"url"`
	Entries    []rawListEntry `json:"entries"`
}

type rawListEntry struct {
	ID         string   `json:"id"`
	Title      string   `json:"title"`
	URL        string   `json:"url"`
	WebpageURL string   `json:"webpage_url"`
	Duration   *float64 `json:"duration"`
}

// parallelStrategyList makes sure every fallback strategy is tried at least
// once, even when --retries is lower than the number of strategies.
func strategyForAttempt(list []strategy, attempt int) strategy {
	if attempt < len(list) {
		return list[attempt]
	}
	return list[len(list)-1]
}

func (e *Engine) extractList(ctx context.Context, rawURL string, opts *options) (title, channel string, items []Item, err error) {
	cookieFile := opts.cookies
	hasCookies := cookieFile != ""
	strategies := e.strategies(hasCookies)
	attempts := opts.retries
	if attempts < len(strategies) {
		attempts = len(strategies)
	}
	if attempts < 1 {
		attempts = 1
	}

	var lastMsg string
	for attempt := 0; attempt < attempts; attempt++ {
		if ctx.Err() != nil {
			return "", "", nil, ctx.Err()
		}
		st := strategyForAttempt(strategies, attempt)
		args := e.baseArgs()
		args = append(args, "--flat-playlist", "--playlist-end", "500", "--dump-single-json", "--no-progress", "--socket-timeout", "20")
		if st.UseCookies && cookieFile != "" {
			args = append(args, "--cookies", cookieFile)
		}
		if st.Client != "" {
			args = append(args, "--extractor-args", "youtube:player_client="+st.Client)
		}
		args = append(args, rawURL)

		var stdout, stderr bytes.Buffer
		cmd := exec.CommandContext(ctx, e.YtDlp, args...)
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		cmd.Env = append(os.Environ(), "NO_COLOR=1")
		runErr := cmd.Run()
		if ctx.Err() != nil {
			return "", "", nil, ctx.Err()
		}
		if runErr == nil {
			var raw rawListing
			if jsonErr := json.Unmarshal(stdout.Bytes(), &raw); jsonErr != nil {
				lastMsg = fmt.Sprintf("yt-dlp returned invalid JSON: %v", jsonErr)
			} else {
				title = strings.TrimSpace(raw.Title)
				channel = strings.TrimSpace(raw.Channel)
				if channel == "" {
					channel = strings.TrimSpace(raw.Uploader)
				}
				if len(raw.Entries) > 0 || raw.Type == "playlist" || raw.Type == "multi_video" {
					if title == "" {
						title = "playlist"
					}
					for n, entry := range raw.Entries {
						entryURL := strings.TrimSpace(entry.WebpageURL)
						if entryURL == "" {
							entryURL = strings.TrimSpace(entry.URL)
						}
						if entryURL == "" && entry.ID != "" {
							entryURL = "https://www.youtube.com/watch?v=" + entry.ID
						}
						if entryURL == "" {
							continue
						}
						entryTitle := strings.TrimSpace(entry.Title)
						if entryTitle == "" {
							entryTitle = entry.ID
						}
						if entryTitle == "" {
							entryTitle = fmt.Sprintf("Video %d", n+1)
						}
						var duration float64
						if entry.Duration != nil {
							duration = *entry.Duration
						}
						items = append(items, Item{Index: len(items) + 1, ID: entry.ID, Title: entryTitle, URL: entryURL, Duration: duration})
					}
					if len(items) == 0 {
						return "", "", nil, errors.New("the playlist returned no entries")
					}
					return title, channel, applyRange(items, opts), nil
				}
				// Single video.
				singleURL := raw.WebpageURL
				if singleURL == "" {
					singleURL = raw.URL
				}
				if singleURL == "" {
					singleURL = rawURL
				}
				singleTitle := title
				if singleTitle == "" {
					singleTitle = raw.ID
				}
				if singleTitle == "" {
					singleTitle = "video"
				}
				title = singleTitle
				items = []Item{{Index: 1, ID: raw.ID, Title: singleTitle, URL: singleURL}}
				return title, channel, items, nil
			}
		} else {
			lastMsg = briefError(stderr.String(), runErr)
		}
		if opts.verbose {
			fmt.Fprintf(os.Stderr, "ytfast: listing attempt %d/%d with %s failed: %s\n", attempt+1, attempts, st.Name, lastMsg)
		}
		if !isTransientBotCheck(lastMsg) || attempt+1 >= attempts {
			break
		}
		if !sleepCtx(ctx, time.Duration(1500*(attempt+1))*time.Millisecond) {
			return "", "", nil, ctx.Err()
		}
	}
	return "", "", nil, errors.New(lastMsg)
}

func applyRange(items []Item, opts *options) []Item {
	start := opts.start
	if start < 1 {
		start = 1
	}
	if start > len(items) {
		return nil
	}
	items = items[start-1:]
	if opts.limit > 0 && len(items) > opts.limit {
		items = items[:opts.limit]
	}
	out := make([]Item, len(items))
	copy(out, items)
	for i := range out {
		out[i].Index = i + 1
	}
	return out
}

// buildMp4Selector mirrors the web app's MP4 picking: prefer H.264 MP4 video
// + AAC m4a audio, then MP4 video, then anything up to the requested height.
func buildMp4Selector(height int) string {
	if height > 0 {
		return fmt.Sprintf(
			"bv*[height<=%d][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[height<=%d][ext=mp4]+ba[ext=m4a]/bv*[height<=%d]+ba/b[height<=%d]/b",
			height, height, height, height,
		)
	}
	return "bv*[vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b"
}

func buildM4aSelector() string {
	return "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best[ext=mp4]/best"
}

func (e *Engine) downloadArgs(it Item, opts *options, st strategy, dir string) []string {
	args := e.baseArgs()
	args = append(args,
		"--no-playlist",
		"--no-progress",
		"--newline",
		"--socket-timeout", "20",
		"--retries", "5",
		"--fragment-retries", "5",
	)
	if opts.cookies != "" && st.UseCookies {
		args = append(args, "--cookies", opts.cookies)
	}
	if opts.proxy != "" {
		args = append(args, "--proxy", opts.proxy)
	}
	if st.Client != "" {
		args = append(args, "--extractor-args", "youtube:player_client="+st.Client)
	}
	switch opts.mode {
	case modeM4A:
		args = append(args, "-f", buildM4aSelector(), "--merge-output-format", "mp4")
	case modeMP3:
		args = append(args,
			"-f", "bestaudio/best",
			"-x", "--audio-format", "mp3",
			"--audio-quality", fmt.Sprintf("%dK", opts.bitrate),
			"--embed-metadata", "--embed-thumbnail",
		)
	case modeMP4:
		args = append(args,
			"-f", buildMp4Selector(opts.height),
			"--merge-output-format", "mp4",
			"--remux-video", "mp4",
		)
	}
	args = append(args, "-P", dir, "-o", "media.%(ext)s", it.URL)
	return args
}

// runYtDlp executes yt-dlp with a strategy, returning stderr and the error.
// stdout is discarded (progress is off), stderr is captured for diagnostics.
func (e *Engine) runYtDlp(ctx context.Context, args []string) (string, error) {
	var stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, e.YtDlp, args...)
	cmd.Stdout = io.Discard
	cmd.Stderr = &stderr
	cmd.Env = append(os.Environ(), "NO_COLOR=1")
	err := cmd.Run()
	return stderr.String(), err
}

// Output file discovery from an item's private temp dir.
func findMediaFile(dir string) (string, string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", "", err
	}
	var bestPath, bestExt string
	var bestSize int64 = -1
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		lower := strings.ToLower(name)
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".ytdl") || strings.Contains(lower, ".temp") || strings.HasSuffix(lower, ".tmp") {
			continue
		}
		// Intermediate yt-dlp files (media.f137.mp4 etc.) start with the
		// format id in the middle; prefer the plain media.<ext> name.
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		size := info.Size()
		ext := strings.TrimPrefix(filepath.Ext(lower), ".")
		if strings.HasPrefix(lower, "media.") && strings.Count(lower, ".") == 1 && size > bestSize {
			bestPath, bestExt, bestSize = filepath.Join(dir, name), ext, size
		}
	}
	if bestPath != "" {
		return bestPath, bestExt, nil
	}
	// Fallback: any non-partial file.
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		lower := strings.ToLower(entry.Name())
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".ytdl") {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			continue
		}
		if info.Size() > bestSize {
			bestPath = filepath.Join(dir, entry.Name())
			bestExt = strings.TrimPrefix(filepath.Ext(lower), ".")
			bestSize = info.Size()
		}
	}
	if bestPath == "" {
		return "", "", errors.New("yt-dlp finished but produced no file")
	}
	return bestPath, bestExt, nil
}

// extractAudioM4a copies the audio track of a progressive MP4 into .m4a
// without re-encoding (ffmpeg -c:a copy).
func (e *Engine) extractAudioM4a(ctx context.Context, input, dir string) (string, error) {
	if e.FFmpeg == "" {
		return "", errors.New("ffmpeg is required to extract audio from this progressive MP4 (not found on PATH)")
	}
	output := filepath.Join(dir, "audio.m4a")
	cmd := exec.CommandContext(ctx, e.FFmpeg,
		"-hide_banner", "-loglevel", "error",
		"-i", input,
		"-vn", "-map", "0:a:0", "-c:a", "copy",
		"-movflags", "+faststart",
		"-y", output,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", fmt.Errorf("extract audio: %s", briefError(stderr.String(), err))
	}
	return output, nil
}

type downloadedItem struct {
	path string
	ext  string
	size int64
}

// downloadItem runs one item through yt-dlp with fallback strategies. It
// returns the final temp file path and extension.
func (e *Engine) downloadItem(ctx context.Context, it Item, opts *options, dir string) (downloadedItem, error) {
	strategies := e.strategies(opts.cookies != "")
	attempts := opts.retries
	if attempts < len(strategies) {
		attempts = len(strategies)
	}
	if attempts < 1 {
		attempts = 1
	}

	var lastMsg string
	for attempt := 0; attempt < attempts; attempt++ {
		if ctx.Err() != nil {
			return downloadedItem{}, ctx.Err()
		}
		st := strategyForAttempt(strategies, attempt)
		args := e.downloadArgs(it, opts, st, dir)
		stderr, runErr := e.runYtDlp(ctx, args)
		if ctx.Err() != nil {
			return downloadedItem{}, ctx.Err()
		}
		if runErr == nil {
			path, ext, findErr := findMediaFile(dir)
			if findErr != nil {
				lastMsg = findErr.Error()
			} else {
				if opts.mode == modeM4A && (ext == "mp4" || ext == "mkv" || ext == "mov") {
					// Only a progressive MP4 was offered: extract its AAC track.
					extracted, extractErr := e.extractAudioM4a(ctx, path, dir)
					if extractErr != nil {
						return downloadedItem{}, extractErr
					}
					path = extracted
					ext = "m4a"
				}
				info, statErr := os.Stat(path)
				if statErr != nil {
					return downloadedItem{}, statErr
				}
				return downloadedItem{path: path, ext: ext, size: info.Size()}, nil
			}
		} else {
			lastMsg = briefError(stderr, runErr)
		}
		if opts.verbose {
			fmt.Fprintf(os.Stderr, "ytfast: item %d (%s) attempt %d/%d with %s failed: %s\n", it.Index, it.Title, attempt+1, attempts, st.Name, lastMsg)
		}
		if !isRetryableDownloadError(lastMsg) || attempt+1 >= attempts {
			break
		}
		// Clear partial files before the next fresh attempt.
		if entries, err := os.ReadDir(dir); err == nil {
			for _, entry := range entries {
				_ = os.Remove(filepath.Join(dir, entry.Name()))
			}
		}
		if !sleepCtx(ctx, time.Duration(1500*(attempt+1))*time.Millisecond) {
			return downloadedItem{}, ctx.Err()
		}
	}
	return downloadedItem{}, errors.New(lastMsg)
}
