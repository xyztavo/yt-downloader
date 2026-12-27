package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type progressEvent struct {
	Type            string   `json:"type"`
	DownloadedBytes *int64   `json:"downloadedBytes"`
	TotalBytes      *int64   `json:"totalBytes"`
	Speed           *float64 `json:"speed"`
	Eta             *float64 `json:"eta"`
	Filename        *string  `json:"filename"`
}

type Job struct {
	ID      string
	URL     string
	Format  string
	Cookies string
	// AudioOnly makes the job extract just the audio track (ffmpeg -c:a copy)
	// into an .m4a before streaming, instead of sending the whole muxed video.
	AudioOnly bool
	// MP3Bitrate > 0 asks yt-dlp to extract/encode MP3 (with metadata/cover)
	// natively on the server, so the browser receives a finished .mp3.
	MP3Bitrate int
	tempDir    string
	ctx        context.Context
	cancel     context.CancelFunc
	createdAt  time.Time

	mu         sync.Mutex
	cond       *sync.Cond
	events     [][]byte
	done       bool
	canceled   bool
	finishedAt time.Time
	filePath   string
	fileName   string
	mimeType   string
	fileSize   int64
}

func newJob(id, rawURL, format, cookies string, audioOnly bool, mp3Bitrate int, tempDir string) *Job {
	ctx, cancel := context.WithCancel(context.Background())
	j := &Job{
		ID:         id,
		URL:        rawURL,
		Format:     format,
		Cookies:    cookies,
		AudioOnly:  audioOnly,
		MP3Bitrate: mp3Bitrate,
		tempDir:    tempDir,
		ctx:        ctx,
		cancel:     cancel,
		createdAt:  time.Now(),
	}
	j.cond = sync.NewCond(&j.mu)
	return j
}

func (j *Job) addEventLocked(v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		return
	}
	j.events = append(j.events, payload)
	j.cond.Broadcast()
}

func (j *Job) addEvent(v any) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.done {
		return
	}
	j.addEventLocked(v)
}

func (j *Job) finishFile(path, name, mimeType string, size int64) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.done {
		return
	}
	j.filePath = path
	j.fileName = name
	j.mimeType = mimeType
	j.fileSize = size
	j.done = true
	j.finishedAt = time.Now()
	j.addEventLocked(map[string]any{
		"type":     "done",
		"name":     name,
		"mimeType": mimeType,
		"size":     size,
	})
	j.cond.Broadcast()
}

func (j *Job) finishError(message string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.done {
		return
	}
	j.done = true
	j.finishedAt = time.Now()
	j.addEventLocked(map[string]any{"type": "error", "message": message})
	j.cond.Broadcast()
}

func (j *Job) streamEvents(ctx context.Context, w io.Writer, flush func()) {
	stop := context.AfterFunc(ctx, func() {
		j.mu.Lock()
		j.cond.Broadcast()
		j.mu.Unlock()
	})
	defer stop()

	index := 0
	for {
		j.mu.Lock()
		for index >= len(j.events) && !j.done && ctx.Err() == nil {
			j.cond.Wait()
		}
		batch := make([][]byte, len(j.events)-index)
		copy(batch, j.events[index:])
		index = len(j.events)
		done := j.done
		j.mu.Unlock()

		for _, event := range batch {
			if _, err := w.Write(append(event, '\n')); err != nil {
				return
			}
			if flush != nil {
				flush()
			}
		}
		if done || ctx.Err() != nil {
			return
		}
	}
}

func (j *Job) describeFile() (path, name, mimeType string, size int64, done bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.filePath, j.fileName, j.mimeType, j.fileSize, j.done
}

type JobManager struct {
	mu   sync.Mutex
	jobs map[string]*Job
}

func newJobManager() *JobManager {
	return &JobManager{jobs: make(map[string]*Job)}
}

func randomID() string {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(buf[:])
}

func (s *Server) startJob(rawURL, format, cookies string, audioOnly bool, mp3Bitrate int) (*Job, error) {
	tempDir, err := os.MkdirTemp("", "yt-job-*")
	if err != nil {
		return nil, err
	}
	j := newJob(randomID(), rawURL, format, cookies, audioOnly, mp3Bitrate, tempDir)
	s.jobs.mu.Lock()
	s.jobs.jobs[j.ID] = j
	s.jobs.mu.Unlock()
	go s.runJob(j)
	return j, nil
}

