// Command ytfast downloads a YouTube playlist (or a single video) with a pool
// of native yt-dlp processes and packs the results into one store-only .zip.
// Files are written to disk as they finish, so memory use stays flat even for
// long playlists.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

const version = "1.0.0"

type mode int

const (
	modeM4A mode = iota
	modeMP3
	modeMP4
)

func (m mode) label(bitrate, height int) string {
	switch m {
	case modeMP3:
		return fmt.Sprintf("MP3 %d kbps", bitrate)
	case modeMP4:
		if height > 0 {
			return fmt.Sprintf("MP4 (up to %dp)", height)
		}
		return "MP4 (best)"
	default:
		return "M4A (original audio, no MP3 encoding)"
	}
}

type options struct {
	url       string
	mode      mode
	bitrate   int
	height    int
	workers   int
	outDir    string
	zipName   string
	zip       bool
	keepFiles bool
	cookies   string
	proxy     string
	start     int
	limit     int
	ytdlp     string
	ffmpeg    string
	retries   int
	verbose   bool
	showHelp  bool
	showVer   bool
}

var valueFlags = map[string]bool{
	"bitrate": true, "height": true, "workers": true, "out": true, "name": true,
	"cookies": true, "proxy": true, "start": true, "limit": true, "ytdlp": true,
	"ffmpeg": true, "retries": true,
}

// normalizeArgs lets flags appear before or after the URL (the standard flag
// package stops parsing at the first positional argument). "--" ends flags.
func normalizeArgs(args []string) []string {
	var flags, positional []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if strings.HasPrefix(arg, "-") && arg != "-" {
			flags = append(flags, arg)
			name := strings.TrimLeft(arg, "-")
			if strings.Contains(name, "=") {
				continue
			}
			if valueFlags[name] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
			continue
		}
		positional = append(positional, arg)
	}
	return append(flags, positional...)
}

func usage(fs *flag.FlagSet) {
	out := fs.Output()
	fmt.Fprintf(out, `ytfast %s — fast YouTube playlist downloader (native Go + yt-dlp)

Usage:
  ytfast [flags] <playlist-or-video-url>

Modes (default: --m4a):
  --m4a                original audio copied without MP3 encoding (AAC .m4a, else
                       WebM/Opus, else AAC extracted from a progressive MP4)
  --mp3                convert to stereo MP3 with native ffmpeg
  --bitrate N          MP3 bitrate in kbps: 128, 192 or 320 (default 192)
  --mp4                best MP4 (H.264 preferred, no re-encode)
  --height N           MP4 height limit, e.g. 720 or 1080 (default: best)

Download:
  --workers N          parallel yt-dlp processes (default: min(8, CPU cores))
  --out DIR            output directory (default: current directory)
  --name NAME          zip file name (default: "<playlist title>.zip")
  --zip                build one store-only .zip (default true; use --zip=false to skip)
  --keep-files         also keep the individual files in --out
  --start N            1-based first playlist item (default 1)
  --limit N            only the first N items from --start
  --retries N          attempts per item/listing with fallback clients (default 3)

Network:
  --cookies FILE       Netscape cookies.txt passed to yt-dlp (optional)
  --proxy URL          proxy passed to yt-dlp, e.g. socks5://127.0.0.1:1080

Tools:
  --ytdlp PATH         yt-dlp binary (default: PATH, then ~/.cache/yt-downloader/yt-dlp;
                       downloaded automatically when missing)
  --ffmpeg PATH        ffmpeg binary (needed for MP3, MP4 and progressive-MP4 extraction)
  --verbose            print child retries and diagnostics
  --version            print version
  -h, --help           show this help

Examples:
  ytfast "https://www.youtube.com/playlist?list=PL..." --m4a --workers 8
  ytfast "https://www.youtube.com/playlist?list=PL..." --mp3 --bitrate 320 --limit 50
  ytfast "https://www.youtube.com/watch?v=..." --mp4 --height 1080 --keep-files
`, version)
}

func defaultWorkers() int {
	n := runtime.NumCPU()
	if n < 2 {
		n = 2
	}
	if n > 8 {
		n = 8
	}
	return n
}

