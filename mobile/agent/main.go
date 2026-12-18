package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"tailscale.com/tsnet"
)

//go:embed all:web
var embeddedWeb embed.FS

//go:embed cacerts.pem
var embeddedCACerts []byte

var wsUpgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true },
}

func main() {
	signal.Ignore(syscall.SIGHUP)

	localAddr := flag.String("local", "", "Bind local HTTP server instead of tsnet (e.g. --local=:8080 binds 127.0.0.1:8080)")
	workDirFlag := flag.String("dir", "/data/local/tmp/edgedeck-mobile", "Working directory for state, apps, API key, and tsnet state")
	funnelFlag := flag.Bool("funnel", false, "Expose tsnet HTTPS :443 publicly on the internet via Tailscale Funnel")
	setKeyFlag := flag.String("set-key", "", "Set PAAS_API_KEY in <dir>/api_key and exit")
	printKeyFlag := flag.Bool("print-key", false, "Print (or generate) PAAS_API_KEY in <dir>/api_key and exit")
	flag.Parse()

	workDir := *workDirFlag
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		log.Fatalf("failed to create work dir %s: %v", workDir, err)
	}

	if len(embeddedCACerts) > 0 {
		cacertPath := filepath.Join(workDir, "cacerts.pem")
		if err := os.WriteFile(cacertPath, embeddedCACerts, 0o644); err == nil && os.Getenv("SSL_CERT_FILE") == "" {
			_ = os.Setenv("SSL_CERT_FILE", cacertPath)
		}
	}
	if os.Getenv("SSL_CERT_DIR") == "" {
		_ = os.Setenv("SSL_CERT_DIR", "/system/etc/security/cacerts")
	}

	configureAndroidDNSResolver()

	if *setKeyFlag != "" {
		key := strings.TrimSpace(*setKeyFlag)
		if err := saveAPIKey(workDir, key); err != nil {
			log.Fatalf("failed to save API key: %v", err)
		}
		fmt.Println(key)
		return
	}

	apiKey, err := loadOrGenerateAPIKey(workDir)
	if err != nil {
		log.Fatalf("failed to initialize API key: %v", err)
	}
	if *printKeyFlag {
		fmt.Println(apiKey)
		return
	}

	sup, err := NewSupervisor(workDir)
	if err != nil {
		log.Fatalf("failed to initialize supervisor: %v", err)
	}
	defer sup.StopAll()

	watchdogDone := make(chan struct{})
	defer close(watchdogDone)

	var (
		baseURLMu sync.RWMutex
		baseURL   = "http://127.0.0.1:8080"
		tsMode    = "local"
	)
	getBaseURL := func() string {
		baseURLMu.RLock()
		defer baseURLMu.RUnlock()
		return baseURL
	}
	setBaseURL := func(u string) {
		baseURLMu.Lock()
		baseURL = strings.TrimRight(u, "/")
		baseURLMu.Unlock()
	}

	webSubFS, err := fs.Sub(embeddedWeb, "web")
	if err != nil {
		log.Fatalf("failed to load embedded web assets: %v", err)
	}
	dashboardHandler := spaHandler(webSubFS)

	requireAuth := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if !verifyBearerToken(r, apiKey) {
				writeJSONError(w, http.StatusUnauthorized, "Invalid or missing Bearer token.")
				return
			}
			next(w, r)
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /_paas/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "edgedeck-mobile"})
	})

	mux.HandleFunc("GET /_paas/system", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		apps := sup.ListApps()
		metrics := collectSystemMetrics(workDir, getBaseURL(), tsMode, apps)
		writeJSON(w, http.StatusOK, metrics)
	}))

	mux.HandleFunc("GET /_paas/apps", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, sup.ListApps())
	}))

	registerFileRoutes(mux, workDir, requireAuth)

	mux.HandleFunc("POST /_paas/apps/inspect", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		reqPayload, zipPath, cleanup, err := parseDeployRequest(r, workDir)
		if cleanup != nil {
			defer cleanup()
		}
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		if zipPath == "" {
			writeJSONError(w, http.StatusBadRequest, "A .zip archive upload is required for inspection.")
			return
		}
		origName := reqPayload.BundleName
		if origName == "" {
			origName = r.FormValue("bundleName")
		}
		if origName == "" {
			origName = filepath.Base(zipPath)
		}
		res, err := inspectZipFile(workDir, zipPath, origName)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, res)
	}))

	mux.HandleFunc("POST /_paas/apps/deploy", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		reqPayload, zipPath, cleanup, err := parseDeployRequest(r, workDir)
		if cleanup != nil {
			defer cleanup()
		}
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		app, err := sup.DeployApplication(reqPayload, zipPath)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusCreated, app)
	}))

	mux.HandleFunc("POST /_paas/apps/{id}/{action}", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		action := r.PathValue("action")
		if action != "start" && action != "stop" && action != "restart" {
			writeJSONError(w, http.StatusBadRequest, "Unsupported action. Use start, stop, or restart.")
			return
		}

		app, ok := sup.GetApp(id)
		if !ok {
			writeJSONError(w, http.StatusNotFound, fmt.Sprintf("Application %q not found.", id))
			return
		}

		if app.Runtime == "React Static" {
			nextStatus := "Running"
			if action == "stop" {
				nextStatus = "Stopped"
			}
			app.Status = nextStatus
			if err := sup.UpsertApp(app); err != nil {
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, app)
			return
		}

		var actionErr error
		switch action {
		case "stop":
			actionErr = sup.StopApp(app.ID)
			app.Status = "Stopped"
		case "restart", "start":
			actionErr = sup.StartApp(app)
			app.Status = "Running"
		}
		if actionErr != nil {
			writeJSONError(w, http.StatusInternalServerError, actionErr.Error())
			return
		}
		_ = sup.UpsertApp(app)
		if updated, ok := sup.GetApp(app.ID); ok {
			writeJSON(w, http.StatusOK, updated)
			return
		}
		writeJSON(w, http.StatusOK, app)
	}))

	mux.HandleFunc("PUT /_paas/apps/{id}/env", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		var body struct {
			Env        []EnvVar `json:"env"`
			RamLimitMb int      `json:"ramLimitMb"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "Invalid JSON payload.")
			return
		}

		app, ok := sup.GetApp(id)
		if !ok {
			writeJSONError(w, http.StatusNotFound, fmt.Sprintf("Application %q not found.", id))
			return
		}

		sanitized := make([]EnvVar, 0, len(body.Env))
		for _, row := range body.Env {
			k := strings.TrimSpace(row.Key)
			if validEnvKeyRegex.MatchString(k) {
				sanitized = append(sanitized, EnvVar{Key: k, Value: row.Value})
			}
		}
		ramLimit := body.RamLimitMb
		if ramLimit <= 0 {
			ramLimit = 256
		}
		if ramLimit < 128 {
			ramLimit = 128
		}
		if ramLimit > 1024 {
			ramLimit = 1024
		}

		wasRunning := app.Status == "Running"
		app.Env = sanitized
		app.RamLimitMb = ramLimit
		if err := sup.UpsertApp(app); err != nil {
			writeJSONError(w, http.StatusInternalServerError, err.Error())
			return
		}
		if app.Runtime != "React Static" && wasRunning {
			if err := sup.StartApp(app); err != nil {
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return
			}
		}
		if updated, ok := sup.GetApp(app.ID); ok {
			writeJSON(w, http.StatusOK, updated)
			return
		}
		writeJSON(w, http.StatusOK, app)
	}))

	mux.HandleFunc("DELETE /_paas/apps/{id}", requireAuth(func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if err := sup.DeleteApp(id); err != nil {
			code := http.StatusInternalServerError
			if strings.Contains(err.Error(), "not found") {
				code = http.StatusNotFound
			}
			writeJSONError(w, code, err.Error())
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))

	mux.HandleFunc("GET /_paas/apps/{id}/logs", func(w http.ResponseWriter, r *http.Request) {
		if !verifyWsToken(r, apiKey) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		id := r.PathValue("id")
		app, ok := sup.GetApp(id)
		if !ok {
			http.Error(w, "Not Found", http.StatusNotFound)
			return
		}
		conn, err := wsUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		_ = conn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("[edgedeck-mobile] Connected to log stream for %s (%s)", app.Name, app.Runtime)))
		if app.Runtime == "React Static" {
			_ = conn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("[edgedeck-mobile] Static frontend served directly at %s", app.RoutePath)))
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}

		snapshot, ch, cancel := sup.SubscribeLogs(app.ID)
		defer cancel()

		for _, line := range snapshot {
			if err := conn.WriteMessage(websocket.TextMessage, []byte(line)); err != nil {
				return
			}
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}()

		for {
			select {
			case <-done:
				return
			case line, open := <-ch:
				if !open {
					return
				}
				if err := conn.WriteMessage(websocket.TextMessage, []byte(line)); err != nil {
					return
				}
			}
		}
	})

	// Catch-all: route deployed apps first, then EdgeDeck dashboard SPA
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/_paas") {
			writeJSONError(w, http.StatusNotFound, "Not found")
			return
		}
		if handled := tryServeDeployedApp(w, r, sup); handled {
			return
		}
		dashboardHandler.ServeHTTP(w, r)
	})

	rootHandler := corsMiddleware(mux)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	srv := &http.Server{
		Handler:           rootHandler,
		ReadHeaderTimeout: 15 * time.Second,
	}

	if *localAddr != "" {
		bindAddr := normalizeLocalAddr(*localAddr)
		setBaseURL("http://" + bindAddr)
		tsMode = "local"

		ln, err := net.Listen("tcp", bindAddr)
		if err != nil {
			log.Fatalf("failed to listen on %s: %v", bindAddr, err)
		}
		log.Printf("EdgeDeck Mobile agent listening locally on http://%s", bindAddr)
		sup.RestoreRunningApps()
		go sup.StartMemoryWatchdog(watchdogDone)

		go func() {
			if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Fatalf("http server error: %v", err)
			}
		}()

		<-ctx.Done()
		sup.StopAll()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		return
	}

	hostname := strings.TrimSpace(os.Getenv("EDGEDECK_HOSTNAME"))
	if hostname == "" {
		hostname = "edgedeck-mobile"
	}
	tsDir := filepath.Join(workDir, "tsnet")
	if err := os.MkdirAll(tsDir, 0o700); err != nil {
		log.Fatalf("failed to create tsnet dir: %v", err)
	}

	ts := &tsnet.Server{
		Hostname: hostname,
		Dir:      tsDir,
		AuthKey:  os.Getenv("TS_AUTHKEY"),
	}
	defer ts.Close()

	status, err := ts.Up(ctx)
	if err != nil {
		log.Fatalf("tsnet up failed: %v", err)
	}

	dnsName := strings.TrimSuffix(status.Self.DNSName, ".")
	if dnsName == "" {
		dnsName = hostname + ".ts.net"
	}
	setBaseURL("https://" + dnsName)

	var ln net.Listener
	if *funnelFlag {
		tsMode = "funnel"
		ln, err = ts.ListenFunnel("tcp", ":443")
		if err != nil {
			log.Fatalf("tsnet ListenFunnel(:443) failed: %v", err)
		}
		log.Printf("EdgeDeck Mobile agent listening publicly (Funnel) on https://%s", dnsName)
	} else {
		tsMode = "tailscale"
		ln, err = ts.ListenTLS("tcp", ":443")
		if err != nil {
			log.Fatalf("tsnet ListenTLS(:443) failed: %v", err)
		}
		log.Printf("EdgeDeck Mobile agent listening via tsnet on https://%s", dnsName)
	}

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("tsnet http server error: %v", err)
		}
	}()
	sup.RestoreRunningApps()
	go sup.StartMemoryWatchdog(watchdogDone)

	<-ctx.Done()
	sup.StopAll()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

func tryServeDeployedApp(w http.ResponseWriter, r *http.Request, sup *Supervisor) bool {
	apps := sup.ListApps()
	if len(apps) == 0 {
		return false
	}

	sort.SliceStable(apps, func(i, j int) bool {
		return len(apps[i].RoutePath) > len(apps[j].RoutePath)
	})

	reqPath := r.URL.Path
	for _, app := range apps {
		base := strings.TrimRight(app.RoutePath, "/")
		if base == "" {
			base = "/"
		}
		matched := false
		if base == "/" {
			matched = true
		} else if reqPath == base || strings.HasPrefix(reqPath, base+"/") {
			matched = true
		}
		if !matched {
			continue
		}

		if app.Status != "Running" {
			writeJSONError(w, http.StatusServiceUnavailable, fmt.Sprintf("Application %q is currently %s.", app.Name, app.Status))
			return true
		}

		if app.Runtime == "React Static" {
			appDir, err := sup.resolveSafeAppDir(app.Name)
			if err != nil {
				writeJSONError(w, http.StatusInternalServerError, err.Error())
				return true
			}
			distDir := filepath.Join(appDir, "dist")
			relPath := reqPath
			if base != "/" {
				relPath = strings.TrimPrefix(reqPath, base)
			}
			if relPath == "" {
				relPath = "/"
			}
			serveStaticSPA(w, r, distDir, relPath)
			return true
		}

		target, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", app.InternalPort))
		proxy := httputil.NewSingleHostReverseProxy(target)
		if app.StripPrefix && base != "/" {
			origDirector := proxy.Director
			proxy.Director = func(req *http.Request) {
				origDirector(req)
				stripped := strings.TrimPrefix(req.URL.Path, base)
				if stripped == "" {
					stripped = "/"
				}
				req.URL.Path = stripped
				if req.URL.RawPath != "" {
					strippedRaw := strings.TrimPrefix(req.URL.RawPath, base)
					if strippedRaw == "" {
						strippedRaw = "/"
					}
					req.URL.RawPath = strippedRaw
				}
				req.Header.Set("X-Forwarded-Prefix", base)
			}
		}
		proxy.ErrorHandler = func(pw http.ResponseWriter, pr *http.Request, err error) {
			writeJSONError(pw, http.StatusBadGateway, fmt.Sprintf("Upstream app %q unavailable on :%d (%v)", app.Name, app.InternalPort, err))
		}
		proxy.ServeHTTP(w, r)
		return true
	}
	return false
}

func serveStaticSPA(w http.ResponseWriter, r *http.Request, distDir, relPath string) {
	cleanRel := strings.TrimLeft(filepath.ToSlash(filepath.Clean("/"+relPath)), "/")
	if cleanRel == "" {
		cleanRel = "index.html"
	}
	candidate := filepath.Join(distDir, filepath.FromSlash(cleanRel))
	if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
		http.ServeFile(w, r, candidate)
		return
	}
	http.ServeFile(w, r, filepath.Join(distDir, "index.html"))
}

func parseDeployRequest(r *http.Request, workDir string) (DeployRequest, string, func(), error) {
	var payload DeployRequest
	ct := strings.ToLower(r.Header.Get("Content-Type"))

	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(100 * 1024 * 1024); err != nil {
			return payload, "", nil, fmt.Errorf("failed to parse upload: %w", err)
		}
		metaStr := r.FormValue("metadata")
		if metaStr != "" {
			if err := json.Unmarshal([]byte(metaStr), &payload); err != nil {
				return payload, "", nil, fmt.Errorf("invalid metadata JSON: %w", err)
			}
		} else {
			payload.Name = r.FormValue("name")
			payload.Runtime = r.FormValue("runtime")
			payload.RoutePath = r.FormValue("routePath")
			payload.StartCommand = r.FormValue("startCommand")
			payload.SourceType = "zip"
		}

		file, header, err := r.FormFile("bundle")
		if err != nil {
			return payload, "", nil, errors.New("bundle .zip file is required")
		}
		defer file.Close()

		if payload.BundleName == "" {
			payload.BundleName = header.Filename
		}
		tmpDir := filepath.Join(workDir, "tmp")
		_ = os.MkdirAll(tmpDir, 0o755)
		tmpFile, err := os.CreateTemp(tmpDir, "bundle-*.zip")
		if err != nil {
			return payload, "", nil, err
		}
		if _, err := io.Copy(tmpFile, io.LimitReader(file, 100*1024*1024)); err != nil {
			_ = tmpFile.Close()
			_ = os.Remove(tmpFile.Name())
			return payload, "", nil, err
		}
		_ = tmpFile.Close()
		cleanup := func() { _ = os.Remove(tmpFile.Name()) }
		return payload, tmpFile.Name(), cleanup, nil
	}

	if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&payload); err != nil {
		return payload, "", nil, errors.New("invalid JSON deploy payload")
	}
	return payload, "", nil, nil
}

func loadOrGenerateAPIKey(workDir string) (string, error) {
	if envKey := strings.TrimSpace(os.Getenv("PAAS_API_KEY")); envKey != "" {
		return envKey, nil
	}
	keyPath := filepath.Join(workDir, "api_key")
	if raw, err := os.ReadFile(keyPath); err == nil {
		if key := strings.TrimSpace(string(raw)); key != "" {
			return key, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	key := hex.EncodeToString(buf)
	if err := saveAPIKey(workDir, key); err != nil {
		return "", err
	}
	return key, nil
}

func saveAPIKey(workDir, key string) error {
	return os.WriteFile(filepath.Join(workDir, "api_key"), []byte(key+"\n"), 0o600)
}

func verifyBearerToken(r *http.Request, expected string) bool {
	authHeader := r.Header.Get("Authorization")
	if !strings.HasPrefix(authHeader, "Bearer ") {
		return false
	}
	token := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	return subtle.ConstantTimeCompare([]byte(token), []byte(expected)) == 1
}

func verifyWsToken(r *http.Request, expected string) bool {
	if verifyBearerToken(r, expected) {
		return true
	}
	token := strings.TrimSpace(r.URL.Query().Get("token"))
	return token != "" && subtle.ConstantTimeCompare([]byte(token), []byte(expected)) == 1
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func normalizeLocalAddr(addr string) string {
	if strings.HasPrefix(addr, ":") {
		return "127.0.0.1" + addr
	}
	return addr
}

func spaHandler(staticFS fs.FS) http.Handler {
	fileServer := http.FileServer(http.FS(staticFS))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cleanPath := strings.TrimPrefix(filepath.ToSlash(filepath.Clean("/"+r.URL.Path)), "/")
		if cleanPath == "" {
			cleanPath = "index.html"
		}
		if info, err := fs.Stat(staticFS, cleanPath); err == nil && !info.IsDir() {
			if strings.HasPrefix(cleanPath, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			fileServer.ServeHTTP(w, r)
			return
		}
		indexBytes, err := fs.ReadFile(staticFS, "index.html")
		if err != nil {
			http.Error(w, "embedded index.html not found", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(indexBytes)
	})
}

func configureAndroidDNSResolver() {
	if _, err := os.Stat("/etc/resolv.conf"); err == nil {
		return
	}
	candidates := []string{}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for _, prop := range []string{"net.dns1", "net.dns2"} {
		if ip := net.ParseIP(readAndroidProp(ctx, prop)); ip != nil {
			candidates = append(candidates, ip.String())
		}
	}
	candidates = append(candidates, "8.8.8.8", "1.1.1.1")

	seen := make(map[string]bool, len(candidates))
	servers := make([]string, 0, len(candidates))
	for _, ip := range candidates {
		if ip == "" || seen[ip] {
			continue
		}
		seen[ip] = true
		servers = append(servers, net.JoinHostPort(ip, "53"))
	}

	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			d := net.Dialer{Timeout: 3 * time.Second}
			var lastErr error
			for _, srv := range servers {
				conn, err := d.DialContext(ctx, network, srv)
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			return nil, lastErr
		},
	}
}