func (s *Server) removeJob(j *Job, removeDir bool) {
	s.jobs.mu.Lock()
	delete(s.jobs.jobs, j.ID)
	s.jobs.mu.Unlock()
	if removeDir && j.tempDir != "" {
		_ = os.RemoveAll(j.tempDir)
	}
}

func (s *Server) cancelJob(j *Job) {
	j.mu.Lock()
	alreadyDone := j.done
	if !alreadyDone {
		j.canceled = true
	}
	j.mu.Unlock()
	if alreadyDone {
		s.removeJob(j, true)
		return
	}
	j.cancel()
}

func (s *Server) cleanupJobsLoop() {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		now := time.Now()
		var stale []*Job
		s.jobs.mu.Lock()
		for _, j := range s.jobs.jobs {
			j.mu.Lock()
			done := j.done
			finishedAt := j.finishedAt
			createdAt := j.createdAt
			j.mu.Unlock()
			if (done && now.Sub(finishedAt) > 10*time.Minute) || (!done && now.Sub(createdAt) > time.Hour) {
				stale = append(stale, j)
			}
		}
		s.jobs.mu.Unlock()
		for _, j := range stale {
			j.cancel()
			s.removeJob(j, true)
		}
	}
}

func orderedStrategies(cached strategy, hasCache, hasCookies bool) []strategy {
	var out []strategy
	add := func(st strategy) {
		if st.UseCookies && !hasCookies {
			return
		}
		for _, existing := range out {
			if existing.Name == st.Name {
				return
			}
		}
		out = append(out, st)
	}
	if hasCache {
		add(cached)
	}
	for _, st := range extractStrategies(hasCookies) {
		add(st)
	}
	return out
}

