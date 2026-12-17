package main

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type edgedeckManifest struct {
	Name         string          `json:"name"`
	Runtime      string          `json:"runtime"`
	Start        string          `json:"start"`
	StartCommand string          `json:"startCommand"`
	Route        string          `json:"route"`
	RoutePath    string          `json:"routePath"`
	StripPrefix  *bool           `json:"stripPrefix"`
	RamLimitMb   int             `json:"ramLimitMb"`
	Websockets   bool            `json:"websockets"`
	Env          json.RawMessage `json:"env"`
}

var (
	pyServerPattern   = regexp.MustCompile(`ThreadingHTTPServer|HTTPServer|FastAPI|Flask|uvicorn|serve_forever|app\.run`)
	basePathPattern   = regexp.MustCompile(`(?i)BASE_PATH|ROOT_PATH|X-Forwarded-Prefix`)
	portEnvPattern    = regexp.MustCompile(`process\.env\.PORT|environ(?:\.get)?\s*\(\s*["']PORT["']|env_int\s*\(\s*["']PORT["']|os\.Getenv\s*\(\s*"PORT"`)
	wsPattern         = regexp.MustCompile(`\bWebSocketServer\b|\bsocket\.io\b|\bnew WebSocket\b`)
	subPkgPattern     = regexp.MustCompile(`^[a-zA-Z0-9_-]+/package\.json$`)
	subNodePattern    = regexp.MustCompile(`^[a-zA-Z0-9_-]+/(server|index|app)\.(mjs|js)$`)
	subPyPattern      = regexp.MustCompile(`^[^/]+/[^/]+\.py$`)
	nonSlugPattern    = regexp.MustCompile(`[^a-z0-9-]+`)
)

func unwrapSingleTopFolder(appDir string) error {
	entries, err := os.ReadDir(appDir)
	if err != nil {
		return err
	}
	var meaningful []os.DirEntry
	for _, ent := range entries {
		if ent.Name() == "__MACOSX" || ent.Name() == ".DS_Store" {
			continue
		}
		meaningful = append(meaningful, ent)
	}
	if len(meaningful) != 1 || !meaningful[0].IsDir() {
		return nil
	}
	innerDir := filepath.Join(appDir, meaningful[0].Name())
	innerEntries, err := os.ReadDir(innerDir)
	if err != nil {
		return err
	}
	for _, ent := range innerEntries {
		src := filepath.Join(innerDir, ent.Name())
		dst := filepath.Join(appDir, ent.Name())
		if err := os.Rename(src, dst); err != nil {
			return err
		}
	}
	return os.RemoveAll(innerDir)
}

func listProjectFiles(rootDir string, maxDepth int) []string {
	var out []string
	var walk func(dir, prefix string, depth int)
	walk = func(dir, prefix string, depth int) {
		if depth > maxDepth {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, ent := range entries {
			name := ent.Name()
			if name == "__MACOSX" || name == ".DS_Store" || name == "node_modules" || name == ".git" || name == ".venv" || name == "__pycache__" {
				continue
			}
			rel := name
			if prefix != "" {
				rel = prefix + "/" + name
			}
			if ent.IsDir() {
				walk(filepath.Join(dir, name), rel, depth+1)
			} else {
				out = append(out, rel)
			}
		}
	}
	walk(rootDir, "", 0)
	return out
}

func readSnippet(path string, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, maxBytes)
	n, _ := io.ReadFull(f, buf)
	return string(buf[:n])
}

func sanitizeSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimSuffix(s, ".zip")
	s = nonSlugPattern.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 48 {
		s = s[:48]
	}
	if s == "" {
		return "my-app"
	}
	return s
}

