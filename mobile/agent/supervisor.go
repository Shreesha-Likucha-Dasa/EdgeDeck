package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	portRangeStart = 4001
	portRangeEnd   = 4999
	maxLogLines    = 300
)

var allowedExecutables = map[string]bool{
	"node":     true,
	"npm":      true,
	"npx":      true,
	"tsx":      true,
	"python":   true,
	"python3":  true,
	"uvicorn":  true,
	"gunicorn": true,
}

var forbiddenShellChars = regexp.MustCompile("[;&|`$<>()\\\\\n\r]")
var validEnvKeyRegex = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type managedProcess struct {
	appID      string
	cmd        *exec.Cmd
	pid        int
	startedAt  time.Time
	status     string // Running, Stopped, Crashed
	ramUsedMb  int
	manualStop bool
}

type logBuffer struct {
	mu          sync.Mutex
	lines       []string
	subscribers map[chan string]struct{}
}

func newLogBuffer() *logBuffer {
	return &logBuffer{
		lines:       make([]string, 0, 64),
		subscribers: make(map[chan string]struct{}),
	}
}

func (lb *logBuffer) add(line string) {
	lb.mu.Lock()
	if len(lb.lines) >= maxLogLines {
		lb.lines = append(lb.lines[1:], line)
	} else {
		lb.lines = append(lb.lines, line)
	}
	subs := make([]chan string, 0, len(lb.subscribers))
	for ch := range lb.subscribers {
		subs = append(subs, ch)
	}
	lb.mu.Unlock()

	for _, ch := range subs {
		select {
		case ch <- line:
		default:
		}
	}
}

func (lb *logBuffer) subscribe() ([]string, chan string, func()) {
	ch := make(chan string, 64)
	lb.mu.Lock()
	snapshot := make([]string, len(lb.lines))
	copy(snapshot, lb.lines)
	lb.subscribers[ch] = struct{}{}
	lb.mu.Unlock()

	cancel := func() {
		lb.mu.Lock()
		delete(lb.subscribers, ch)
		close(ch)
		lb.mu.Unlock()
	}
	return snapshot, ch, cancel
}

type Supervisor struct {
	workDir   string
	appsDir   string
	stateFile string

	stateMu sync.Mutex
	state   PersistedState

	procMu sync.Mutex
	procs  map[string]*managedProcess
	logs   map[string]*logBuffer
}

func NewSupervisor(workDir string) (*Supervisor, error) {
	appsDir := filepath.Join(workDir, "apps")
	if err := os.MkdirAll(appsDir, 0o755); err != nil {
		return nil, err
	}
	s := &Supervisor{
		workDir:   workDir,
		appsDir:   appsDir,
		stateFile: filepath.Join(workDir, "state.json"),
		state:     PersistedState{Version: 1, Apps: []PaasApp{}},
		procs:     make(map[string]*managedProcess),
		logs:      make(map[string]*logBuffer),
	}
	if err := s.loadState(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Supervisor) loadState() error {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()

	raw, err := os.ReadFile(s.stateFile)
	if errors.Is(err, os.ErrNotExist) {
		return s.saveStateLocked()
	}
	if err != nil {
		return err
	}
	var parsed PersistedState
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return err
	}
	if parsed.Apps == nil {
		parsed.Apps = []PaasApp{}
	}
	if parsed.Version == 0 {
		parsed.Version = 1
	}
	s.state = parsed
	return nil
}

func (s *Supervisor) saveStateLocked() error {
	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.stateFile + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, s.stateFile)
}

func (s *Supervisor) resolveSafeAppDir(appName string) (string, error) {
	base := filepath.Clean(s.appsDir)
	target := filepath.Clean(filepath.Join(base, appName))
	if !strings.HasPrefix(target, base+string(filepath.Separator)) {
		return "", fmt.Errorf("invalid application path outside %s", base)
	}
	return target, nil
}

func (s *Supervisor) ListApps() []PaasApp {
	s.stateMu.Lock()
	appsCopy := make([]PaasApp, len(s.state.Apps))
	copy(appsCopy, s.state.Apps)
	s.stateMu.Unlock()

	s.procMu.Lock()
	defer s.procMu.Unlock()

	for i := range appsCopy {
		if appsCopy[i].Runtime == "React Static" {
			continue
		}
		mp, ok := s.procs[appsCopy[i].ID]
		if !ok {
			if appsCopy[i].Status != "Building" {
				appsCopy[i].Status = "Stopped"
			}
			appsCopy[i].RamUsedMb = 0
			appsCopy[i].CpuPercent = 0
			appsCopy[i].UptimeSeconds = 0
			continue
		}
		appsCopy[i].Status = mp.status
		if mp.status == "Running" && mp.pid > 0 {
			appsCopy[i].RamUsedMb = readPidRssMb(mp.pid)
			appsCopy[i].UptimeSeconds = max(1, int64(time.Since(mp.startedAt).Seconds()))
		} else {
			appsCopy[i].RamUsedMb = 0
			appsCopy[i].UptimeSeconds = 0
		}
	}
	return appsCopy
}