func parseOptFloat(raw string) *float64 {
	value := strings.TrimSpace(raw)
	if value == "" || value == "NA" || value == "None" || value == "N/A" || value == "null" {
		return nil
	}
	f, err := strconv.ParseFloat(value, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return &f
}

func parseProgressLine(line string) *progressEvent {
	idx := strings.Index(line, "__PROG__")
	if idx < 0 {
		return nil
	}
	parts := strings.Split(line[idx+len("__PROG__"):], "|")
	if len(parts) < 5 {
		return nil
	}
	downloaded := parseOptFloat(parts[0])
	total := parseOptFloat(parts[1])
	estimate := parseOptFloat(parts[2])
	speed := parseOptFloat(parts[3])
	eta := parseOptFloat(parts[4])
	if total == nil || *total <= 0 {
		total = estimate
	}
	ev := &progressEvent{Type: "progress", Speed: speed, Eta: eta}
	if downloaded != nil && *downloaded >= 0 {
		v := int64(*downloaded)
		ev.DownloadedBytes = &v
	}
	if total != nil && *total > 0 {
		v := int64(*total)
		ev.TotalBytes = &v
	}
	return ev
}

func (s *Server) runJob(j *Job) {
	defer j.cancel()
	tempDir := j.tempDir
	keepTemp := false
	defer func() {
		if !keepTemp {
			_ = os.RemoveAll(tempDir)
		}
	}()

	cookiePath := ""
	if cookiesLookSignedIn(j.Cookies) {
		var err error
		cookiePath, err = writeCookies(tempDir, j.Cookies)
		if err != nil {
			j.finishError("ERROR: Could not write cookies file: " + err.Error())
			return
		}
		defer os.Remove(cookiePath)
	}
	hasCookies := cookiePath != ""
	cached, hasCache := s.engine.cachedStrategy(j.URL, hasCookies)
	strategies := orderedStrategies(cached, hasCache, hasCookies)

	var lastErr string
	cookieBad := false
	for idx, st := range strategies {
		if j.ctx.Err() != nil {
			j.finishError("ERROR: Canceled")
			return
		}
		if st.UseCookies && (!hasCookies || cookieBad) {
			continue
		}
		attemptDir := filepath.Join(tempDir, fmt.Sprintf("attempt-%d", idx))
		if err := os.MkdirAll(attemptDir, 0o755); err != nil {
			lastErr = "ERROR: " + err.Error()
			continue
		}
		result, errMsg := s.downloadAttempt(j, st, attemptDir, cookiePath)
		if result != nil {
			keepTemp = true
			j.finishFile(result.path, result.name, result.mime, result.size)
			return
		}
		_ = os.RemoveAll(attemptDir)
		if j.ctx.Err() != nil {
			j.finishError("ERROR: Canceled")
			return
		}
		if cookieError(errMsg) {
			cookieBad = true
		}
		lastErr = errMsg
		log.Printf("job %s strategy %s failed: %s", j.ID, st.Name, briefError(errMsg))
	}
	if lastErr == "" {
		lastErr = "ERROR: Download failed."
	}
	if cookieBad && !strings.Contains(strings.ToLower(lastErr), "cookies are no longer valid") {
		lastErr = "ERROR: The provided YouTube account cookies are no longer valid.\n" + lastErr
	}
	j.finishError(lastErr)
}

type attemptResult struct {
	path string
	name string
	mime string
	size int64
}

func mimeForExt(ext string) string {
	switch strings.ToLower(ext) {
	case "mp4":
		return "video/mp4"
	case "m4a":
		return "audio/mp4"
	case "mp3":
		return "audio/mpeg"
	case "webm":
		return "audio/webm"
	case "ogg", "opus":
		return "audio/ogg"
	case "aac":
		return "audio/aac"
	default:
		return "application/octet-stream"
	}
}

func (s *Server) downloadAttempt(j *Job, st strategy, attemptDir, cookiePath string) (*attemptResult, string) {
	args := s.engine.baseArgs()
	args = append(args,
		"--no-playlist",
		"--fixup", "never",
		"--no-part",
		"--no-mtime",
		"--newline",
		"--progress-template", "download:__PROG__%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
		"--socket-timeout", "20",
		"--retries", "3",
		"--fragment-retries", "5",
		"-N", "4",
	)
	if st.UseCookies && cookiePath != "" {
		args = append(args, "--cookies", cookiePath)
	}
	if st.Client != "" {
		args = append(args, "--extractor-args", "youtube:player_client="+st.Client)
	}
	if strings.Contains(j.Format, "+") {
		// Separate video + audio expression (e.g. "299+258"): let yt-dlp
		// download both and merge into MP4 with native ffmpeg (-c copy).
		args = append(args, "--merge-output-format", "mp4")
	}
	if j.MP3Bitrate > 0 {
		// Native yt-dlp postprocessing: extracts audio, encodes MP3 with
		// libmp3lame and embeds ID3 metadata + the video thumbnail as cover.
		args = append(args,
			"-x", "--audio-format", "mp3",
			"--audio-quality", strconv.Itoa(j.MP3Bitrate)+"K",
			"--embed-metadata", "--embed-thumbnail",
		)
	}
	outTemplate := filepath.Join(attemptDir, "%(title).120B [%(id)s].%(ext)s")
	args = append(args, "-f", j.Format, "-o", outTemplate, "--", j.URL)

	if !s.engine.acquire(j.ctx) {
		return nil, "ERROR: Canceled"
	}
	defer s.engine.release()

	cmd := exec.CommandContext(j.ctx, s.engine.ytdlp, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, "ERROR: " + err.Error()
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, "ERROR: " + err.Error()
	}
	if err := cmd.Start(); err != nil {
		return nil, "ERROR: " + err.Error()
	}

	var logsMu sync.Mutex
	var logs []string
	var lastEmit time.Time
	handleLine := func(raw string) {
		line := strings.TrimRight(raw, "\r")
		if ev := parseProgressLine(line); ev != nil {
			now := time.Now()
			logsMu.Lock()
			emit := now.Sub(lastEmit) >= 90*time.Millisecond
			if emit {
				lastEmit = now
			}
			logsMu.Unlock()
			if emit {
				j.addEvent(ev)
			}
			return
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "[debug]") {
			return
		}
		logsMu.Lock()
		logs = append(logs, trimmed)
		if len(logs) > 100 {
			logs = logs[len(logs)-100:]
		}
		logsMu.Unlock()
	}
	scan := func(rc io.Reader) {
		scanner := bufio.NewScanner(rc)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for scanner.Scan() {
			handleLine(scanner.Text())
		}
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); scan(stdout) }()
	go func() { defer wg.Done(); scan(stderr) }()
	wg.Wait()
	waitErr := cmd.Wait()

	logsMu.Lock()
	allLogs := strings.Join(logs, "\n")
	logsMu.Unlock()

	if waitErr != nil {
		if j.ctx.Err() != nil {
			return nil, "ERROR: Canceled"
		}
		msg := summarizeYtDlpError(allLogs, waitErr)
		if !strings.Contains(msg, "ERROR:") {
			msg = "ERROR: " + msg
		}
		return nil, msg
	}

	output, err := findOutputFile(attemptDir)
	if err != nil {
		return nil, "ERROR: " + err.Error()
	}
	finalPath := output
	finalName := filepath.Base(output)
	isTS := isMPEGTS(output)
	if j.AudioOnly && strings.ToLower(filepath.Ext(output)) != ".m4a" {
		// M4A copy fallback from a muxed stream (web_embedded gives only muxed
		// HLS/progressive formats): extract the AAC track without re-encoding.
		// Doing it here avoids sending the whole video to the browser and
		// skips the browser's ffmpeg.wasm extraction.
		extracted, extractErr := s.extractAudioToM4a(j.ctx, output, isTS)
		if extractErr != nil {
			return nil, "ERROR: " + extractErr.Error()
		}
		_ = os.Remove(output)
		finalPath = extracted
		finalName = filepath.Base(extracted)
	} else if isTS {
		remuxed, remuxErr := s.remuxToMP4(j.ctx, output)
		if remuxErr != nil {
			return nil, "ERROR: " + remuxErr.Error()
		}
		_ = os.Remove(output)
		finalPath = remuxed
		finalName = filepath.Base(remuxed)
	}
	info, err := os.Stat(finalPath)
	if err != nil {
		return nil, "ERROR: " + err.Error()
	}
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(finalName)), ".")
	return &attemptResult{
		path: finalPath,
		name: finalName,
		mime: mimeForExt(ext),
		size: info.Size(),
	}, ""
}

