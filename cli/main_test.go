package main

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSafeTitle(t *testing.T) {
	cases := []struct {
		in, fallback, want string
	}{
		{"BELLAKEO (Video Oficial) - Peso Pluma, Anitta", "x", "BELLAKEO (Video Oficial) - Peso Pluma, Anitta"},
		{`a/b\c:d*e?f"g<h>i|j`, "x", "a b c d e f g h i j"},
		{"  pontos...  ", "x", "pontos"},
		{"", "abc", "video-abc"},
		{"\x00\x01", "abc", "video-abc"},
	}
	for _, tc := range cases {
		if got := safeTitle(tc.in, tc.fallback); got != tc.want {
			t.Errorf("safeTitle(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	long := strings.Repeat("é", 150)
	got := safeTitle(long, "")
	if n := len([]rune(got)); n != 100 || !strings.HasSuffix(got, "…") {
		t.Errorf("long title: %d runes, suffix=%q", n, got[len(got)-3:])
	}
}

func TestUniqueEntryName(t *testing.T) {
	used := map[string]bool{}
	a := uniqueEntryName("Song.m4a", used)
	b := uniqueEntryName("Song.m4a", used)
	c := uniqueEntryName("song.M4A", used)
	d := uniqueEntryName("Other.m4a", used)
	if a != "Song.m4a" || b != "Song (2).m4a" || c != "song (3).M4A" || d != "Other.m4a" {
		t.Fatalf("got %q %q %q %q", a, b, c, d)
	}
}

func TestFinalFileName(t *testing.T) {
	it := Item{Title: "A/B: teste?", ID: "abc"}
	if got := finalFileName(it, "m4a", &options{mode: modeM4A}); got != "A B teste.m4a" {
		t.Errorf("m4a: %q", got)
	}
	if got := finalFileName(it, "mp4", &options{mode: modeM4A}); got != "A B teste.m4a" {
		t.Errorf("progressive mp4 extracted to m4a: %q", got)
	}
	if got := finalFileName(it, "webm", &options{mode: modeM4A}); got != "A B teste.webm" {
		t.Errorf("webm: %q", got)
	}
	if got := finalFileName(it, "mp3", &options{mode: modeMP3, bitrate: 128}); got != "A B teste 128kbps.mp3" {
		t.Errorf("mp3: %q", got)
	}
	if got := finalFileName(it, "mp4", &options{mode: modeMP4}); got != "A B teste.mp4" {
		t.Errorf("mp4: %q", got)
	}
}

func TestBuildMp4Selector(t *testing.T) {
	if got := buildMp4Selector(0); !strings.Contains(got, "vcodec^=avc1") || strings.Contains(got, "height") {
		t.Errorf("best selector: %q", got)
	}
	got := buildMp4Selector(720)
	for i := 0; i < 4; i++ {
		if !strings.Contains(got, "height<=720") {
			t.Fatalf("selector misses height cap: %q", got)
		}
	}
	if strings.Count(got, "height<=720") != 4 {
		t.Errorf("expected 4 height caps, got %q", got)
	}
}

func TestClassification(t *testing.T) {
	bot := "ERROR: [youtube] x: Sign in to confirm you’re not a bot. Use --cookies"
	if !isTransientBotCheck(bot) || !isRetryableDownloadError(bot) {
		t.Error("bot check should be transient and retryable")
	}
	if !isRetryableDownloadError("ERROR: unable to download video data: HTTP Error 403: Forbidden") {
		t.Error("403 should be retryable")
	}
	if isTransientBotCheck("ERROR: This video is private") {
		t.Error("private video is not a bot check")
	}
	if isRetryableDownloadError("ERROR: This video is private") {
		t.Error("private video is not retryable")
	}
}

func TestBriefError(t *testing.T) {
	stderr := "WARNING: something\n[youtube] Downloading\nERROR: [youtube] abc: Video unavailable\nmore"
	if got := briefError(stderr, nil); got != "[youtube] abc: Video unavailable" {
		t.Errorf("briefError: %q", got)
	}
}

func TestApplyRange(t *testing.T) {
	items := []Item{{Index: 1}, {Index: 2}, {Index: 3}, {Index: 4}, {Index: 5}}
	got := applyRange(items, &options{start: 2, limit: 2})
	if len(got) != 2 || got[0].Index != 1 || got[1].Index != 2 {
		t.Fatalf("range: %+v", got)
	}
	if out := applyRange(items, &options{start: 9}); out != nil {
		t.Errorf("start past end should be nil, got %+v", out)
	}
}

func TestNormalizeArgs(t *testing.T) {
	got := normalizeArgs([]string{"https://x", "--mp3", "--workers", "4", "--bitrate=320"})
	want := []string{"--mp3", "--workers", "4", "--bitrate=320", "https://x"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("normalizeArgs = %v, want %v", got, want)
	}
}

func TestBuildZipStoreOnly(t *testing.T) {
	dir := t.TempDir()
	// Incompressible-ish content repeated to check Method Store and names.
	data := []byte(strings.Repeat("abc123", 1000))
	p1 := filepath.Join(dir, "a.m4a")
	p2 := filepath.Join(dir, "b.m4a")
	if err := os.WriteFile(p1, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p2, data[:100], 0o644); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "out.zip")
	size, err := buildZip(dest, []zipSource{
		{entryName: "Same.m4a", path: p1},
		{entryName: "Same.m4a", path: p2},
	})
	if err != nil {
		t.Fatal(err)
	}
	if size <= 0 {
		t.Fatalf("size = %d", size)
	}
	zr, err := zip.OpenReader(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	if len(zr.File) != 2 {
		t.Fatalf("entries = %d", len(zr.File))
	}
	if zr.File[0].Name != "Same.m4a" || zr.File[1].Name != "Same (2).m4a" {
		t.Errorf("names = %q, %q", zr.File[0].Name, zr.File[1].Name)
	}
	for _, f := range zr.File {
		if f.Method != zip.Store {
			t.Errorf("%s method = %d, want Store", f.Name, f.Method)
		}
	}
	rc, err := zr.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	defer rc.Close()
	buf := make([]byte, len(data))
	if _, err := rc.Read(buf); err != nil {
		t.Fatal(err)
	}
	if string(buf) != string(data) {
		t.Error("content mismatch")
	}
}
