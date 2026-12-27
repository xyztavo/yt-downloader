package main

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

type zipSource struct {
	entryName string
	path      string
}

// buildZip writes the finished files into one store-only .zip (no
// recompression, ZIP64 automatic) at dest. It writes to dest+".tmp" first and
// renames into place so a canceled run never leaves a half zip.
func buildZip(dest string, sources []zipSource) (int64, error) {
	if len(sources) == 0 {
		return 0, fmt.Errorf("nothing to zip")
	}
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".ytfast-zip-*.tmp")
	if err != nil {
		return 0, err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}

	zw := zip.NewWriter(tmp)
	used := make(map[string]bool)
	for _, src := range sources {
		name := uniqueEntryName(src.entryName, used)
		info, err := os.Stat(src.path)
		if err != nil {
			zw.Close()
			cleanup()
			return 0, err
		}
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			zw.Close()
			cleanup()
			return 0, err
		}
		hdr.Name = name
		hdr.Method = zip.Store
		hdr.Flags &^= 0x8 // sizes are known from FileInfoHeader; no data descriptor needed
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			zw.Close()
			cleanup()
			return 0, err
		}
		f, err := os.Open(src.path)
		if err != nil {
			zw.Close()
			cleanup()
			return 0, err
		}
		_, copyErr := io.Copy(w, f)
		_ = f.Close()
		if copyErr != nil {
			zw.Close()
			cleanup()
			return 0, copyErr
		}
	}
	if err := zw.Close(); err != nil {
		cleanup()
		return 0, err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	if err := os.Chmod(tmpPath, 0o644); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	if err := os.Rename(tmpPath, dest); err != nil {
		_ = os.Remove(tmpPath)
		return 0, err
	}
	info, err := os.Stat(dest)
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// uniquePath returns dir/name, or dir/name (2).ext, … if that path exists.
func uniquePath(dir, name string) string {
	candidate := filepath.Join(dir, name)
	if _, err := os.Stat(candidate); os.IsNotExist(err) {
		return candidate
	}
	base, ext := splitExt(name)
	for n := 2; ; n++ {
		candidate = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", base, n, ext))
		if _, err := os.Stat(candidate); os.IsNotExist(err) {
			return candidate
		}
	}
}
