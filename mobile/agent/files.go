package main

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type FileRootBookmark struct {
	Label string `json:"label"`
	Path  string `json:"path"`
}

type ServerFileEntry struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	IsDir       bool   `json:"isDir"`
	SizeBytes   int64  `json:"sizeBytes"`
	ModifiedAt  string `json:"modifiedAt"`
	Permissions string `json:"permissions"`
	Previewable bool   `json:"previewable"`
}

type FileListResponse struct {
	CurrentPath string             `json:"currentPath"`
	ParentPath  *string            `json:"parentPath"`
	Roots       []FileRootBookmark `json:"roots"`
	Entries     []ServerFileEntry  `json:"entries"`
}

var previewableExts = map[string]bool{
	".txt": true, ".log": true, ".json": true, ".md": true, ".py": true,
	".js": true, ".mjs": true, ".cjs": true, ".ts": true, ".tsx": true,
	".jsx": true, ".css": true, ".html": true, ".xml": true, ".yml": true,
	".yaml": true, ".toml": true, ".ini": true, ".conf": true, ".cfg": true,
	".env": true, ".sh": true, ".bash": true, ".csv": true, ".sql": true, ".svg": true,
}

func isPreviewableFile(name string) bool {
	lower := strings.ToLower(name)
	if lower == "procfile" || lower == ".gitignore" || lower == "dockerfile" || lower == "makefile" || strings.HasPrefix(lower, ".env") {
		return true
	}
	return previewableExts[filepath.Ext(lower)]
}

func getMobileFileRoots(workDir string) []FileRootBookmark {
	appsDir := filepath.Join(workDir, "apps")
	cands := []FileRootBookmark{
		{Label: "Apps Dir", Path: appsDir},
		{Label: "EdgeDeck Data", Path: workDir},
		{Label: "/data/local/tmp", Path: "/data/local/tmp"},
	}
	if info, err := os.Stat("/sdcard"); err == nil && info.IsDir() {
		if entries, err := os.ReadDir("/sdcard"); err == nil && len(entries) >= 0 {
			cands = append(cands, FileRootBookmark{Label: "Internal Storage", Path: "/sdcard"})
		}
	}
	return cands
}

func resolveMobileFsPath(workDir, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return filepath.Join(workDir, "apps")
	}
	return filepath.Clean(trimmed)
}

func isProtectedMobilePath(workDir, target string) bool {
	clean := filepath.Clean(target)
	protected := map[string]bool{
		"/":                       true,
		"/bin":                    true,
		"/data":                   true,
		"/data/local":             true,
		"/data/local/tmp":         true,
		"/dev":                    true,
		"/etc":                    true,
		"/proc":                   true,
		"/sdcard":                 true,
		"/storage":                true,
		"/storage/emulated":       true,
		"/storage/emulated/0":     true,
		"/sys":                    true,
		"/system":                 true,
		"/vendor":                 true,
		filepath.Clean(workDir):   true,
		filepath.Join(workDir, "apps"): true,
	}
	return protected[clean]
}

