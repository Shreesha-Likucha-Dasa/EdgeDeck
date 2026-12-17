# EdgeDeck

Lightweight personal PaaS dashboard and control-plane agent for hosting **Node.js**, **Python**, and **React Static** apps on either an **Ubuntu / Lubuntu machine** or an **Android phone (via ADB)** behind **Tailscale** HTTPS.

---

## One-Command Quick Start (Beginners Start Here)

Clone the repository and pick where you want to host your apps:

```bash
git clone <your-repo-url> EdgeDeck && cd EdgeDeck
```

### Option A — Host on an Ubuntu / Lubuntu Server or Laptop
Requires `Node.js` (or `setup.sh` will install `Node.js 22`, `PM2`, `Caddy`, `Python 3`, and `Tailscale` automatically in server modes).

1. **Run one command** based on how you want to access it:
   - **Local testing only (safe on personal laptops — no public access, no system changes):**
     ```bash
     ./setup.sh --local
     ```
   - **Private Tailnet server (accessible only to your own Tailscale devices):**
     ```bash
     ./setup.sh --tailscale
     ```
   - **Public HTTPS server (accessible anywhere via Tailscale Funnel):**
     ```bash
     ./setup.sh --public
     ```
2. **Connect your browser:**
   - Open the **Dashboard URL** printed by the script (`.../?mode=live`).
   - Click **Live Server** (top-right) or **Settings**, paste the printed **Bearer API Key**, then click **Test Connection → Save Configuration**.
3. **Stop anytime:**
   ```bash
   ./setup.sh --stop
   ```

*(Manual step-by-step Ubuntu instructions are still available in [server/README.md](./server/README.md).)*

---

### Option B — Host on Any Android Phone (via USB ADB, No Root / No Termux Needed)
Turn any Android phone into a mini PaaS server with **one command** from your laptop. The script automatically builds and installs **Node.js (`node` + `npm`)**, **Python 3 (`pip`, `numpy`, `pandas`)**, and **Git** directly onto the phone.

1. On your phone: enable **Developer Options → USB Debugging**, plug in USB, and accept the **Allow USB debugging** prompt.
2. On your laptop (requires `adb`, `node`, `npm`, `go`, `python3`, `dpkg-deb`), run **one command**:
   - **Local USB mode (test immediately over USB):**
     ```bash
     ./mobile/setup-mobile.sh --local
     ```
   - **Wireless Private Tailnet mode (unplug USB after setup):**
     ```bash
     ./mobile/setup-mobile.sh --tailscale
     ```
   - **Wireless Public Internet HTTPS mode (unplug USB after setup):**
     ```bash
     ./mobile/setup-mobile.sh --public
     ```
3. **Connect your browser:**
   - Open the **Dashboard URL** printed by the script (`http://127.0.0.1:8080/?mode=live` or `https://.../?mode=live`).
   - Click **Live Server** (or **Settings**), paste the printed **Bearer API Key**, and click **Test Connection → Save Configuration**.
4. **Stop on the phone anytime:**
   ```bash
   ./mobile/setup-mobile.sh --stop
   ```

See [mobile/README.md](./mobile/README.md) for full Android details, options, and 24/7 unplugged tips.

---

## Local Development

```bash
npm install --legacy-peer-deps
npm run dev          # Vite frontend dev server (port 3000)
npm run start:agent  # Control-plane agent via tsx (port 3005)
npm run build        # Build dashboard UI to dist/
npm run lint         # TypeScript check (tsc --noEmit)
```

---

## Developer Guide: Preparing & Deploying Apps on EdgeDeck

Before deploying an app (via **Upload Bundle (.zip)** or **Git Repository**), make sure your app satisfies the checks below.

### 1. Pick the Right Runtime

| Runtime | How EdgeDeck Runs It | Path Routing Behavior |
| :--- | :--- | :--- |
| **`Node.js`** | Managed by PM2 (`edgedeck-<name>`) on an assigned internal port (`4001–4999`) | Caddy `reverse_proxy` forwards the **full `Caddy Path Route`** without stripping the prefix |
| **`Python`** | Creates `.venv` (if `requirements.txt` exists) and runs via PM2 on assigned port | Caddy `reverse_proxy` forwards the **full `Caddy Path Route`** without stripping the prefix |
| **`React Static`** | Served directly by Caddy `file_server` from `dist/` (no PM2 process) | Caddy **strips `Caddy Path Route`** and serves `index.html` SPA fallback |

---

### 2. Listen on `PORT` (Node.js & Python)

EdgeDeck allocates a free port (`PAAS_PORT_RANGE_START`–`PAAS_PORT_RANGE_END`, default `4001–4999`) and injects `PORT` into the process environment.