func findOutputFile(dir string) (string, error) {
	var best string
	var bestSize int64
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil || entry == nil || entry.IsDir() {
			return nil
		}
		name := entry.Name()
		lower := strings.ToLower(name)
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".ytdl") ||
			strings.HasSuffix(lower, ".temp") || strings.HasSuffix(lower, ".tmp") ||
			strings.Contains(lower, ".part-frag") {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		if info.Size() >= bestSize {
			best = path
			bestSize = info.Size()
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if best == "" {
		return "", errors.New("yt-dlp produced no output file")
	}
	return best, nil
}

func isMPEGTS(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var buf [377]byte
	n, _ := io.ReadFull(f, buf[:])
	return n >= 189 && buf[0] == 0x47 && buf[188] == 0x47
}

// extractAudioToM4a copies the first audio track of a muxed MP4/MPEG-TS file
// into an .m4a container without re-encoding (ffmpeg -vn -c:a copy).
func (s *Server) extractAudioToM4a(ctx context.Context, input string, fromTS bool) (string, error) {
	if s.engine.ffmpeg == "" {
		return "", errors.New("ffmpeg is not available on the server (needed to extract the original audio track)")
	}
	base := strings.TrimSuffix(filepath.Base(input), filepath.Ext(input))
	dir := filepath.Join(filepath.Dir(input), "audio")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	output := filepath.Join(dir, base+".m4a")
	extractCtx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	args := []string{"-y", "-hide_banner", "-loglevel", "error", "-i", input, "-vn", "-map", "0:a:0", "-c:a", "copy"}
	if fromTS {
		args = append(args, "-bsf:a", "aac_adtstoasc")
	}
	args = append(args, "-movflags", "+faststart", output)
	cmd := exec.CommandContext(extractCtx, s.engine.ffmpeg, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("ffmpeg audio extraction failed: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	if info, err := os.Stat(output); err != nil || info.Size() == 0 {
		return "", errors.New("ffmpeg audio extraction produced no output")
	}
	return output, nil
}

func (s *Server) remuxToMP4(ctx context.Context, input string) (string, error) {
	if s.engine.ffmpeg == "" {
		return "", errors.New("ffmpeg is not available on the server (needed to remux HLS streams to MP4)")
	}
	base := strings.TrimSuffix(filepath.Base(input), filepath.Ext(input))
	dir := filepath.Join(filepath.Dir(input), "remuxed")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	output := filepath.Join(dir, base+".mp4")
	remuxCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(remuxCtx, s.engine.ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", input, "-c", "copy", "-movflags", "+faststart", output)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("ffmpeg remux failed: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	return output, nil
}