func inspectProjectDirectory(workDir, appDir, hintName string) BundleInspectionResult {
	files := listProjectFiles(appDir, 2)
	fileSet := make(map[string]bool, len(files))
	for _, f := range files {
		fileSet[f] = true
	}

	notes := []string{}
	warnings := []string{}

	var manifest *edgedeckManifest
	if fileSet["edgedeck.json"] {
		var m edgedeckManifest
		if raw, err := os.ReadFile(filepath.Join(appDir, "edgedeck.json")); err == nil && json.Unmarshal(raw, &m) == nil {
			manifest = &m
			notes = append(notes, "Loaded configuration from edgedeck.json.")
		} else {
			warnings = append(warnings, "Found edgedeck.json, but could not parse it as valid JSON.")
		}
	}

	pkgPath := ""
	if fileSet["package.json"] {
		pkgPath = "package.json"
	} else {
		for _, f := range files {
			if subPkgPattern.MatchString(f) {
				pkgPath = f
				break
			}
		}
	}

	hasReq := fileSet["requirements.txt"]
	var topPyFiles, subPyFiles []string
	for _, f := range files {
		if strings.HasSuffix(f, ".py") {
			if !strings.Contains(f, "/") {
				topPyFiles = append(topPyFiles, f)
			} else if subPyPattern.MatchString(f) {
				subPyFiles = append(subPyFiles, f)
			}
		}
	}

	detectedNodeEntry := ""
	for _, cand := range []string{"server.mjs", "server.js", "index.mjs", "index.js", "app.mjs", "app.js"} {
		if fileSet[cand] {
			detectedNodeEntry = cand
			break
		}
	}
	if detectedNodeEntry == "" {
		for _, f := range files {
			if subNodePattern.MatchString(f) {
				detectedNodeEntry = f
				break
			}
		}
	}

	hasStaticIndex := fileSet["dist/index.html"] || fileSet["build/index.html"] || fileSet["index.html"]

	runtime := "Node.js"
	if manifest != nil && (manifest.Runtime == "Python" || manifest.Runtime == "React Static" || manifest.Runtime == "Node.js") {
		runtime = manifest.Runtime
	} else if hasReq || len(topPyFiles) > 0 {
		runtime = "Python"
	} else if pkgPath != "" || detectedNodeEntry != "" {
		runtime = "Node.js"
	} else if hasStaticIndex {
		runtime = "React Static"
	} else if len(subPyFiles) > 0 {
		runtime = "Python"
	}

	startCmd := ""
	if manifest != nil {
		startCmd = strings.TrimSpace(manifest.StartCommand)
		if startCmd == "" {
			startCmd = strings.TrimSpace(manifest.Start)
		}
	}

	primaryCodeFile := ""
	if startCmd == "" && fileSet["Procfile"] {
		proc := readSnippet(filepath.Join(appDir, "Procfile"), 4096)
		for _, line := range strings.Split(proc, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "web:") {
				startCmd = strings.TrimSpace(strings.TrimPrefix(trimmed, "web:"))
				if startCmd != "" {
					notes = append(notes, "Auto-detected start command from Procfile.")
				}
				break
			}
		}
	}

	if startCmd == "" && runtime == "Python" {
		pyTarget := ""
		for _, pref := range []string{"main.py", "app.py", "server.py"} {
			if fileSet[pref] {
				pyTarget = pref
				break
			}
		}
		if pyTarget == "" {
			for _, cand := range topPyFiles {
				src := readSnippet(filepath.Join(appDir, cand), 48*1024)
				if pyServerPattern.MatchString(src) {
					pyTarget = cand
					break
				}
			}
			if pyTarget == "" && len(topPyFiles) == 1 {
				pyTarget = topPyFiles[0]
			}
		}
		if pyTarget != "" {
			primaryCodeFile = pyTarget
			src := readSnippet(filepath.Join(appDir, pyTarget), 48*1024)
			if strings.Contains(src, "FastAPI(") && !strings.Contains(src, "uvicorn.run(") && hasPythonModule(workDir, appDir, "uvicorn") {
				mod := strings.ReplaceAll(strings.TrimSuffix(pyTarget, ".py"), "/", ".")
				startCmd = fmt.Sprintf("uvicorn %s:app --host 127.0.0.1 --port $PORT", mod)
			} else {
				extra := ""
				if strings.Contains(src, "--no-browser") {
					extra = " --no-browser"
				}
				startCmd = fmt.Sprintf("python3 %s%s", pyTarget, extra)
			}
			notes = append(notes, "Auto-detected Python entry: "+pyTarget)
		}
	} else if startCmd == "" && runtime == "Node.js" {
		if pkgPath != "" {
			var pkg struct {
				Main    string            `json:"main"`
				Scripts map[string]string `json:"scripts"`
			}
			if raw, err := os.ReadFile(filepath.Join(appDir, pkgPath)); err == nil && json.Unmarshal(raw, &pkg) == nil {
				if pkgPath == "package.json" {
					if pkg.Scripts["start"] != "" {
						startCmd = "npm start"
						notes = append(notes, `Auto-detected "npm start" from package.json.`)
					} else if pkg.Main != "" {
						startCmd = "node " + pkg.Main
						primaryCodeFile = pkg.Main
					}
				} else if pkg.Main != "" {
					joined := filepath.ToSlash(filepath.Join(filepath.Dir(pkgPath), pkg.Main))
					startCmd = "node " + joined
					primaryCodeFile = joined
					notes = append(notes, "Auto-detected Node entry inside subfolder: "+joined)
				}
			}
		}
		if startCmd == "" && detectedNodeEntry != "" {
			startCmd = "node " + detectedNodeEntry
			primaryCodeFile = detectedNodeEntry
			notes = append(notes, "Auto-detected Node entry: "+detectedNodeEntry)
		}
	} else if runtime == "React Static" {
		startCmd = "embedded-static --root dist"
		notes = append(notes, "Detected static web bundle.")
	}

	if primaryCodeFile == "" && runtime != "React Static" {
		if detectedNodeEntry != "" {
			primaryCodeFile = detectedNodeEntry
		} else if len(topPyFiles) > 0 {
			primaryCodeFile = topPyFiles[0]
		}
	}

	usesBasePath := false
	usesPortEnv := false
	usesWebsockets := manifest != nil && manifest.Websockets

	checked := 0
	checkFile := func(rel string) {
		snippet := readSnippet(filepath.Join(appDir, rel), 48*1024)
		if snippet == "" {
			return
		}
		if basePathPattern.MatchString(snippet) {
			usesBasePath = true
		}
		if portEnvPattern.MatchString(snippet) {
			usesPortEnv = true
		}
		if wsPattern.MatchString(snippet) {
			usesWebsockets = true
		}
	}
	if primaryCodeFile != "" {
		checkFile(primaryCodeFile)
	}
	for _, rel := range files {
		if checked >= 20 {
			break
		}
		ext := strings.ToLower(filepath.Ext(rel))
		if ext == ".py" || ext == ".js" || ext == ".mjs" || ext == ".ts" || ext == ".html" {
			checkFile(rel)
			checked++
		}
	}

	nameHint := hintName
	if manifest != nil && manifest.Name != "" {
		nameHint = manifest.Name
	}
	cleanName := sanitizeSlug(nameHint)

	stripPrefix := !usesBasePath
	if runtime == "React Static" {
		stripPrefix = true
	}
	if manifest != nil && manifest.StripPrefix != nil {
		stripPrefix = *manifest.StripPrefix
	}

	routePath := "/" + cleanName
	if usesWebsockets {
		routePath = "/ws/" + cleanName
	} else if runtime == "React Static" {
		routePath = "/app/" + cleanName
	}
	if manifest != nil {
		if r := strings.TrimSpace(manifest.RoutePath); r != "" {
			routePath = r
		} else if r := strings.TrimSpace(manifest.Route); r != "" {
			routePath = r
		}
	}

	if runtime != "React Static" {
		if usesBasePath && !stripPrefix {
			notes = append(notes, fmt.Sprintf("Detected BASE_PATH support — EdgeDeck will auto-inject BASE_PATH=%s.", routePath))
		} else if stripPrefix {
			notes = append(notes, `No BASE_PATH handler found — enabled Strip Path Prefix so your app serves at "/" seamlessly.`)
		}
		if !usesPortEnv {
			warnings = append(warnings, `No PORT environment variable read detected — make sure your server listens on process.env.PORT / os.environ.get("PORT").`)
		}
	}

	env := []EnvVar{}
	if manifest != nil && len(manifest.Env) > 0 {
		var arr []EnvVar
		if json.Unmarshal(manifest.Env, &arr) == nil {
			env = append(env, arr...)
		} else {
			var m map[string]string
			if json.Unmarshal(manifest.Env, &m) == nil {
				for k, v := range m {
					env = append(env, EnvVar{Key: k, Value: v})
				}
			}
		}
	}
	if runtime != "React Static" && !stripPrefix && routePath != "/" {
		hasBP := false
		for _, e := range env {
			if e.Key == "BASE_PATH" {
				hasBP = true
				break
			}
		}
		if !hasBP {
			env = append(env, EnvVar{Key: "BASE_PATH", Value: routePath})
		}
	}

	ramLimitMb := 256
	if runtime == "React Static" {
		ramLimitMb = 128
	}
	if manifest != nil && manifest.RamLimitMb > 0 {
		ramLimitMb = min(1024, max(128, manifest.RamLimitMb))
	}

	return BundleInspectionResult{
		Name:         cleanName,
		Runtime:      runtime,
		RoutePath:    routePath,
		StartCommand: startCmd,
		StripPrefix:  stripPrefix,
		RamLimitMb:   ramLimitMb,
		Websockets:   usesWebsockets,
		UsesBasePath: usesBasePath,
		UsesPortEnv:  usesPortEnv,
		Env:          env,
		Warnings:     warnings,
		Notes:        notes,
	}
}