- **Node.js:** Always read `process.env.PORT` and bind to `127.0.0.1` (or `0.0.0.0`):
  ```js
  const PORT = Number(process.env.PORT || 3000);
  server.listen(PORT, '127.0.0.1');
  ```
- **Python:** If using the default Uvicorn auto-detection, expose `app` in `main.py`, `app.py`, or `server.py`, or pass `--port $PORT` / a custom Start Command.

---

### 3. Handle Subpath Routing (`Caddy Path Route`)

EdgeDeck serves its own dashboard at `/` and mounts deployed apps under a path prefix (default `/api/<app-name>` for Node/Python, `/app/<app-name>` for React Static, `/ws/<app-name>` when WebSockets are enabled).

- **For `Node.js` and `Python` apps:**
  - Caddy forwards requests **with the prefix intact**. For example, if **Caddy Path Route** is `/straddle`, your app receives `/straddle/`, `/straddle/styles.css`, and `/straddle/api/health`.
  - Make sure your server either:
    1. Accepts a `BASE_PATH` environment variable (set `BASE_PATH=/straddle` in EdgeDeck’s **Environment Variables** to match **Caddy Path Route**) and strips it before routing, **and** redirects `/straddle` → `/straddle/` if using relative `./` frontend assets, **or**
    2. Registers its endpoints directly under `/api/<app-name>`.
- **For `React Static` apps:**
  - Build with relative asset paths (e.g., `base: './'` in `vite.config.ts`) or match your chosen `/app/<name>` base path so assets resolve under the subpath.

---

### 4. Packaging: `.zip` vs Git & Start Command Rules

#### `.zip` Bundle Structure
- **Recommended:** Zip the **contents** inside your app directory so `package.json`, `Procfile`, `requirements.txt`, or `dist/` sit at the **top level** of the `.zip`.
- **Subfolder `.zip` or Git monorepo:** If your app lives in a subfolder (e.g., `web/server.mjs`), set **Start Command** explicitly (e.g., `node web/server.mjs`).

#### Auto-Detected vs Custom Start Commands
If **Start Command** is left blank, EdgeDeck checks in order:
1. `Procfile` (`web: ...`)
2. **Python:** `main.py`, `app.py`, or `server.py` → `uvicorn <module>:app --host 127.0.0.1 --port <PORT>`
3. **Node.js:** `package.json` `scripts.start` (`npm start`) → `package.json` `main` (`node <main>`) → fallback `node index.js`
4. **React Static:** Auto-normalizes `dist/`, root `index.html`, or `build/` into `dist/` and serves with Caddy `file_server`.

#### Allowed Start Command Executables
For security, EdgeDeck parses Start Command without a shell and **only allows** these leading executables:

```text
node, npm, npx, tsx, python, python3, uvicorn, gunicorn
```

- Always include the runtime binary first (e.g., **`node web/server.mjs`**, not `web/server.mjs`).
- Shell operators (`; & | \` $ < > ( ) \`) are rejected.

---

### 5. Dependencies & Memory Limits

- **No remote build step for Node.js:** EdgeDeck runs `npm install --omit=dev --no-audit --no-fund` when `package.json` is present (120s timeout), then starts the app directly. Pre-build any TypeScript/frontend bundle before zipping/pushing, or use `tsx` in `dependencies` if running `.ts` directly.
- **Python dependencies:** Include `requirements.txt` at the root; EdgeDeck creates `.venv` and runs `pip install --no-cache-dir -r requirements.txt` (120s timeout).
- **RAM ceiling:** Default cgroup/PM2 limit is `256 MB` (`128–1024 MB` configurable). Keep `React Static` at `128 MB`.
- **WebSockets:** Toggle **WebSocket Upgrade Support** ON if your app uses `ws` / Socket.IO.

---

### 6. Pre-Deploy Server Checklist (Host Machine)

If a deployed app returns `200` with EdgeDeck’s own homepage instead of your app, verify the host setup:

1. **Tailscale Funnel targets Caddy (`8080`), not the agent (`3005`):**
   ```bash
   tailscale funnel status   # should forward to http://127.0.0.1:8080
   ```
2. **Caddy is running `/etc/caddy/caddy.json`** (not the default `/etc/caddy/Caddyfile`) with Admin API on `127.0.0.1:2019` and server name matching `CADDY_SERVER_NAME` (`edgedeck`):
   ```bash
   curl -s http://127.0.0.1:2019/config/apps/http/servers/
   ```
3. **App routes sync automatically** via Caddy’s Admin API (`PATCH /config/apps/http/servers/<server>/routes`) on deploy, env save, and `edgedeck-agent` startup. If Caddy was reloaded manually after boot, restart the agent:
   ```bash
   pm2 restart edgedeck-agent
   ```
