#!/usr/bin/env bash
set -euo pipefail

# Single-command setup script for EdgeDeck (Ubuntu / Lubuntu).
# Supports:
#   --local      Run locally on 127.0.0.1 with isolated workspace storage (safe for personal laptops)
#   --tailscale  Full Ubuntu server setup exposed privately on your Tailnet via Caddy + Tailscale Serve
#   --public     Full Ubuntu server setup exposed publicly over HTTPS via Caddy + Tailscale Funnel
#   --stop       Stop running EdgeDeck services cleanly

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MODE="local"
PORT=""
AGENT_PORT="${PAAS_PORT:-3005}"
DATA_DIR=""
API_KEY_ARG=""
TS_KEY="${TS_AUTHKEY:-}"
SKIP_DEPS=0
EPHEMERAL=0
ACTION="start"

usage() {
  cat <<'EOF'
Usage: ./setup.sh [options]

Modes:
  --local                Run locally on 127.0.0.1 with no public exposure and no global /srv
                         or systemd changes (default — safe for personal laptops).
  --tailscale            Full Ubuntu/Lubuntu server setup exposed privately on your Tailnet
                         (Caddy + PM2 + Tailscale Serve HTTPS).
  --public, --funnel     Full Ubuntu/Lubuntu server setup exposed publicly over HTTPS
                         (Caddy + PM2 + Tailscale Funnel).
  --stop                 Stop any running EdgeDeck local process or PM2 agent.

Options:
  --port <port>          External Caddy HTTP port in --tailscale/--public mode (default: 8080),
                         or local HTTP port in --local mode (default: 3005).
  --agent-port <port>    Control-plane agent port (default: 3005).
  --data-dir <dir>       App & state storage directory
                         (default: ./.edgedeck-local in --local, /srv in server modes).
  --api-key <key>        Set custom PAAS_API_KEY (default: reuse existing or auto-generate).
  --ts-authkey <key>     Tailscale auth key for unattended login (or set TS_AUTHKEY).
  --ephemeral            In --local mode, store runtime files in /tmp and do not write server/.env.
  --skip-deps            Skip installing system apt/npm/caddy/tailscale packages.
  -h, --help             Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      MODE="local"
      shift
      ;;
    --tailscale)
      MODE="tailscale"
      shift
      ;;
    --public|--funnel)
      MODE="funnel"
      shift
      ;;
    --stop)
      ACTION="stop"
      shift
      ;;
    --port)
      PORT="${2:?missing port}"
      shift 2
      ;;
    --agent-port)
      AGENT_PORT="${2:?missing agent-port}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:?missing data-dir}"
      shift 2
      ;;
    --api-key)
      API_KEY_ARG="${2:?missing api-key}"
      shift 2
      ;;
    --ts-authkey)
      TS_KEY="${2:?missing ts-authkey}"
      if [[ "${MODE}" == "local" ]]; then
        MODE="tailscale"
      fi
      shift 2
      ;;
    --ephemeral)
      EPHEMERAL=1
      shift
      ;;
    --skip-deps)
      SKIP_DEPS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

generate_api_key() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  fi
}

stop_edgedeck() {
  echo "=== Stopping EdgeDeck services ==="
  local stopped=0

  local local_dir="${DATA_DIR:-${SCRIPT_DIR}/.edgedeck-local}"
  if [[ -f "${local_dir}/agent.pid" ]]; then
    local pid
    pid="$(cat "${local_dir}/agent.pid" 2>/dev/null || true)"
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      pkill -TERM -P "${pid}" 2>/dev/null || true
      kill "${pid}" 2>/dev/null || true
      sleep 0.5
      pkill -KILL -P "${pid}" 2>/dev/null || true
      kill -9 "${pid}" 2>/dev/null || true
      echo "Stopped local EdgeDeck agent (PID ${pid})."
      stopped=1
    fi
    rm -f "${local_dir}/agent.pid"
  fi

  if command -v pm2 >/dev/null 2>&1; then
    if pm2 describe edgedeck-agent >/dev/null 2>&1; then
      pm2 delete edgedeck-agent >/dev/null 2>&1 || pm2 stop edgedeck-agent >/dev/null 2>&1 || true
      echo "Stopped PM2 edgedeck-agent."
      stopped=1
    fi
  fi

  if command -v tailscale >/dev/null 2>&1; then
    if tailscale funnel status 2>/dev/null | grep -qE '127\.0\.0\.1|localhost'; then
      sudo tailscale funnel off >/dev/null 2>&1 || true
      echo "Disabled Tailscale Funnel."
    fi
  fi

  if [[ "${stopped}" -eq 0 ]]; then
    echo "No running EdgeDeck agent found."
  else
    echo "EdgeDeck stopped cleanly."
  fi
}