func inspectZipFile(workDir, zipPath, originalName string) (BundleInspectionResult, error) {
	tmpBase := filepath.Join(workDir, "tmp")
	_ = os.MkdirAll(tmpBase, 0o755)
	tmpDir, err := os.MkdirTemp(tmpBase, "inspect-*")
	if err != nil {
		return BundleInspectionResult{}, err
	}
	defer os.RemoveAll(tmpDir)

	r, err := zip.OpenReader(zipPath)
	if err != nil {
		return BundleInspectionResult{}, fmt.Errorf("invalid zip archive: %w", err)
	}
	defer r.Close()
	if len(r.File) > 10000 {
		return BundleInspectionResult{}, errors.New("zip archive exceeds 10,000 file safety limit")
	}

	resolvedDest := filepath.Clean(tmpDir)
	for _, f := range r.File {
		if f.FileInfo().IsDir() {
			continue
		}
		cleanName := strings.TrimLeft(filepath.ToSlash(f.Name), "/")
		if cleanName == "" || strings.HasPrefix(cleanName, "__MACOSX/") {
			continue
		}
		ext := strings.ToLower(filepath.Ext(cleanName))
		base := filepath.Base(cleanName)
		if base != "Procfile" && ext != ".json" && ext != ".py" && ext != ".js" && ext != ".mjs" && ext != ".ts" && ext != ".html" && ext != ".txt" {
			continue
		}
		targetPath := filepath.Clean(filepath.Join(resolvedDest, filepath.FromSlash(cleanName)))
		if !strings.HasPrefix(targetPath, resolvedDest+string(filepath.Separator)) {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			continue
		}
		outFile, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			continue
		}
		_, _ = io.CopyN(outFile, rc, 64*1024)
		_ = outFile.Close()
		_ = rc.Close()
	}

	_ = unwrapSingleTopFolder(tmpDir)
	return inspectProjectDirectory(workDir, tmpDir, originalName), nil
}

func (s *Supervisor) waitForPortOrFail(appID string, port int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 200*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil
		}

		s.procMu.Lock()
		mp, ok := s.procs[appID]
		status := ""
		if ok {
			status = mp.status
		}
		s.procMu.Unlock()

		if status == "Crashed" || status == "Stopped" {
			lb := s.getOrCreateLogBuffer(appID)
			lb.mu.Lock()
			lines := make([]string, len(lb.lines))
			copy(lines, lb.lines)
			lb.mu.Unlock()
			if len(lines) > 8 {
				lines = lines[len(lines)-8:]
			}
			return fmt.Errorf("app exited immediately on startup:\n%s", strings.Join(lines, "\n"))
		}
		time.Sleep(200 * time.Millisecond)
	}
	return nil
}
