package main

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Config struct {
	Host           string
	Port           string
	AccessKey      string
	AllowedOrigins []string
	YtDlpPath      string
	FFmpegPath     string
	CacheDir       string
	MaxWorkers     int
}

// Loads proxy/.dev.vars (or ../proxy/.dev.vars when run from server/) so the
// Go server can reuse the same ACCESS_KEY configured for the Node/Worker proxy.
func loadEnvFileIfPresent() {
	candidates := make([]string, 0, 4)
	if p := os.Getenv("YT_DOWNLOADER_ENV"); p != "" {
		candidates = append(candidates, p)
	}
	candidates = append(candidates, "proxy/.dev.vars", "../proxy/.dev.vars", ".dev.vars")
	for _, path := range candidates {
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			i := strings.IndexByte(line, '=')
			if i <= 0 {
				continue
			}
			key := strings.TrimSpace(line[:i])
			val := strings.TrimSpace(line[i+1:])
			if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
				val = val[1 : len(val)-1]
			}
			if key != "" && os.Getenv(key) == "" {
				_ = os.Setenv(key, val)
			}
		}
		_ = f.Close()
		return
	}
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func loadConfig() (*Config, error) {
	loadEnvFileIfPresent()
	key := os.Getenv("ACCESS_KEY")
	if strings.TrimSpace(key) == "" {
		return nil, errors.New("ACCESS_KEY is not set (environment or proxy/.dev.vars)")
	}

	var origins []string
	for _, item := range strings.Split(os.Getenv("ALLOWED_ORIGINS"), ",") {
		if item = strings.TrimSpace(item); item != "" {
			origins = append(origins, item)
		}
	}
	if len(origins) == 0 {
		origins = []string{
			"http://localhost:5173",
			"http://127.0.0.1:5173",
			"http://localhost:4173",
			"http://127.0.0.1:4173",
			"https://xyztavo.github.io",
		}
	}

	maxWorkers := 8
	if raw := strings.TrimSpace(os.Getenv("MAX_WORKERS")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 32 {
			maxWorkers = n
		}
	}

	cacheDir := strings.TrimSpace(os.Getenv("YTDLP_CACHE_DIR"))
	if cacheDir == "" {
		if dir, err := os.UserCacheDir(); err == nil && dir != "" {
			cacheDir = filepath.Join(dir, "yt-downloader")
		} else {
			cacheDir = filepath.Join(os.TempDir(), "yt-downloader-cache")
		}
	}

	return &Config{
		Host:           envOr("HOST", "127.0.0.1"),
		Port:           envOr("PORT", "8787"),
		AccessKey:      key,
		AllowedOrigins: origins,
		YtDlpPath:      strings.TrimSpace(os.Getenv("YTDLP_PATH")),
		FFmpegPath:     strings.TrimSpace(os.Getenv("FFMPEG_PATH")),
		CacheDir:       cacheDir,
		MaxWorkers:     maxWorkers,
	}, nil
}
