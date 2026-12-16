# EdgeDeck Control-Plane Agent (Lubuntu 4 GB RAM Setup Guide)

This `/server` agent runs on your Lubuntu laptop, exposes the `/_paas/*` REST and WebSocket APIs, manages Node.js/Python processes via **PM2** with strict `--max-memory-restart` limits, serves the compiled React dashboard at `/`, and dynamically updates **Caddy** routes via Caddy's Admin API (`http://127.0.0.1:2019`).

---

## 1. Prerequisites on Ubuntu / Lubuntu

Install system packages (`git`, `curl`, `python3-venv`, `caddy`) and Node.js 22 LTS + PM2:

```bash
sudo apt update
sudo apt install -y git curl unzip python3 python3-pip python3-venv debian-keyring debian-archive-keyring apt-transport-https

# Install Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# Install PM2 globally
sudo npm install -g pm2
```

### Install Caddy

```bash
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

### Install & Enable Tailscale Funnel

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Check your full MagicDNS hostname (look for `"DNSName"` inside `"Self"`, drop the trailing dot):

```bash
tailscale status --self --json | python3 -c "import sys,json; print('https://' + json.load(sys.stdin)['Self']['DNSName'].rstrip('.'))"
```

*(If `tailscale funnel --bg 8080` says Funnel is not enabled, enable **MagicDNS** + **HTTPS Certificates** under **DNS**, and add `"nodeAttrs": [{"target": ["autogroup:member"], "attr": ["funnel"]}]` in **Access Controls** in the Tailscale admin console.)*

---

## 2. Create Storage Directories

```bash
sudo mkdir -p /srv/paas /srv/apps
sudo chown -R "$USER":"$USER" /srv/paas /srv/apps
```

---

## 3. Build the Dashboard & Configure the Server

From the repository root:

```bash
npm install --legacy-peer-deps
npm run build
```

Configure `/server/.env` (never commit `.env` to Git):

```bash
cp server/.env.example server/.env
sed -i "s/MY_PAAS_API_KEY/$(openssl rand -hex 32)/" server/.env
grep PAAS_API_KEY server/.env
```

Edit `server/.env` and set `PAAS_FUNNEL_URL` and `PAAS_CORS_ORIGIN` to your Tailscale hostname:

```env
PAAS_API_KEY="<your-generated-64-char-hex-key>"
PAAS_PORT=3005
PAAS_BIND_HOST=127.0.0.1
PAAS_STATE_FILE=/srv/paas/state.json
PAAS_APPS_DIR=/srv/apps
PAAS_FUNNEL_URL=https://lubuntu-node.tail8a2f.ts.net
PAAS_CORS_ORIGIN=https://lubuntu-node.tail8a2f.ts.net
CADDY_ADMIN_URL=http://127.0.0.1:2019
CADDY_SERVER_NAME=edgedeck
```

*(If running standalone inside `/server`, run `cd server && npm install` first.)*

---

## 4. Configure Caddy Base Config

Create `/etc/caddy/caddy.json` so Caddy listens on `:8080` with server name `edgedeck`, exposes the Admin API on `127.0.0.1:2019`, and forwards `/` + `/_paas/*` to the EdgeDeck agent on `127.0.0.1:3005`. EdgeDeck will automatically prepend `/api/*` and `/app/*` routes ahead of the catch-all dashboard route!

```json
{
  "admin": {
    "listen": "127.0.0.1:2019"
  },
  "apps": {
    "http": {
      "servers": {
        "edgedeck": {
          "listen": [":8080"],
          "routes": [
            {
              "@id": "edgedeck-dashboard-fallback",
              "handle": [
                {
                  "handler": "reverse_proxy",
                  "upstreams": [{ "dial": "127.0.0.1:3005" }]
                }
              ]
            }
          ]
        }
      }
    }
  }
}
```

Load this config into Caddy and enable Tailscale Funnel:

```bash
sudo systemctl enable --now caddy
curl -X POST http://127.0.0.1:2019/load -H "Content-Type: application/json" -d @/etc/caddy/caddy.json

# Expose port 8080 publicly over HTTPS via Tailscale Funnel
sudo tailscale funnel --bg 8080
```

---

## 5. Start the EdgeDeck Agent with PM2

From the repository root:

```bash
pm2 start "npx tsx server/index.ts" --name edgedeck-agent --max-memory-restart 256M
pm2 save
pm2 startup
```

Verify the agent is running:

```bash
curl http://127.0.0.1:3005/_paas/healthz
```

---

## 6. Connect the Dashboard to Live Server Mode

1. Open `https://<your-node>.tailXXXX.ts.net/` in your browser.
2. Click **Mock Mode** (or **Settings** in the sidebar).
3. Switch to **Live Server**, set **Server Base URL** to `https://<your-node>.tailXXXX.ts.net`, and paste your `PAAS_API_KEY` (from `grep PAAS_API_KEY server/.env`).
4. Click **Test Connection** -> **Save Configuration**.

---

## 7. Stopping, Restarting & Recovery

Caddy (`systemd`) and Tailscale Funnel (`--bg`) stay running in the background, so everyday management is **1 command**:

```bash
# Restart, stop, or start just the EdgeDeck control-plane agent
pm2 restart edgedeck-agent
pm2 stop edgedeck-agent
pm2 start edgedeck-agent

# View live status and agent logs
pm2 status
pm2 logs edgedeck-agent
```

### Full Shutdown (take everything offline)

```bash
pm2 stop all                   # Stop EdgeDeck and all deployed Node/Python apps
sudo tailscale funnel off      # Close public internet exposure
sudo systemctl stop caddy      # Stop Caddy reverse proxy
```

### Bring Everything Back Up (after a full shutdown or reboot)

```bash
sudo systemctl start caddy
curl -X POST http://127.0.0.1:2019/load -H "Content-Type: application/json" -d @/etc/caddy/caddy.json
sudo tailscale funnel --bg 8080
pm2 start all                  # Or: pm2 resurrect
```

---

## 4 GB RAM Swap Recommendation (Lubuntu)

To prevent kernel OOM kills during `npm install` or `pip install` bursts on a 4 GB RAM laptop, enable a 2 GB `zram` or swapfile:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```