func (s *Supervisor) GetApp(id string) (PaasApp, bool) {
	for _, a := range s.ListApps() {
		if a.ID == id {
			return a, true
		}
	}
	return PaasApp{}, false
}

func (s *Supervisor) UpsertApp(app PaasApp) error {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()

	replaced := false
	for i := range s.state.Apps {
		if s.state.Apps[i].ID == app.ID {
			s.state.Apps[i] = app
			replaced = true
			break
		}
	}
	if !replaced {
		s.state.Apps = append([]PaasApp{app}, s.state.Apps...)
	}
	return s.saveStateLocked()
}

func (s *Supervisor) AllocatePortLocked() (int, error) {
	used := make(map[int]bool)
	for _, a := range s.state.Apps {
		used[a.InternalPort] = true
	}
	for port := portRangeStart; port <= portRangeEnd; port++ {
		if used[port] {
			continue
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			continue
		}
		_ = ln.Close()
		return port, nil
	}
	return 0, fmt.Errorf("no free internal port in %d-%d", portRangeStart, portRangeEnd)
}

func parseSafeStartCommand(command string) (string, []string, error) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return "", nil, errors.New("start command cannot be empty for Node.js or Python runtimes")
	}
	if forbiddenShellChars.MatchString(trimmed) {
		return "", nil, errors.New("start command contains forbidden shell metacharacters")
	}

	tokens := splitCommandArgs(trimmed)
	if len(tokens) == 0 {
		return "", nil, errors.New("unable to parse start command")
	}
	baseExe := filepath.Base(tokens[0])
	if !allowedExecutables[baseExe] {
		return "", nil, fmt.Errorf("executable %q is not in the allowed runtime list", baseExe)
	}
	return tokens[0], tokens[1:], nil
}

