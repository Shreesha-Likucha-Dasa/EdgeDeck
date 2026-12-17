package main

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var (
	appNameRegex = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]?$`)
	branchRegex  = regexp.MustCompile(`^[a-zA-Z0-9._/-]{1,80}$`)
	routeRegex   = regexp.MustCompile(`^/[a-z0-9/_-]*$`)
)

func isPrivateOrLoopbackHost(host string) bool {
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasSuffix(lower, ".local") || lower == "metadata.google.internal" {
		return true
	}
	if ip := net.ParseIP(lower); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			return true
		}
	}
	return false
}

func validateRepoURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return "", errors.New("repository URL must use https:// or http://")
	}
	if isPrivateOrLoopbackHost(u.Hostname()) {
		return "", errors.New("repository host cannot target localhost or private network addresses")
	}
	return u.String(), nil
}

func sanitizeRoutePath(rawRoute, appName, runtime string, websockets bool) (string, error) {
	fallback := "/api/" + appName
	if websockets {
		fallback = "/ws/" + appName
	} else if runtime == "React Static" {
		fallback = "/app/" + appName
	}
	raw := strings.TrimSpace(rawRoute)
	if raw == "" {
		raw = fallback
	}
	raw = strings.ToLower(strings.ReplaceAll(raw, " ", "-"))
	if !strings.HasPrefix(raw, "/") {
		raw = "/" + raw
	}
	if !routeRegex.MatchString(raw) || strings.Contains(raw, "..") {
		return "", errors.New("invalid routePath; use lowercase URL segments like /api/notes")
	}
	if len(raw) > 1 {
		raw = strings.TrimRight(raw, "/")
	}
	return raw, nil
}

func extractZipSafely(zipPath, destDir string) error {
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	resolvedDest := filepath.Clean(destDir)
	r, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("invalid zip archive: %w", err)
	}
	defer r.Close()

	if len(r.File) > 10000 {
		return errors.New("zip archive exceeds 10,000 file safety limit")
	}

	for _, f := range r.File {
		cleanName := strings.TrimLeft(filepath.ToSlash(f.Name), "/")
		if cleanName == "" {
			continue
		}
		targetPath := filepath.Clean(filepath.Join(resolvedDest, filepath.FromSlash(cleanName)))
		if !strings.HasPrefix(targetPath, resolvedDest+string(filepath.Separator)) && targetPath != resolvedDest {
			return fmt.Errorf("unsafe zip entry path detected: %s", f.Name)
		}

		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(targetPath, 0o755); err != nil {
				return err
			}
			continue
		}

		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		outFile, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			return err
		}
		_, copyErr := io.CopyN(outFile, rc, 100*1024*1024)
		_ = outFile.Close()
		_ = rc.Close()
		if copyErr != nil && !errors.Is(copyErr, io.EOF) {
			return copyErr
		}
	}
	return nil
}

func normalizeStaticDistDir(appDir string) error {
	distDir := filepath.Join(appDir, "dist")
	if info, err := os.Stat(filepath.Join(distDir, "index.html")); err == nil && !info.IsDir() {
		return nil
	}
	if info, err := os.Stat(filepath.Join(appDir, "index.html")); err == nil && !info.IsDir() {
		if err := os.MkdirAll(distDir, 0o755); err != nil {
			return err
		}
		entries, err := os.ReadDir(appDir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if entry.Name() == "dist" {
				continue
			}
			_ = os.Rename(filepath.Join(appDir, entry.Name()), filepath.Join(distDir, entry.Name()))
		}
		return nil
	}
	buildDir := filepath.Join(appDir, "build")
	if info, err := os.Stat(filepath.Join(buildDir, "index.html")); err == nil && !info.IsDir() {
		return os.Rename(buildDir, distDir)
	}
	return os.MkdirAll(distDir, 0o755)
}

func cloneOrPullGit(workDir, repoURL, branch, appDir string) error {
	gitExe, extraEnv, err := resolveRuntimeExecutable(workDir, "git", "")
	if err != nil {
		return errors.New("git binary is not installed on this Android device; re-run ./mobile/setup-mobile.sh or upload a .zip bundle")
	}
	if !branchRegex.MatchString(branch) || strings.HasPrefix(branch, "-") {
		return errors.New("invalid Git branch name")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	cmdEnv := append(os.Environ(), extraEnv...)

	if info, err := os.Stat(filepath.Join(appDir, ".git")); err == nil && info.IsDir() {
		for _, args := range [][]string{
			{"-C", appDir, "fetch", "origin", branch},
			{"-C", appDir, "checkout", branch},
			{"-C", appDir, "pull", "--ff-only", "origin", branch},
		} {
			cmd := exec.CommandContext(ctx, gitExe, args...)
			cmd.Env = cmdEnv
			if out, err := cmd.CombinedOutput(); err != nil {
				return fmt.Errorf("git failed: %v (%s)", err, strings.TrimSpace(string(out)))
			}
		}
		return nil
	}

	_ = os.RemoveAll(appDir)
	_ = os.MkdirAll(filepath.Dir(appDir), 0o755)
	cmd := exec.CommandContext(ctx, gitExe, "clone", "--depth", "1", "--branch", branch, "--", repoURL, appDir)
	cmd.Env = cmdEnv
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git clone failed: %v (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (s *Supervisor) installAppDependencies(appID, appDir, runtime string) error {
	if runtime == "React Static" {
		return nil
	}
	if runtime == "Python" {
		reqPath := filepath.Join(appDir, "requirements.txt")
		reqBytes, err := os.ReadFile(reqPath)
		if err != nil {
			return nil
		}
		pyExe, extraEnv, err := resolveRuntimeExecutable(s.workDir, "python3", appDir)
		if err != nil {
			return err
		}

		var missingReqs []string
		for _, rawLine := range strings.Split(string(reqBytes), "\n") {
			line := strings.TrimSpace(rawLine)
			if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "-") {
				continue
			}
			// Extract distribution name before version specifiers/extras
			pkgName := line
			for _, sep := range []string{"[", "==", ">=", "<=", "~=", "!=", ">", "<", ";", " "} {
				if idx := strings.Index(pkgName, sep); idx >= 0 {
					pkgName = pkgName[:idx]
				}
			}
			pkgName = strings.TrimSpace(pkgName)
			if pkgName == "" {
				continue
			}
			// Check if already available in runtime or preinstalled site-packages
			checkCmd := exec.Command(pyExe, "-c",
				fmt.Sprintf("import importlib.metadata as m; m.version(%q)", pkgName))
			checkCmd.Dir = appDir
			checkCmd.Env = append(os.Environ(), extraEnv...)
			if checkCmd.Run() != nil {
				missingReqs = append(missingReqs, line)
			}
		}

		if len(missingReqs) == 0 {
			s.appendAppLog(appID, "[pip] All requirements already satisfied.")
			return nil
		}

		pydeps := filepath.Join(appDir, ".pydeps")
		_ = os.MkdirAll(pydeps, 0o755)

		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()

		pipArgs := append([]string{
			"-m", "pip", "install",
			"--cert", filepath.Join(s.workDir, "cacerts.pem"),
			"--no-cache-dir",
			"--target", pydeps,
		}, missingReqs...)

		cmd := exec.CommandContext(ctx, pyExe, pipArgs...)
		cmd.Dir = appDir
		cmd.Env = append(os.Environ(), extraEnv...)
		out, err := cmd.CombinedOutput()
		if len(out) > 0 {
			for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				if strings.TrimSpace(line) != "" {
					s.appendAppLog(appID, "[pip] "+line)
				}
			}
		}
		if err != nil {
			tail := strings.TrimSpace(string(out))
			if len(tail) > 400 {
				tail = tail[len(tail)-400:]
			}
			if tail != "" {
				return fmt.Errorf("pip install failed (%w): %s", err, tail)
			}
			return fmt.Errorf("pip install failed: %w", err)
		}
		return nil
	}

	if runtime == "Node.js" {
		pkgPath := filepath.Join(appDir, "package.json")
		if _, err := os.Stat(pkgPath); err != nil {
			return nil
		}
		npmExe, extraEnv, err := resolveRuntimeExecutable(s.workDir, "npm", appDir)
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, npmExe, "install", "--omit=dev", "--no-audit", "--no-fund")
		cmd.Dir = appDir
		cmd.Env = append(os.Environ(), extraEnv...)
		out, err := cmd.CombinedOutput()
		if len(out) > 0 {
			for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				if strings.TrimSpace(line) != "" {
					s.appendAppLog(appID, "[npm] "+line)
				}
			}
		}
		if err != nil {
			return fmt.Errorf("npm install failed: %w", err)
		}
	}
	return nil
}

func hasPythonModule(workDir, appDir, module string) bool {
	pyExe, extraEnv, err := resolveRuntimeExecutable(workDir, "python3", appDir)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, pyExe, "-c", "import "+module)
	cmd.Dir = appDir
	cmd.Env = append(os.Environ(), extraEnv...)
	return cmd.Run() == nil
}

func detectStartCommand(workDir, appDir, runtime string, port int) string {
	if runtime == "React Static" {
		return fmt.Sprintf("embedded-static --root %s", filepath.Join(appDir, "dist"))
	}

	if raw, err := os.ReadFile(filepath.Join(appDir, "Procfile")); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "web:") {
				cmd := strings.TrimSpace(strings.TrimPrefix(trimmed, "web:"))
				if cmd != "" {
					return cmd
				}
			}
		}
	}

	if runtime == "Python" {
		for _, cand := range []string{"main.py", "app.py", "server.py"} {
			if _, err := os.Stat(filepath.Join(appDir, cand)); err == nil {
				if hasPythonModule(workDir, appDir, "uvicorn") {
					mod := strings.TrimSuffix(cand, ".py")
					return fmt.Sprintf("uvicorn %s:app --host 127.0.0.1 --port %d", mod, port)
				}
				return fmt.Sprintf("python3 %s", cand)
			}
		}
		return "python3 main.py"
	}

	if raw, err := os.ReadFile(filepath.Join(appDir, "package.json")); err == nil {
		var pkg struct {
			Main    string            `json:"main"`
			Scripts map[string]string `json:"scripts"`
		}
		if json.Unmarshal(raw, &pkg) == nil {
			if pkg.Scripts["start"] != "" {
				return "npm start"
			}
			if pkg.Main != "" {
				return "node " + pkg.Main
			}
		}
	}
	return "node index.js"
}

func (s *Supervisor) DeployApplication(req DeployRequest, zipFilePath string) (PaasApp, error) {
	cleanName := strings.ToLower(strings.TrimSpace(req.Name))
	if !appNameRegex.MatchString(cleanName) {
		return PaasApp{}, errors.New("app name must be 1-50 lowercase alphanumeric characters or hyphens (e.g. notes-api)")
	}

	runtime := "Node.js"
	if req.Runtime == "Python" || req.Runtime == "React Static" {
		runtime = req.Runtime
	}

	ramLimitMb := req.RamLimitMb
	if ramLimitMb <= 0 {
		ramLimitMb = 256
	}
	if ramLimitMb < 128 {
		ramLimitMb = 128
	}
	if ramLimitMb > 1024 {
		ramLimitMb = 1024
	}

	routePath, err := sanitizeRoutePath(req.RoutePath, cleanName, runtime, req.Websockets)
	if err != nil {
		return PaasApp{}, err
	}

	appDir, err := s.resolveSafeAppDir(cleanName)
	if err != nil {
		return PaasApp{}, err
	}

	sourceType := "git"
	if zipFilePath != "" || req.SourceType == "zip" {
		sourceType = "zip"
	}

	var sourceRef string
	if sourceType == "zip" {
		if zipFilePath == "" {
			return PaasApp{}, errors.New("a .zip archive upload is required for zip deployments")
		}
		_ = os.RemoveAll(appDir)
		if err := extractZipSafely(zipFilePath, appDir); err != nil {
			return PaasApp{}, err
		}
		if err := unwrapSingleTopFolder(appDir); err != nil {
			return PaasApp{}, err
		}
		if runtime == "React Static" {
			if err := normalizeStaticDistDir(appDir); err != nil {
				return PaasApp{}, err
			}
		}
		sourceRef = req.BundleName
		if sourceRef == "" {
			sourceRef = filepath.Base(zipFilePath)
		}
	} else {
		if strings.TrimSpace(req.RepoUrl) == "" {
			return PaasApp{}, errors.New("repository URL is required for Git deployments")
		}
		safeRepo, err := validateRepoURL(req.RepoUrl)
		if err != nil {
			return PaasApp{}, err
		}
		branch := strings.TrimSpace(req.Branch)
		if branch == "" {
			branch = "main"
		}
		if err := cloneOrPullGit(s.workDir, safeRepo, branch, appDir); err != nil {
			return PaasApp{}, err
		}
		if runtime == "React Static" {
			if err := normalizeStaticDistDir(appDir); err != nil {
				return PaasApp{}, err
			}
		}
		sourceRef = fmt.Sprintf("%s (%s)", safeRepo, branch)
	}

	inspected := inspectProjectDirectory(s.workDir, appDir, cleanName)
	stripPrefix := inspected.StripPrefix
	if req.StripPrefix != nil {
		stripPrefix = *req.StripPrefix
	}

	if err := s.installAppDependencies("app-"+cleanName, appDir, runtime); err != nil {
		return PaasApp{}, err
	}

	s.stateMu.Lock()
	var existing *PaasApp
	for i := range s.state.Apps {
		if s.state.Apps[i].Name == cleanName {
			copyApp := s.state.Apps[i]
			existing = &copyApp
			break
		}
	}
	var internalPort int
	if existing != nil {
		internalPort = existing.InternalPort
	} else {
		internalPort, err = s.AllocatePortLocked()
		if err != nil {
			s.stateMu.Unlock()
			return PaasApp{}, err
		}
	}
	s.stateMu.Unlock()

	startCmd := strings.TrimSpace(req.StartCommand)
	if startCmd == "" {
		startCmd = inspected.StartCommand
	}
	if startCmd == "" {
		startCmd = detectStartCommand(s.workDir, appDir, runtime, internalPort)
	}
	portStr := fmt.Sprintf("%d", internalPort)
	startCmd = strings.ReplaceAll(startCmd, "${PORT}", portStr)
	startCmd = regexp.MustCompile(`\$PORT\b`).ReplaceAllString(startCmd, portStr)

	if runtime != "React Static" {
		if _, _, err := parseSafeStartCommand(startCmd); err != nil {
			return PaasApp{}, err
		}
	}

	sanitizedEnv := make([]EnvVar, 0, len(req.Env)+3)
	hasKey := make(map[string]bool)
	for _, row := range req.Env {
		k := strings.TrimSpace(row.Key)
		if validEnvKeyRegex.MatchString(k) {
			sanitizedEnv = append(sanitizedEnv, EnvVar{Key: k, Value: row.Value})
			hasKey[k] = true
		}
	}
	if runtime != "React Static" {
		if !stripPrefix && routePath != "/" && !hasKey["BASE_PATH"] {
			sanitizedEnv = append(sanitizedEnv, EnvVar{Key: "BASE_PATH", Value: routePath})
		}
		if !hasKey["HOST"] {
			sanitizedEnv = append(sanitizedEnv, EnvVar{Key: "HOST", Value: "127.0.0.1"})
		}
		if !hasKey["NO_BROWSER"] {
			sanitizedEnv = append(sanitizedEnv, EnvVar{Key: "NO_BROWSER", Value: "1"})
		}
	}
	if len(sanitizedEnv) == 0 {
		sanitizedEnv = []EnvVar{{Key: "PORT", Value: portStr}}
	}

	category := "backend"
	if req.Websockets {
		category = "websocket"
	} else if runtime == "React Static" {
		category = "frontend"
	}

	appID := "app-" + cleanName
	if existing != nil && existing.ID != "" {
		appID = existing.ID
	}

	appRecord := PaasApp{
		ID:             appID,
		Name:           cleanName,
		Description:    "Deployed from " + sourceRef,
		Runtime:        runtime,
		Category:       category,
		Status:         "Running",
		RoutePath:      routePath,
		InternalPort:   internalPort,
		RamUsedMb:      0,
		RamLimitMb:     ramLimitMb,
		CpuPercent:     0,
		UptimeSeconds:  1,
		Websockets:     req.Websockets,
		StripPrefix:    stripPrefix,
		StartCommand:   startCmd,
		SourceType:     sourceType,
		SourceRef:      sourceRef,
		LastDeployedAt: time.Now().UTC().Format(time.RFC3339),
		Env:            sanitizedEnv,
	}

	if err := s.StartApp(appRecord); err != nil {
		return PaasApp{}, err
	}
	if runtime != "React Static" {
		if err := s.waitForPortOrFail(appRecord.ID, internalPort, 6*time.Second); err != nil {
			return PaasApp{}, err
		}
	}
	if err := s.UpsertApp(appRecord); err != nil {
		return PaasApp{}, err
	}

	if live, ok := s.GetApp(appRecord.ID); ok {
		return live, nil
	}
	return appRecord, nil
}