if [[ "${ACTION}" == "stop" ]]; then
  stop_edgedeck
  exit 0
fi

if [[ "${MODE}" == "local" ]]; then
  PORT="${PORT:-${AGENT_PORT}}"
  AGENT_PORT="${PORT}"
  if [[ "${EPHEMERAL}" -eq 1 && -z "${DATA_DIR}" ]]; then
    DATA_DIR="$(mktemp -d /tmp/edgedeck-local.XXXXXX)"
  else
    DATA_DIR="${DATA_DIR:-${SCRIPT_DIR}/.edgedeck-local}"
  fi
else
  PORT="${PORT:-8080}"
  DATA_DIR="${DATA_DIR:-/srv}"
fi

ensure_node_dependencies() {
  cd "${SCRIPT_DIR}"
  if [[ ! -d "${SCRIPT_DIR}/node_modules" ]]; then
    echo "Installing dashboard Node dependencies..."
    npm install --legacy-peer-deps
  fi
  if [[ ! -d "${SCRIPT_DIR}/server/node_modules" ]]; then
    echo "Installing server agent Node dependencies..."
    (cd "${SCRIPT_DIR}/server" && npm install)
  fi
  echo "Building EdgeDeck React dashboard (dist/)..."
  npm run build >/dev/null
}

resolve_api_key() {
  if [[ -n "${API_KEY_ARG}" ]]; then
    printf '%s' "${API_KEY_ARG}"
    return
  fi
  if [[ "${EPHEMERAL}" -eq 0 && -f "${SCRIPT_DIR}/server/.env" ]]; then
    local existing
    existing="$(grep -E '^PAAS_API_KEY=' "${SCRIPT_DIR}/server/.env" | head -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'" | xargs || true)"
    if [[ -n "${existing}" && "${existing}" != "MY_PAAS_API_KEY" ]]; then
      printf '%s' "${existing}"
      return
    fi
  fi
  generate_api_key
}

write_env_file() {
  local env_path="$1"
  local api_key="$2"
  local funnel_url="$3"
  local cors_origin="$4"
  cat > "${env_path}" <<EOF
PAAS_API_KEY="${api_key}"
PAAS_PORT=${AGENT_PORT}
PAAS_BIND_HOST=127.0.0.1
PAAS_STATE_FILE=${DATA_DIR}/paas/state.json
PAAS_APPS_DIR=${DATA_DIR}/apps
PAAS_TMP_DIR=${DATA_DIR}/tmp
PAAS_FUNNEL_URL=${funnel_url}
PAAS_CORS_ORIGIN=${cors_origin}
CADDY_ADMIN_URL=http://127.0.0.1:2019
CADDY_SERVER_NAME=edgedeck
PAAS_PORT_RANGE_START=4001
PAAS_PORT_RANGE_END=4999
EOF
  chmod 600 "${env_path}"
}