func registerFileRoutes(mux *http.ServeMux, workDir string, requireAuth func(http.HandlerFunc) http.HandlerFunc) {
	mux.HandleFunc("GET /_paas/files", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		rawPath := r.URL.Query().Get("path")
		target := resolveMobileFsPath(workDir, rawPath)

		info, err := os.Stat(target)
		if err != nil {
			if rawPath == "" {
				_ = os.MkdirAll(target, 0o755)
				info, err = os.Stat(target)
			}
			if err != nil {
				writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("Directory not found: %s", target))
				return
			}
		}
		if !info.IsDir() {
			target = filepath.Dir(target)
		}

		dirEntries, err := os.ReadDir(target)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("Unable to read directory: %v", err))
			return
		}

		entries := make([]ServerFileEntry, 0, len(dirEntries))
		for _, ent := range dirEntries {
			full := filepath.Join(target, ent.Name())
			st, err := os.Stat(full)
			if err != nil {
				continue
			}
			isDir := st.IsDir()
			size := int64(0)
			if !isDir {
				size = st.Size()
			}
			entries = append(entries, ServerFileEntry{
				Name:        ent.Name(),
				Path:        full,
				IsDir:       isDir,
				SizeBytes:   size,
				ModifiedAt:  st.ModTime().UTC().Format(time.RFC3339),
				Permissions: st.Mode().String(),
				Previewable: !isDir && isPreviewableFile(ent.Name()) && size <= 512*1024,
			})
		}

		sort.SliceStable(entries, func(i, j int) bool {
			if entries[i].IsDir != entries[j].IsDir {
				return entries[i].IsDir
			}
			return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
		})

		var parentPtr *string
		parent := filepath.Dir(target)
		if parent != target {
			parentPtr = &parent
		}

		writeJSON(w, http.StatusOK, FileListResponse{
			CurrentPath: target,
			ParentPath:  parentPtr,
			Roots:       getMobileFileRoots(workDir),
			Entries:     entries,
		})
	}))

	mux.HandleFunc("GET /_paas/files/read", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		rawPath := r.URL.Query().Get("path")
		if strings.TrimSpace(rawPath) == "" {
			writeJSONError(w, http.StatusBadRequest, `Query parameter "path" is required.`)
			return
		}
		target := resolveMobileFsPath(workDir, rawPath)
		st, err := os.Stat(target)
		if err != nil {
			writeJSONError(w, http.StatusNotFound, err.Error())
			return
		}
		if st.IsDir() {
			writeJSONError(w, http.StatusBadRequest, "Cannot read a directory as text.")
			return
		}
		if st.Size() > 512*1024 {
			writeJSONError(w, http.StatusBadRequest, "File exceeds 512 KB preview/edit limit; please download it instead.")
			return
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{
			"path":    target,
			"name":    filepath.Base(target),
			"content": string(raw),
		})
	}))

	mux.HandleFunc("PUT /_paas/files/write", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Path    string `json:"path"`
			Content string `json:"content"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&body); err != nil || strings.TrimSpace(body.Path) == "" {
			writeJSONError(w, http.StatusBadRequest, `Fields "path" and "content" are required.`)
			return
		}
		target := resolveMobileFsPath(workDir, body.Path)
		if err := os.WriteFile(target, []byte(body.Content), 0o644); err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))

	mux.HandleFunc("POST /_paas/files/mkdir", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ParentPath string `json:"parentPath"`
			Name       string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "Invalid JSON payload.")
			return
		}
		cleanName := strings.TrimSpace(body.Name)
		if cleanName == "" || strings.ContainsAny(cleanName, `/\`) || cleanName == "." || cleanName == ".." {
			writeJSONError(w, http.StatusBadRequest, "Folder name cannot be empty or contain slashes.")
			return
		}
		base := resolveMobileFsPath(workDir, body.ParentPath)
		target := filepath.Clean(filepath.Join(base, cleanName))
		if !strings.HasPrefix(target, base+string(filepath.Separator)) {
			writeJSONError(w, http.StatusBadRequest, "Invalid folder path.")
			return
		}
		if err := os.MkdirAll(target, 0o755); err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusCreated, map[string]string{"path": target})
	}))

	mux.HandleFunc("POST /_paas/files/rename", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			OldPath string `json:"oldPath"`
			NewName string `json:"newName"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "Invalid JSON payload.")
			return
		}
		oldPath := resolveMobileFsPath(workDir, body.OldPath)
		newName := strings.TrimSpace(body.NewName)
		if newName == "" || strings.ContainsAny(newName, `/\`) || newName == "." || newName == ".." {
			writeJSONError(w, http.StatusBadRequest, "New name cannot be empty or contain slashes.")
			return
		}
		if isProtectedMobilePath(workDir, oldPath) {
			writeJSONError(w, http.StatusForbidden, fmt.Sprintf("Cannot rename protected path: %s", oldPath))
			return
		}
		nextPath := filepath.Join(filepath.Dir(oldPath), newName)
		if err := os.Rename(oldPath, nextPath); err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"path": nextPath})
	}))

	mux.HandleFunc("POST /_paas/files/extract", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Path string `json:"path"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil || strings.TrimSpace(body.Path) == "" {
			writeJSONError(w, http.StatusBadRequest, `Field "path" is required.`)
			return
		}
		zipPath := resolveMobileFsPath(workDir, body.Path)
		destDir := filepath.Dir(zipPath)
		if err := extractZipSafely(zipPath, destDir); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"extractedTo": destDir})
	}))

	mux.HandleFunc("POST /_paas/files/upload", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		destDir := resolveMobileFsPath(workDir, r.URL.Query().Get("path"))
		if err := os.MkdirAll(destDir, 0o755); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}

		mr, err := r.MultipartReader()
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("expected multipart upload: %v", err))
			return
		}

		type pendingFile struct {
			tempPath     string
			originalName string
		}
		tmpDir := filepath.Join(workDir, "tmp")
		_ = os.MkdirAll(tmpDir, 0o755)
		var pending []pendingFile
		var relPaths []string

		cleanupTmp := func() {
			for _, p := range pending {
				_ = os.Remove(p.tempPath)
			}
		}
		defer cleanupTmp()

		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				writeJSONError(w, http.StatusBadRequest, err.Error())
				return
			}
			if part.FormName() == "relativePaths" {
				raw, _ := io.ReadAll(io.LimitReader(part, 2*1024*1024))
				_ = part.Close()
				_ = json.Unmarshal(raw, &relPaths)
				continue
			}
			if part.FormName() != "files" && part.FormName() != "file" {
				_ = part.Close()
				continue
			}

			tmpFile, err := os.CreateTemp(tmpDir, "upload-*")
			if err != nil {
				_ = part.Close()
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return
			}
			_, copyErr := io.Copy(tmpFile, part)
			_ = tmpFile.Close()
			_ = part.Close()
			if copyErr != nil {
				_ = os.Remove(tmpFile.Name())
				writeJSONError(w, http.StatusInternalServerError, copyErr.Error())
				return
			}
			pending = append(pending, pendingFile{
				tempPath:     tmpFile.Name(),
				originalName: part.FileName(),
			})
		}

		saved := make([]string, 0, len(pending))
		for idx, item := range pending {
			rel := item.originalName
			if idx < len(relPaths) && strings.TrimSpace(relPaths[idx]) != "" {
				rel = relPaths[idx]
			}
			rel = strings.TrimLeft(filepath.ToSlash(strings.ReplaceAll(rel, `\`, "/")), "/")
			if rel == "" {
				continue
			}
			target := filepath.Clean(filepath.Join(destDir, filepath.FromSlash(rel)))
			if !strings.HasPrefix(target, destDir+string(filepath.Separator)) {
				writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("unsafe relative path: %s", rel))
				return
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return
			}
			if err := moveOrCopyFile(item.tempPath, target); err != nil {
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return
			}
			saved = append(saved, target)
		}

		writeJSON(w, http.StatusCreated, map[string]any{
			"uploaded": len(saved),
			"paths":    saved,
		})
	}))

	mux.HandleFunc("GET /_paas/files/download", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		rawPath := r.URL.Query().Get("path")
		if strings.TrimSpace(rawPath) == "" {
			writeJSONError(w, http.StatusBadRequest, `Query parameter "path" is required.`)
			return
		}
		target := resolveMobileFsPath(workDir, rawPath)
		st, err := os.Stat(target)
		if err != nil {
			writeJSONError(w, http.StatusNotFound, err.Error())
			return
		}

		if !st.IsDir() {
			f, err := os.Open(target)
			if err != nil {
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return
			}
			defer f.Close()
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(target)))
			http.ServeContent(w, r, st.Name(), st.ModTime(), f)
			return
		}

		zipName := filepath.Base(target)
		if zipName == "" || zipName == "/" || zipName == "." {
			zipName = "archive"
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.zip"`, zipName))

		zw := zip.NewWriter(w)
		count := 0
		_ = filepath.WalkDir(target, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if d.IsDir() {
				return nil
			}
			count++
			if count > 15000 {
				return errors.New("folder exceeds 15,000 file limit")
			}
			rel, err := filepath.Rel(target, p)
			if err != nil {
				return nil
			}
			f, err := os.Open(p)
			if err != nil {
				return nil
			}
			defer f.Close()
			info, err := d.Info()
			if err != nil {
				return nil
			}
			hdr, err := zip.FileInfoHeader(info)
			if err != nil {
				return nil
			}
			hdr.Name = filepath.ToSlash(rel)
			hdr.Method = zip.Deflate
			entryWriter, err := zw.CreateHeader(hdr)
			if err != nil {
				return nil
			}
			_, _ = io.Copy(entryWriter, f)
			return nil
		})
		_ = zw.Close()
	}))

	mux.HandleFunc("DELETE /_paas/files", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		rawPath := r.URL.Query().Get("path")
		if strings.TrimSpace(rawPath) == "" {
			writeJSONError(w, http.StatusBadRequest, `Query parameter "path" is required.`)
			return
		}
		target := resolveMobileFsPath(workDir, rawPath)
		if isProtectedMobilePath(workDir, target) {
			writeJSONError(w, http.StatusForbidden, fmt.Sprintf("Cannot delete protected path: %s", target))
			return
		}
		if err := os.RemoveAll(target); err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
}

func moveOrCopyFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	_ = os.Remove(src)
	return nil
}
