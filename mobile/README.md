# EdgeDeck Mobile (Android via ADB)

Run **EdgeDeck** directly on an Android phone over USB **ADB** — **no Termux app and no root required**.

A single static Go agent (`edgedeck-mobile`) runs inside `/data/local/tmp/edgedeck-mobile` on the phone and bundles:
- The compiled EdgeDeck React dashboard (`/`)
- The full `/_paas/*` REST and WebSocket control-plane API
- A built-in reverse proxy & static SPA file server (replacing Caddy on Android)
- A built-in process supervisor & RAM watchdog (replacing PM2 on Android)
- Embedded Tailscale (`tsnet`) for private Tailnet or public Tailscale Funnel HTTPS

---

## One-Command Quick Start (Fresh Android Phone)

### Prerequisites on Your Laptop
Make sure these tools are installed on your Ubuntu/Linux laptop before running the script:
- `adb` (Android Platform Tools)
- `node` & `npm`
- `go` (Go 1.23+)
- `python3`, `dpkg-deb`, `tar`

### Prerequisites on Your Android Phone
1. Open **Settings → About phone** and tap **Build number** 7 times to enable Developer Options.
2. Open **Settings → Developer options → USB debugging** and turn it **ON**.
3. Plug the phone into your laptop via USB and tap **Allow** on the USB debugging popup.
4. Confirm it is connected:
   ```bash
   adb devices   # should show "<serial>   device"
   ```

---

### Step 1 — Run One Setup Command

Pick **one** of these 3 modes:

1. **Local USB Mode** (fastest for testing on your laptop):
   ```bash
   ./mobile/setup-mobile.sh --local
   ```
2. **Private Tailnet Mode** (wireless — accessible from your own Tailscale devices; unplug USB after setup):
   ```bash
   ./mobile/setup-mobile.sh --tailscale
   ```
3. **Public Internet Mode** (wireless — public HTTPS URL via Tailscale Funnel; unplug USB after setup):
   ```bash
   ./mobile/setup-mobile.sh --public
   ```
*(Tip: Pass `--ts-authkey tskey-auth-...` to skip interactive Tailscale browser approval.)*

### Step 2 — Connect the Dashboard in Your Browser
1. Open the **URL** printed at the end of the script (`http://127.0.0.1:8080/?mode=live` or `https://.../?mode=live`).
2. Click **Live Server** (top-right) or **Settings** in the sidebar.
3. Paste the **Bearer API Key** printed by the script.
4. Click **Test Connection** → **Save Configuration**.

### Stop EdgeDeck Mobile Anytime
```bash
./mobile/setup-mobile.sh --stop
```

---

## What Gets Auto-Installed on the Phone (All Runtimes Included)

On the first run, `./mobile/setup-mobile.sh` automatically provisions a self-contained runtime inside `/data/local/tmp/edgedeck-mobile/runtime` (no Termux app or root needed, and subsequent runs skip this in seconds):

| Runtime | Auto-Installed Packages | Notes |
| :--- | :--- | :--- |
| **Node.js** | `nodejs-lts` + `npm` | Runs `npm install --omit=dev`, `npm start`, `node <entry>`, and `npx` natively. |
| **Python** | `python3` + `pip` + `numpy` + `pandas` | Pre-includes `numpy` & `pandas`, installs pure-Python `requirements.txt` packages via `pip`, and runs `main.py` / `app.py` / `server.py` (or custom Start Command). |
| **React Static** | Built-in static SPA server | Upload a `.zip` or Git repo containing `dist/`, `build/`, or `index.html`. |
| **Git Deploys** | `git` + CA certificates | Supports both **Git Repository** and **Upload Bundle (.zip)** deployments directly on the phone. |

### Tips for 24/7 Unplugged / Overnight Hosting
`./mobile/setup-mobile.sh` automatically applies Android keep-alive rules over ADB (`setsid` session detachment, `dumpsys deviceidle disable`, disables Android 12+ Phantom Process Killer, and sets `wifi_sleep_policy` to never sleep).

For reliable overnight hosting, also keep these 2 phone habits in mind:
- **Keep the phone plugged into a charger** (or on Android OEMs like Xiaomi/MIUI/Samsung, disable aggressive battery-saver / "Clear cache when device is locked" rules in Phone Settings), and keep total app RAM within the device's free RAM so Android's Low Memory Killer (`lmkd`) does not reclaim heavy processes.
- Files in `/data/local/tmp/edgedeck-mobile` persist across reboots; only background processes stop when the phone reboots, so simply re-run `./mobile/setup-mobile.sh` after a reboot to start them again.
