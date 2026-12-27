package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

var allowedProxyHosts = []string{
	"youtube.com",
	"youtu.be",
	"youtube-nocookie.com",
	"googlevideo.com",
}

func isAllowedProxyHost(hostname string) bool {
	host := strings.ToLower(strings.TrimSuffix(hostname, "."))
	if host == "" || strings.Contains(host, "..") {
		return false
	}
	for _, domain := range allowedProxyHosts {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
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

func asciiJSON(value any) string {
	raw, err := json.Marshal(value)
	if err != nil {
		return "null"
	}
	var sb strings.Builder
	for _, r := range string(raw) {
		switch {
		case r <= 0x7e:
			sb.WriteRune(r)
		case r <= 0xffff:
			fmt.Fprintf(&sb, "\\u%04x", r)
		default:
			r -= 0x10000
			fmt.Fprintf(&sb, "\\u%04x\\u%04x", 0xd800+(r>>10), 0xdc00+(r&0x3ff))
		}
	}
	return sb.String()
}

func asciiHeader(value string) string {
	var sb strings.Builder
	for _, r := range value {
		if r >= 0x20 && r <= 0x7e {
			sb.WriteRune(r)
		}
	}
	return sb.String()
}

func refuseProxy(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, message)
}

func parseProxyTarget(rawURL string) (*url.URL, int, string) {
	if rawURL == "" {
		return nil, http.StatusBadRequest, "Missing url parameter"
	}
	target, err := url.Parse(rawURL)
	if err != nil || target.Scheme == "" || target.Host == "" {
		return nil, http.StatusBadRequest, "Invalid url parameter"
	}
	if target.Scheme != "https" {
		return nil, http.StatusForbidden, "Only https targets are allowed"
	}
	if target.User != nil {
		return nil, http.StatusForbidden, "Credentials in target URL are not allowed"
	}
	if target.Port() != "" && target.Port() != "443" {
		return nil, http.StatusForbidden, "Only the default HTTPS port is allowed"
	}
	if !isAllowedProxyHost(target.Hostname()) {
		return nil, http.StatusForbidden, "Target domain not allowed"
	}
	return target, 0, ""
}

func isGoogleSorryRedirect(location string, target *url.URL) bool {
	if location == "" {
		return false
	}
	redirect, err := url.Parse(location)
	if err != nil {
		return false
	}
	resolved := target.ResolveReference(redirect)
	host := strings.ToLower(resolved.Hostname())
	if host != "google.com" && !strings.HasSuffix(host, ".google.com") {
		return false
	}
	return resolved.Path == "/sorry" || strings.HasPrefix(resolved.Path, "/sorry/")
}

// handleProxy keeps the original yt-dlp-wasm CORS relay protocol working, so
// this single Go binary can replace proxy/server.mjs on port 8787.
func (s *Server) handleProxy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodPost {
		w.Header().Set("Allow", "GET, HEAD, POST, OPTIONS")
		refuseProxy(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	target, status, message := parseProxyTarget(r.URL.Query().Get("url"))
	if target == nil {
		refuseProxy(w, status, message)
		return
	}

	reqHeaders := make(http.Header)
	if raw := r.Header.Get("X-Ytdlp-Headers"); raw != "" {
		var parsed map[string]any
		if err := json.Unmarshal([]byte(raw), &parsed); err != nil || parsed == nil {
			refuseProxy(w, http.StatusBadRequest, "Invalid X-Ytdlp-Headers")
			return
		}
		for name, value := range parsed {
			if value == nil {
				continue
			}
			if arr, ok := value.([]any); ok {
				for _, item := range arr {
					if item != nil {
						reqHeaders.Add(name, fmt.Sprint(item))
					}
				}
				continue
			}
			reqHeaders.Add(name, fmt.Sprint(value))
		}
	}
	reqHeaders.Del("Accept-Encoding")
	reqHeaders.Del("Host")

	var body io.Reader
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Body != nil {
		body = r.Body
	}
	req, err := http.NewRequestWithContext(r.Context(), r.Method, target.String(), body)
	if err != nil {
		refuseProxy(w, http.StatusBadGateway, "Upstream fetch failed: "+err.Error())
		return
	}
	req.Header = reqHeaders
	if body != nil {
		req.ContentLength = r.ContentLength
	}

	client := &http.Client{
		Transport: s.proxyTransport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		refuseProxy(w, http.StatusBadGateway, "Upstream fetch failed: "+err.Error())
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		if isGoogleSorryRedirect(resp.Header.Get("Location"), target) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("X-Ytdlp-Status", "429")
			w.Header().Set("X-Ytdlp-Reason", "Too Many Requests")
			w.Header().Set("X-Ytdlp-Response-Headers", asciiJSON([][2]string{{"content-type", "text/plain; charset=utf-8"}}))
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "Sign in to confirm you're not a bot. YouTube flagged this proxy IP.\n")
			return
		}
	}

	pairs := make([][2]string, 0, len(resp.Header))
	for name, values := range resp.Header {
		for _, value := range values {
			pairs = append(pairs, [2]string{strings.ToLower(name), value})
		}
	}
	reason := strings.TrimPrefix(resp.Status, strconv.Itoa(resp.StatusCode)+" ")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Ytdlp-Status", strconv.Itoa(resp.StatusCode))
	w.Header().Set("X-Ytdlp-Reason", asciiHeader(reason))
	w.Header().Set("X-Ytdlp-Response-Headers", asciiJSON(pairs))

	if resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusNotModified {
		w.WriteHeader(http.StatusOK)
		return
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	buf := make([]byte, 32*1024)
	flusher, _ := w.(http.Flusher)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if readErr != nil {
			return
		}
	}
}