func splitCommandArgs(s string) []string {
	var args []string
	var cur strings.Builder
	var quote rune
	for _, r := range s {
		switch {
		case quote != 0:
			if r == quote {
				quote = 0
			} else {
				cur.WriteRune(r)
			}
		case r == '\'' || r == '"':
			quote = r
		case r == ' ' || r == '\t':
			if cur.Len() > 0 {
				args = append(args, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(r)
		}
	}
	if cur.Len() > 0 {
		args = append(args, cur.String())
	}
	return args
}

func resolveRuntimeUsr(workDir string) string {
	candidates := []string{
		filepath.Join(workDir, "runtime", "usr"),
		"/data/local/tmp/runtime/usr",
	}
	for _, dir := range candidates {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return dir
		}
	}
	return ""
}

func buildRuntimeEnv(workDir, appDir, runtimeUsr string) []string {
	caFile := filepath.Join(workDir, "cacerts.pem")
	extraEnv := []string{
		"HOME=" + workDir,
		"SSL_CERT_FILE=" + caFile,
		"PIP_CERT=" + caFile,
		"REQUESTS_CA_BUNDLE=" + caFile,
		"NODE_EXTRA_CA_CERTS=" + caFile,
		"PIP_CACHE_DIR=" + filepath.Join(workDir, ".pip-cache"),
		"npm_config_cache=" + filepath.Join(workDir, ".npm-cache"),
		"npm_config_script_shell=/system/bin/sh",
	}

	var ldDirs []string
	if runtimeUsr != "" {
		runtimeBin := filepath.Join(runtimeUsr, "bin")
		runtimeLib := filepath.Join(runtimeUsr, "lib")
		if _, err := os.Stat(runtimeLib); err == nil {
			ldDirs = append(ldDirs, runtimeLib)
		}
		extraEnv = append(extraEnv,
			"PYTHONHOME="+runtimeUsr,
			"GIT_EXEC_PATH="+filepath.Join(runtimeUsr, "libexec", "git-core"),
			"GIT_TEMPLATE_DIR="+filepath.Join(runtimeUsr, "share", "git-core", "templates"),
			"GIT_SSL_CAINFO="+caFile,
		)
		pathPrefix := runtimeBin
		if appDir != "" {
			nodeBin := filepath.Join(appDir, "node_modules", ".bin")
			pathPrefix = nodeBin + ":" + pathPrefix
		}
		extraEnv = append(extraEnv, "PATH="+pathPrefix+":"+os.Getenv("PATH"))
	} else if appDir != "" {
		extraEnv = append(extraEnv, "PATH="+filepath.Join(appDir, "node_modules", ".bin")+":"+os.Getenv("PATH"))
	}

	fallbackLib := "/data/local/tmp/runtime/usr/lib"
	if runtimeUsr != "/data/local/tmp/runtime/usr" {
		if info, err := os.Stat(fallbackLib); err == nil && info.IsDir() {
			ldDirs = append(ldDirs, fallbackLib)
		}
	}
	if len(ldDirs) > 0 {
		extraEnv = append(extraEnv, "LD_LIBRARY_PATH="+strings.Join(ldDirs, ":"))
	}

	var pyPaths []string
	if appDir != "" {
		pydeps := filepath.Join(appDir, ".pydeps")
		if _, err := os.Stat(pydeps); err == nil {
			pyPaths = append(pyPaths, pydeps)
		}
	}
	if matches, err := filepath.Glob("/data/local/tmp/runtime/usr/lib/python*/site-packages"); err == nil {
		for _, m := range matches {
			if info, err := os.Stat(m); err == nil && info.IsDir() {
				pyPaths = append(pyPaths, m)
			}
		}
	}
	if len(pyPaths) > 0 {
		extraEnv = append(extraEnv, "PYTHONPATH="+strings.Join(pyPaths, ":"))
	}
	return extraEnv
}

func resolveRuntimeExecutable(workDir, exe, appDir string) (string, []string, error) {
	base := filepath.Base(exe)
	runtimeUsr := resolveRuntimeUsr(workDir)
	runtimeBin := ""
	if runtimeUsr != "" {
		runtimeBin = filepath.Join(runtimeUsr, "bin")
	}
	extraEnv := buildRuntimeEnv(workDir, appDir, runtimeUsr)

	if base == "python" || base == "python3" {
		if appDir != "" {
			venvPy := filepath.Join(appDir, ".venv", "bin", base)
			if _, err := os.Stat(venvPy); err == nil {
				return venvPy, extraEnv, nil
			}
		}
		if runtimeBin != "" {
			for _, cand := range []string{
				filepath.Join(runtimeBin, "python3"),
				filepath.Join(runtimeBin, "python"),
			} {
				if _, err := os.Stat(cand); err == nil {
					return cand, extraEnv, nil
				}
			}
		}
		if found, err := exec.LookPath(base); err == nil {
			return found, extraEnv, nil
		}
		if found, err := exec.LookPath("python3"); err == nil {
			return found, extraEnv, nil
		}
		return "", nil, errors.New("python3 runtime not found; re-run ./mobile/setup-mobile.sh to provision runtimes")
	}

	if base == "uvicorn" || base == "gunicorn" {
		if appDir != "" {
			venvBin := filepath.Join(appDir, ".venv", "bin", base)
			if _, err := os.Stat(venvBin); err == nil {
				return venvBin, extraEnv, nil
			}
		}
		if runtimeBin != "" {
			cand := filepath.Join(runtimeBin, base)
			if _, err := os.Stat(cand); err == nil {
				return cand, extraEnv, nil
			}
		}
		if found, err := exec.LookPath(base); err == nil {
			return found, extraEnv, nil
		}
		return "", nil, fmt.Errorf("%s not found; install it in requirements.txt or use 'python3 <script.py>' as Start Command", base)
	}

	if runtimeBin != "" {
		cand := filepath.Join(runtimeBin, base)
		if _, err := os.Stat(cand); err == nil {
			return cand, extraEnv, nil
		}
	}
	if appDir != "" {
		localBin := filepath.Join(appDir, "node_modules", ".bin", base)
		if _, err := os.Stat(localBin); err == nil {
			return localBin, extraEnv, nil
		}
	}
	if found, err := exec.LookPath(base); err == nil {
		return found, extraEnv, nil
	}
	return "", nil, fmt.Errorf("executable %q not found; re-run ./mobile/setup-mobile.sh to install Node.js runtime", base)
}

func (s *Supervisor) getOrCreateLogBuffer(appID string) *logBuffer {
	s.procMu.Lock()
	defer s.procMu.Unlock()
	lb, ok := s.logs[appID]
	if !ok {
		lb = newLogBuffer()
		s.logs[appID] = lb
	}
	return lb
}

func (s *Supervisor) SubscribeLogs(appID string) ([]string, chan string, func()) {
	lb := s.getOrCreateLogBuffer(appID)
	return lb.subscribe()
}

func (s *Supervisor) appendAppLog(appID, line string) {
	lb := s.getOrCreateLogBuffer(appID)
	lb.add(line)
}

func (s *Supervisor) StartApp(app PaasApp) error {
	if app.Runtime == "React Static" {
		return nil
	}

	appDir, err := s.resolveSafeAppDir(app.Name)
	if err != nil {
		return err
	}
	exe, args, err := parseSafeStartCommand(app.StartCommand)
	if err != nil {
		return err
	}
	resolvedExe, runtimeEnv, err := resolveRuntimeExecutable(s.workDir, exe, appDir)
	if err != nil {
		return err
	}

	// If command was "uvicorn ..." without binary, allow running via "python3 -m uvicorn ..." if uvicorn is in .pydeps
	if filepath.Base(exe) == "uvicorn" && resolvedExe == "" {
		return err
	}

	_ = s.StopApp(app.ID)
	cleanupOrphanedAppProcesses(appDir)

	envMap := make(map[string]string)
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[k] = v
		}
	}
	for _, kv := range runtimeEnv {
		if k, v, ok := strings.Cut(kv, "="); ok {
			if k == "PYTHONPATH" && envMap[k] != "" {
				envMap[k] = v + ":" + envMap[k]
			} else if k == "LD_LIBRARY_PATH" && envMap[k] != "" {
				envMap[k] = v + ":" + envMap[k]
			} else {
				envMap[k] = v
			}
		}
	}
	envMap["HOME"] = s.workDir
	envMap["SSL_CERT_FILE"] = filepath.Join(s.workDir, "cacerts.pem")
	envMap["HOST"] = "127.0.0.1"
	envMap["NO_BROWSER"] = "1"
	if !app.StripPrefix && app.RoutePath != "" && app.RoutePath != "/" {
		envMap["BASE_PATH"] = app.RoutePath
	}
	for _, row := range app.Env {
		if validEnvKeyRegex.MatchString(row.Key) {
			envMap[row.Key] = row.Value
		}
	}
	envMap["PORT"] = strconv.Itoa(app.InternalPort)
	envMap["PYTHONUNBUFFERED"] = "1"

	envSlice := make([]string, 0, len(envMap))
	for k, v := range envMap {
		envSlice = append(envSlice, k+"="+v)
	}

	cmd := exec.Command(resolvedExe, args...)
	cmd.Dir = appDir
	cmd.Env = envSlice
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return err
	}

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start %s: %w", app.Name, err)
	}

	mp := &managedProcess{
		appID:     app.ID,
		cmd:       cmd,
		pid:       cmd.Process.Pid,
		startedAt: time.Now(),
		status:    "Running",
	}

	s.procMu.Lock()
	s.procs[app.ID] = mp
	s.procMu.Unlock()

	s.appendAppLog(app.ID, fmt.Sprintf("[edgedeck-mobile] Started %s (pid=%d, port=%d, cmd=%s %s)",
		app.Name, mp.pid, app.InternalPort, filepath.Base(resolvedExe), strings.Join(args, " ")))

	go s.pipeOutput(app.ID, stdoutPipe, false)
	go s.pipeOutput(app.ID, stderrPipe, true)
	go s.waitForExit(app.ID, mp)

	return nil
}