wait_for_health() {
  local url="$1"
  local i
  for i in $(seq 1 30); do
    if curl -m 2 -sf "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

if [[ "${MODE}" == "local" ]]; then
  echo "=== [1/4] Checking local Node.js toolchain ==="
  for bin in node npm curl; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      echo "Error: '${bin}' is required in PATH." >&2
      exit 1
    fi
  done

  echo "=== [2/4] Preparing workspace storage (${DATA_DIR}) ==="
  mkdir -p "${DATA_DIR}/paas" "${DATA_DIR}/apps" "${DATA_DIR}/tmp"

  echo "=== [3/4] Installing dependencies & building dashboard ==="
  ensure_node_dependencies

  PAAS_API_KEY_VAL="$(resolve_api_key)"
  LOCAL_URL="http://127.0.0.1:${AGENT_PORT}"
  ENV_PATH="${DATA_DIR}/.env"
  if [[ "${EPHEMERAL}" -eq 0 ]]; then
    ENV_PATH="${SCRIPT_DIR}/server/.env"
  fi
  write_env_file "${ENV_PATH}" "${PAAS_API_KEY_VAL}" "${LOCAL_URL}" "${LOCAL_URL}"

  echo "=== [4/4] Starting EdgeDeck local agent on ${LOCAL_URL} ==="
  if [[ -f "${DATA_DIR}/agent.pid" ]]; then
    OLD_PID="$(cat "${DATA_DIR}/agent.pid" 2>/dev/null || true)"
    if [[ -n "${OLD_PID}" ]] && kill -0 "${OLD_PID}" 2>/dev/null; then
      kill "${OLD_PID}" 2>/dev/null || true
      sleep 0.4
    fi
  fi

  (
    cd "${SCRIPT_DIR}"
    set -a
    # shellcheck disable=SC1090
    source "${ENV_PATH}"
    set +a
    TSX_BIN="${SCRIPT_DIR}/node_modules/.bin/tsx"
    if [[ -x "${TSX_BIN}" ]]; then
      nohup "${TSX_BIN}" server/index.ts </dev/null >"${DATA_DIR}/agent.log" 2>&1 &
    else
      nohup npx tsx server/index.ts </dev/null >"${DATA_DIR}/agent.log" 2>&1 &
    fi
    echo $! > "${DATA_DIR}/agent.pid"
  )

  if ! wait_for_health "${LOCAL_URL}/_paas/healthz"; then
    echo "Error: EdgeDeck agent failed to respond at ${LOCAL_URL}/_paas/healthz. Log:" >&2
    cat "${DATA_DIR}/agent.log" >&2 || true
    exit 1
  fi

  cat <<EOF

========================================================================
EdgeDeck is LIVE locally (no public exposure, no system files modified)!

  Dashboard URL:   ${LOCAL_URL}/?mode=live
  Bearer API Key:  ${PAAS_API_KEY_VAL}
  Storage Dir:     ${DATA_DIR}
  Agent Log:       ${DATA_DIR}/agent.log

  First-time browser setup:
    1. Open ${LOCAL_URL}/?mode=live
    2. Click "Live Server" (or Settings) -> paste the Bearer API Key above
    3. Click "Test Connection" -> "Save Configuration"

  Note: In --local mode without Caddy, deployed Node/Python apps run on
  ports 4001-4999 directly; use --tailscale or --public for full Caddy
  subpath routing (/api/<app>, /app/<app>).

  To stop cleanly anytime:
    ./setup.sh --stop --data-dir "${DATA_DIR}"
========================================================================
EOF
  exit 0
fi

# ----------------------------------------------------------------------
# Server Modes: --tailscale / --public (Ubuntu / Lubuntu full server setup)
# ----------------------------------------------------------------------

echo "=== [1/6] Checking & installing Ubuntu/Lubuntu prerequisites ==="
if [[ "${SKIP_DEPS}" -eq 0 ]]; then
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "Error: --tailscale / --public auto-install requires apt-get (Ubuntu/Debian/Lubuntu)." >&2
    echo "Tip: Install Node.js 22, PM2, Caddy, and Tailscale manually and re-run with --skip-deps." >&2
    exit 1
  fi

  sudo apt-get update -qq
  sudo apt-get install -y git curl unzip openssl python3 python3-pip python3-venv \
    debian-keyring debian-archive-keyring apt-transport-https

  NEED_NODE=0
  if ! command -v node >/dev/null 2>&1; then
    NEED_NODE=1
  else
    NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
    if [[ "${NODE_MAJOR}" -lt 18 ]]; then
      NEED_NODE=1
    fi
  fi
  if [[ "${NEED_NODE}" -eq 1 ]]; then
    echo "Installing Node.js 22 LTS..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
  fi

  if ! command -v pm2 >/dev/null 2>&1; then
    echo "Installing PM2 globally..."
    sudo npm install -g pm2
  fi

  if ! command -v caddy >/dev/null 2>&1; then
    echo "Installing Caddy..."
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    sudo apt-get update -qq
    sudo apt-get install -y caddy
  fi

  if ! command -v tailscale >/dev/null 2>&1; then
    echo "Installing Tailscale..."
    curl -fsSL https://tailscale.com/install.sh | sh
  fi
else
  for bin in node npm pm2 caddy tailscale curl python3; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      echo "Error: '${bin}' not found in PATH (--skip-deps was specified)." >&2
      exit 1
    fi
  done
fi

echo "=== [2/6] Connecting Tailscale & resolving MagicDNS URL ==="
if ! tailscale status >/dev/null 2>&1; then
  if [[ -n "${TS_KEY}" ]]; then
    sudo tailscale up --authkey="${TS_KEY}"
  else
    sudo tailscale up
  fi
fi

TAILSCALE_HTTPS_URL="$(tailscale status --self --json | python3 -c "import sys,json; print('https://' + json.load(sys.stdin)['Self']['DNSName'].rstrip('.'))")"
if [[ -z "${TAILSCALE_HTTPS_URL}" || "${TAILSCALE_HTTPS_URL}" == "https://" ]]; then
  echo "Error: Could not determine Tailscale MagicDNS hostname. Ensure MagicDNS is enabled in your Tailnet." >&2
  exit 1
fi
echo "Tailscale MagicDNS URL: ${TAILSCALE_HTTPS_URL}"

echo "=== [3/6] Creating storage directories (${DATA_DIR}/paas, ${DATA_DIR}/apps) ==="
sudo mkdir -p "${DATA_DIR}/paas" "${DATA_DIR}/apps" "${DATA_DIR}/tmp"
sudo chown -R "${USER}:${USER}" "${DATA_DIR}/paas" "${DATA_DIR}/apps" "${DATA_DIR}/tmp"

echo "=== [4/6] Building EdgeDeck dashboard & configuring server/.env ==="
ensure_node_dependencies
PAAS_API_KEY_VAL="$(resolve_api_key)"
write_env_file "${SCRIPT_DIR}/server/.env" "${PAAS_API_KEY_VAL}" "${TAILSCALE_HTTPS_URL}" "${TAILSCALE_HTTPS_URL}"

echo "=== [5/6] Configuring Caddy reverse proxy & Tailscale ==="
TMP_CADDY_JSON="$(mktemp)"
cat > "${TMP_CADDY_JSON}" <<EOF
{
  "admin": {
    "listen": "127.0.0.1:2019"
  },
  "apps": {
    "http": {
      "servers": {
        "edgedeck": {
          "listen": [":${PORT}"],
          "routes": [
            {
              "@id": "edgedeck-dashboard-fallback",
              "handle": [
                {
                  "handler": "reverse_proxy",
                  "upstreams": [{ "dial": "127.0.0.1:${AGENT_PORT}" }]
                }
              ]
            }
          ]
        }
      }
    }
  }
}
EOF
sudo mkdir -p /etc/caddy
sudo cp "${TMP_CADDY_JSON}" /etc/caddy/caddy.json
rm -f "${TMP_CADDY_JSON}"

sudo systemctl enable --now caddy
curl -sf -X POST http://127.0.0.1:2019/load -H "Content-Type: application/json" -d @/etc/caddy/caddy.json >/dev/null

if [[ "${MODE}" == "funnel" ]]; then
  sudo tailscale funnel --bg "${PORT}"
  SCOPE_LABEL="Public Internet HTTPS URL (Tailscale Funnel)"
else
  sudo tailscale serve --bg "${PORT}"
  SCOPE_LABEL="Private Tailnet HTTPS URL (Tailscale Serve)"
fi

echo "=== [6/6] Starting EdgeDeck agent with PM2 ==="
cd "${SCRIPT_DIR}"
pm2 delete edgedeck-agent >/dev/null 2>&1 || true
pm2 start "npx tsx server/index.ts" --name edgedeck-agent --max-memory-restart 256M
pm2 save

if ! wait_for_health "http://127.0.0.1:${AGENT_PORT}/_paas/healthz"; then
  echo "Error: edgedeck-agent failed health check. Run 'pm2 logs edgedeck-agent' to inspect." >&2
  exit 1
fi

cat <<EOF

========================================================================
EdgeDeck is LIVE on $(hostname)!

  ${SCOPE_LABEL}:
    ${TAILSCALE_HTTPS_URL}/?mode=live

  Bearer API Key:  ${PAAS_API_KEY_VAL}
  Storage Dirs:    ${DATA_DIR}/paas, ${DATA_DIR}/apps

  First-time browser setup:
    1. Open ${TAILSCALE_HTTPS_URL}/?mode=live
    2. Click "Live Server" (or Settings) -> paste the Bearer API Key above
    3. Click "Test Connection" -> "Save Configuration"

  Useful commands:
    pm2 status                     # View agent + deployed apps
    pm2 logs edgedeck-agent        # Stream control-plane logs
    ./setup.sh --stop              # Stop EdgeDeck & close Funnel
========================================================================
EOF