func parseOptions(args []string) (*options, error) {
	opts := &options{bitrate: 192, workers: defaultWorkers(), outDir: ".", zip: true, start: 1, retries: 3}
	fs := flag.NewFlagSet("ytfast", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.Usage = func() { usage(fs) }

	var m4a, mp3, mp4 bool
	fs.BoolVar(&m4a, "m4a", false, "")
	fs.BoolVar(&mp3, "mp3", false, "")
	fs.BoolVar(&mp4, "mp4", false, "")
	fs.IntVar(&opts.bitrate, "bitrate", opts.bitrate, "")
	fs.IntVar(&opts.height, "height", 0, "")
	fs.IntVar(&opts.workers, "workers", opts.workers, "")
	fs.StringVar(&opts.outDir, "out", opts.outDir, "")
	fs.StringVar(&opts.zipName, "name", "", "")
	fs.BoolVar(&opts.zip, "zip", true, "")
	fs.BoolVar(&opts.keepFiles, "keep-files", false, "")
	fs.StringVar(&opts.cookies, "cookies", "", "")
	fs.StringVar(&opts.proxy, "proxy", "", "")
	fs.IntVar(&opts.start, "start", 1, "")
	fs.IntVar(&opts.limit, "limit", 0, "")
	fs.StringVar(&opts.ytdlp, "ytdlp", "", "")
	fs.StringVar(&opts.ffmpeg, "ffmpeg", "", "")
	fs.IntVar(&opts.retries, "retries", 3, "")
	fs.BoolVar(&opts.verbose, "verbose", false, "")
	fs.BoolVar(&opts.showVer, "version", false, "")

	if err := fs.Parse(normalizeArgs(args)); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			opts.showHelp = true
			return opts, nil
		}
		return nil, err
	}
	if opts.showVer {
		return opts, nil
	}
	pos := fs.Args()
	if len(pos) == 0 {
		return nil, errors.New("missing playlist or video URL (see --help)")
	}
	if len(pos) > 1 {
		return nil, fmt.Errorf("expected one URL, got %d", len(pos))
	}
	opts.url = strings.TrimSpace(pos[0])
	if !strings.HasPrefix(opts.url, "http://") && !strings.HasPrefix(opts.url, "https://") {
		return nil, fmt.Errorf("URL must start with http:// or https:// (got %q)", opts.url)
	}

	modes := 0
	if m4a {
		modes++
	}
	if mp3 {
		modes++
	}
	if mp4 {
		modes++
	}
	if modes > 1 {
		return nil, errors.New("choose only one of --m4a, --mp3, --mp4")
	}
	switch {
	case mp3:
		opts.mode = modeMP3
	case mp4:
		opts.mode = modeMP4
	default:
		opts.mode = modeM4A
	}
	if opts.mode == modeMP3 {
		switch opts.bitrate {
		case 128, 192, 320:
		default:
			return nil, fmt.Errorf("--bitrate must be 128, 192 or 320 (got %d)", opts.bitrate)
		}
	}
	if opts.height < 0 {
		return nil, errors.New("--height must be 0 (best) or positive")
	}
	if opts.workers < 1 || opts.workers > 32 {
		return nil, errors.New("--workers must be between 1 and 32")
	}
	if opts.start < 1 {
		return nil, errors.New("--start must be >= 1")
	}
	if opts.limit < 0 {
		return nil, errors.New("--limit must be >= 0 (0 = all)")
	}
	if opts.retries < 1 {
		return nil, errors.New("--retries must be >= 1")
	}
	if opts.cookies != "" {
		if info, err := os.Stat(opts.cookies); err != nil || info.IsDir() {
			return nil, fmt.Errorf("cookies file %q not found", opts.cookies)
		}
	}
	if opts.zipName != "" {
		opts.zipName = filepath.Base(opts.zipName)
		if opts.zipName == "." || opts.zipName == string(filepath.Separator) {
			opts.zipName = ""
		}
	}
	return opts, nil
}

type itemState int

const (
	statePending itemState = iota
	stateDone
	stateFailed
)

type itemResult struct {
	state     itemState
	title     string
	final     string
	path      string
	size      int64
	elapsed   time.Duration
	errText   string
	transient bool
}

func finalFileName(it Item, ext string, opts *options) string {
	base := safeTitle(it.Title, it.ID)
	switch opts.mode {
	case modeMP3:
		return fmt.Sprintf("%s %dkbps.mp3", base, opts.bitrate)
	case modeMP4:
		return base + ".mp4"
	default:
		ext = strings.ToLower(ext)
		switch ext {
		case "", "m4a", "mp4", "mkv", "mov":
			return base + ".m4a"
		case "webm":
			return base + ".webm"
		case "ogg", "oga", "opus":
			return base + ".ogg"
		default:
			return base + "." + ext
		}
	}
}

func formatSize(bytes int64) string {
	const unit = 1024
	if bytes < unit {
		return fmt.Sprintf("%d B", bytes)
	}
	div, exp := int64(unit), 0
	for n := bytes / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(bytes)/float64(div), "KMGTPE"[exp])
}

func formatElapsed(d time.Duration) string {
	if d < time.Second {
		return fmt.Sprintf("%.1fs", d.Seconds())
	}
	if d < time.Minute {
		return fmt.Sprintf("%.1fs", d.Seconds())
	}
	seconds := int(d.Seconds())
	return fmt.Sprintf("%dm%02ds", seconds/60, seconds%60)
}