func (s *Supervisor) pipeOutput(appID string, r io.Reader, isErr bool) {
	scanner := bufio.NewScanner(r)
	buf := make([]byte, 0, 64*1024)
	scanner.Buffer(buf, 512*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if isErr {
			s.appendAppLog(appID, "[stderr] "+line)
		} else {
			s.appendAppLog(appID, line)
		}
	}
}

func (s *Supervisor) waitForExit(appID string, mp *managedProcess) {
	err := mp.cmd.Wait()

	s.procMu.Lock()
	current, ok := s.procs[appID]
	if ok && current == mp {
		if mp.manualStop {
			mp.status = "Stopped"
		} else if err != nil {
			mp.status = "Crashed"
		} else {
			mp.status = "Stopped"
		}
		mp.pid = 0
	}
	s.procMu.Unlock()

	if mp.manualStop {
		s.appendAppLog(appID, "[edgedeck-mobile] Process stopped.")
	} else if err != nil {
		s.appendAppLog(appID, fmt.Sprintf("[stderr] [edgedeck-mobile] Process exited with error: %v", err))
	} else {
		s.appendAppLog(appID, "[edgedeck-mobile] Process exited cleanly.")
	}
}

func (s *Supervisor) StopApp(appID string) error {
	s.procMu.Lock()
	mp, ok := s.procs[appID]
	if !ok || mp.pid == 0 {
		if ok {
			mp.status = "Stopped"
		}
		s.procMu.Unlock()
		return nil
	}
	mp.manualStop = true
	pid := mp.pid
	s.procMu.Unlock()

	_ = syscall.Kill(-pid, syscall.SIGTERM)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.procMu.Lock()
		stillRunning := mp.pid != 0
		s.procMu.Unlock()
		if !stillRunning {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	return nil
}

func (s *Supervisor) StopAll() {
	s.procMu.Lock()
	ids := make([]string, 0, len(s.procs))
	for id := range s.procs {
		ids = append(ids, id)
	}
	s.procMu.Unlock()
	for _, id := range ids {
		_ = s.StopApp(id)
	}
}

func (s *Supervisor) DeleteApp(appID string) error {
	_ = s.StopApp(appID)

	var appName string
	s.stateMu.Lock()
	found := false
	next := make([]PaasApp, 0, len(s.state.Apps))
	for _, a := range s.state.Apps {
		if a.ID == appID {
			found = true
			appName = a.Name
			continue
		}
		next = append(next, a)
	}
	if !found {
		s.stateMu.Unlock()
		return fmt.Errorf("application %q not found", appID)
	}
	s.state.Apps = next
	if err := s.saveStateLocked(); err != nil {
		s.stateMu.Unlock()
		return err
	}
	s.stateMu.Unlock()

	s.procMu.Lock()
	delete(s.procs, appID)
	delete(s.logs, appID)
	s.procMu.Unlock()

	if appName != "" {
		if dir, err := s.resolveSafeAppDir(appName); err == nil {
			_ = os.RemoveAll(dir)
		}
	}
	return nil
}

func (s *Supervisor) RestoreRunningApps() {
	apps := s.ListApps()
	for _, app := range apps {
		if app.Runtime == "React Static" {
			continue
		}
		// Only auto-restore apps marked Running in persisted state
		s.stateMu.Lock()
		persistedStatus := ""
		for _, p := range s.state.Apps {
			if p.ID == app.ID {
				persistedStatus = p.Status
				break
			}
		}
		s.stateMu.Unlock()
		if persistedStatus == "Running" {
			_ = s.StartApp(app)
		}
	}
}

func (s *Supervisor) StartMemoryWatchdog(done <-chan struct{}) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			apps := s.ListApps()
			for _, app := range apps {
				if app.Runtime == "React Static" || app.Status != "Running" || app.RamLimitMb <= 0 {
					continue
				}
				if app.RamUsedMb > app.RamLimitMb {
					s.appendAppLog(app.ID, fmt.Sprintf("[stderr] [edgedeck-mobile] RAM %d MB exceeded limit %d MB; restarting app.",
						app.RamUsedMb, app.RamLimitMb))
					_ = s.StartApp(app)
				}
			}
		}
	}
}

