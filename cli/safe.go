package main

import (
	"fmt"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

// safeTitle mirrors the web app's safeTitle: strips characters that are
// awkward in file names while keeping accents and normal punctuation, collapses
// whitespace and limits the base name length in runes.
func safeTitle(title, fallback string) string {
	title = strings.ToValidUTF8(title, "")
	var b strings.Builder
	for _, r := range title {
		switch {
		case r < 0x20 || r == 0x7f:
			b.WriteByte(' ')
		case strings.ContainsRune(`\/:*?"<>|`, r):
			b.WriteByte(' ')
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.Join(strings.Fields(b.String()), " ")
	cleaned = strings.TrimRight(cleaned, ". ")
	if cleaned == "" {
		cleaned = "video"
		if fallback != "" {
			cleaned += "-" + fallback
		}
	}
	const maxRunes = 100
	if utf8.RuneCountInString(cleaned) > maxRunes {
		runes := []rune(cleaned)
		cleaned = strings.TrimRight(string(runes[:maxRunes-1]), ". ") + "…"
	}
	return cleaned
}

// splitExt splits "title (2).m4a" into "title (2)" and ".m4a". Hidden file
// names (leading dot, no other dot) are treated as having no extension.
func splitExt(name string) (base, ext string) {
	ext = path.Ext(name)
	if ext == name || ext == "" {
		return name, ""
	}
	return strings.TrimSuffix(name, ext), ext
}

// uniqueEntryName returns a name not yet present in used (case-insensitive on
// the first occurrence), appending " (2)", " (3)" … before the extension.
func uniqueEntryName(name string, used map[string]bool) string {
	candidate := name
	base, ext := splitExt(name)
	for n := 2; used[strings.ToLower(candidate)]; n++ {
		candidate = fmt.Sprintf("%s (%d)%s", base, n, ext)
	}
	used[strings.ToLower(candidate)] = true
	return candidate
}

// trimFilename keeps rune-safe truncation helpers honest for tests.
var _ = unicode.IsSpace