func run(args []string) int {
	opts, err := parseOptions(args)
	if err != nil {
		fmt.Fprintln(os.Stderr, "ytfast:", err)
		return 2
	}
	if opts.showHelp {
		return 0
	}
	if opts.showVer {
		fmt.Println("ytfast " + version)
		return 0
	}

	parentCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	engine, err := newEngine(opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "ytfast:", err)
		return 1
	}
	ffmpegLabel := "not found (M4A only unless no audio-only stream exists)"
	if engine.FFmpeg != "" {
		ffmpegLabel = engine.FFmpeg
	}
	jsLabel := engine.JSRuntime
	if jsLabel == "" {
		jsLabel = "none (install node, deno or bun for YouTube JS challenges)"
	}
	fmt.Printf("ytfast %s · yt-dlp %s · JS runtime: %s\n", version, engine.Version, jsLabel)
	if opts.mode != modeM4A || opts.verbose {
		fmt.Printf("ffmpeg: %s\n", ffmpegLabel)
	}

	fmt.Printf("Reading %s…\n", opts.url)
	title, channel, items, err := engine.extractList(parentCtx, opts.url, opts)
	if err != nil {
		if parentCtx.Err() != nil {
			fmt.Fprintln(os.Stderr, "Interrupted.")
			return 130
		}
		fmt.Fprintf(os.Stderr, "ytfast: could not read the playlist/video: %v\n", err)
		if isTransientBotCheck(err.Error()) {
			fmt.Fprintln(os.Stderr, "Hint: YouTube asked for a bot check. Try --cookies cookies.txt (signed-in export), --workers fewer, or a residential --proxy.")
		}
		return 1
	}
	if len(items) == 0 {
		fmt.Fprintf(os.Stderr, "ytfast: no videos selected (playlist has fewer entries than --start %d)\n", opts.start)
		return 1
	}

	selectedLabel := fmt.Sprintf("%d video%s", len(items), plural(len(items)))
	if channel != "" {
		selectedLabel += " · " + channel
	}
	fmt.Printf("%s · %s\n", title, selectedLabel)
	fmt.Printf("Mode: %s · %d worker%s\n", opts.mode.label(opts.bitrate, opts.height), opts.workers, plural(opts.workers))

	if err := os.MkdirAll(opts.outDir, 0o755); err != nil {
		fmt.Fprintln(os.Stderr, "ytfast:", err)
		return 1
	}
	tmpRoot, err := os.MkdirTemp(opts.outDir, ".ytfast-")
	if err != nil {
		fmt.Fprintln(os.Stderr, "ytfast:", err)
		return 1
	}
	defer os.RemoveAll(tmpRoot)

	runCtx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	results := make([]itemResult, len(items))
	jobs := make(chan Item)

	var mu sync.Mutex
	var abortErr error
	finished := 0
	totalBytes := int64(0)
	startedAt := time.Now()
	width := len(fmt.Sprintf("%d", len(items)))

	// abortOnce records the first transient bot check/429 and cancels the run
	// so the remaining workers stop picking up new items.
	abortOnce := func(message string) {
		if abortErr != nil {
			return
		}
		abortErr = errors.New(message)
		fmt.Fprintln(os.Stderr)
		fmt.Fprintf(os.Stderr, "ytfast: bot check / rate limit — stopping the remaining workers: %s\n", message)
		cancel()
	}

	processItem := func(ctx context.Context, it Item) itemResult {
		itemDir := filepath.Join(tmpRoot, fmt.Sprintf("item-%04d", it.Index))
		if err := os.MkdirAll(itemDir, 0o755); err != nil {
			return itemResult{state: stateFailed, title: it.Title, errText: err.Error()}
		}
		if opts.verbose {
			mu.Lock()
			fmt.Printf("  worker start · [%d/%d] %s\n", it.Index, len(items), it.Title)
			mu.Unlock()
		}
		started := time.Now()
		dl, err := engine.downloadItem(ctx, it, opts, itemDir)
		elapsed := time.Since(started)
		if err != nil {
			if ctx.Err() != nil && parentCtx.Err() != nil {
				return itemResult{state: statePending, title: it.Title}
			}
			if ctx.Err() != nil {
				// Aborted by another worker's bot check (or parent cancel):
				// this item was not finished and should be reported skipped.
				return itemResult{state: statePending, title: it.Title}
			}
			msg := err.Error()
			return itemResult{state: stateFailed, title: it.Title, elapsed: elapsed, errText: msg, transient: isTransientBotCheck(msg)}
		}
		return itemResult{
			state:   stateDone,
			title:   it.Title,
			final:   finalFileName(it, dl.ext, opts),
			path:    dl.path,
			size:    dl.size,
			elapsed: elapsed,
		}
	}

	var wg sync.WaitGroup
	for w := 0; w < opts.workers; w++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for it := range jobs {
				res := processItem(runCtx, it)
				mu.Lock()
				results[it.Index-1] = res
				switch res.state {
				case stateDone:
					finished++
					totalBytes += res.size
					fmt.Printf("[%*d/%d] OK   %6.1fs  %s (%s)\n", width, finished, len(items), res.elapsed.Seconds(), res.title, formatSize(res.size))
				case stateFailed:
					finished++
					fmt.Printf("[%*d/%d] FAIL %6.1fs  %s — %s\n", width, finished, len(items), res.elapsed.Seconds(), res.title, res.errText)
					if res.transient {
						abortOnce(res.errText)
					}
				}
				mu.Unlock()
			}
			_ = workerID
		}(w)
	}

	go func() {
		defer close(jobs)
		for _, it := range items {
			select {
			case jobs <- it:
			case <-runCtx.Done():
				return
			}
		}
	}()

	wg.Wait()
	cancel()

	var done []itemResult
	var failed []itemResult
	skipped := 0
	for _, res := range results {
		switch res.state {
		case stateDone:
			done = append(done, res)
		case stateFailed:
			failed = append(failed, res)
		default:
			skipped++
		}
	}

	exitCode := 0
	if len(failed) > 0 || skipped > 0 || abortErr != nil {
		exitCode = 1
	}
	interrupted := parentCtx.Err() != nil
	if interrupted {
		exitCode = 130
	}

	// Build the zip while the files are still in the temp dir.
	zipPath := ""
	zipSize := int64(0)
	zipErr := error(nil)
	if opts.zip && len(done) > 0 {
		name := opts.zipName
		if name == "" {
			name = safeTitle(title, "playlist") + ".zip"
		} else if !strings.HasSuffix(strings.ToLower(name), ".zip") {
			name += ".zip"
		}
		zipPath = uniquePath(opts.outDir, name)
		sources := make([]zipSource, 0, len(done))
		for _, res := range done {
			sources = append(sources, zipSource{entryName: res.final, path: res.path})
		}
		size, err := buildZip(zipPath, sources)
		if err != nil {
			zipErr = err
			zipPath = ""
		} else {
			zipSize = size
		}
	}

	// Keep individual files when asked, when --zip=false, or if the zip
	// failed (never throw away finished downloads because of a zip error).
	keep := opts.keepFiles || !opts.zip || zipErr != nil
	if keep && len(done) > 0 {
		kept := 0
		used := make(map[string]bool)
		for i := range done {
			name := uniqueEntryName(done[i].final, used)
			dest := uniquePath(opts.outDir, name)
			if err := os.Rename(done[i].path, dest); err != nil {
				fmt.Fprintf(os.Stderr, "ytfast: could not keep %s: %v\n", name, err)
				continue
			}
			kept++
		}
		if kept > 0 && (opts.keepFiles || !opts.zip || zipErr != nil) {
			fmt.Printf("Kept %d file%s in %s\n", kept, plural(kept), opts.outDir)
		}
	}

	totalTime := time.Since(startedAt)
	fmt.Println()
	if len(failed) > 0 {
		fmt.Printf("Failed (%d):\n", len(failed))
		for _, res := range failed {
			fmt.Printf("  - %s: %s\n", res.title, res.errText)
		}
	}
	if zipPath != "" {
		fmt.Printf("Zip: %s (%s)\n", zipPath, formatSize(zipSize))
	}
	if zipErr != nil {
		fmt.Fprintf(os.Stderr, "ytfast: could not build the zip: %v\n", zipErr)
	}
	if abortErr != nil {
		fmt.Fprintf(os.Stderr, "Aborted: %v\n", abortErr)
		fmt.Fprintln(os.Stderr, "Hint: YouTube asked for a bot check / rate limit. Use --cookies cookies.txt (signed-in export), fewer --workers, or a residential --proxy.")
	}
	if interrupted {
		fmt.Fprintln(os.Stderr, "Interrupted by user.")
	}
	parts := []string{fmt.Sprintf("%d ok", len(done))}
	if len(failed) > 0 {
		parts = append(parts, fmt.Sprintf("%d failed", len(failed)))
	}
	if skipped > 0 {
		parts = append(parts, fmt.Sprintf("%d skipped", skipped))
	}
	parts = append(parts, formatElapsed(totalTime))
	if len(done) > 0 && opts.zip && zipPath != "" {
		parts = append(parts, fmt.Sprintf("%s total", formatSize(totalBytes)))
	}
	fmt.Printf("Done: %s\n", strings.Join(parts, " · "))
	return exitCode
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func main() {
	os.Exit(run(os.Args[1:]))
}