func cleanupOrphanedAppProcesses(appDir string) {
	cleanDir := filepath.Clean(appDir)
	procEntries, err := os.ReadDir("/proc")
	if err != nil {
		return
	}
	selfPid := os.Getpid()
	var killed []int
	for _, ent := range procEntries {
		if !ent.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(ent.Name())
		if err != nil || pid <= 1 || pid == selfPid {
			continue
		}
		cwd, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
		if err != nil {
			continue
		}
		cleanCwd := filepath.Clean(cwd)
		if cleanCwd == cleanDir || strings.HasPrefix(cleanCwd, cleanDir+string(filepath.Separator)) {
			_ = syscall.Kill(pid, syscall.SIGTERM)
			killed = append(killed, pid)
		}
	}
	if len(killed) == 0 {
		return
	}
	deadline := time.Now().Add(1500 * time.Millisecond)
	for time.Now().Before(deadline) {
		anyAlive := false
		for _, pid := range killed {
			if err := syscall.Kill(pid, 0); err == nil {
				anyAlive = true
				break
			}
		}
		if !anyAlive {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	for _, pid := range killed {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
	time.Sleep(150 * time.Millisecond)
}

func readPidRssMb(pid int) int {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				kb, err := strconv.Atoi(fields[1])
				if err == nil {
					return max(1, kb/1024)
				}
			}
		}
	}
	return 0
}
