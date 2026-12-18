#!/usr/bin/env bash
set -euo pipefail

# Single-command setup script for EdgeDeck Mobile (Android via ADB).
# No Termux or root required.
# Builds the React dashboard + static Go mobile agent (which embeds the UI,
# reverse proxy, process supervisor, and Tailscale tsnet), deploys to an
# ADB-connected Android device, and exposes either:
#   --local      USB ADB forward URL (http://127.0.0.1:8080)
#   --tailscale  Private Tailnet HTTPS URL
#   --public     Public internet HTTPS URL (Tailscale Funnel)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="${HOME}/.local/bin:/usr/local/go/bin:${HOME}/Android/Sdk/platform-tools:${PATH}"

PORT="8080"
MODE="local"
ACTION="start"
HOSTNAME_VAL="${EDGEDECK_HOSTNAME:-edgedeck-mobile}"
TS_KEY="${TS_AUTHKEY:-}"
API_KEY_ARG=""
SERIAL="${ANDROID_SERIAL:-}"
DEVICE_DIR="/data/local/tmp/edgedeck-mobile"
SKIP_RUNTIME=0
REFRESH_RUNTIME=0
KEEP_ALIVE=1

usage() {
  cat <<'EOF'
Usage: ./mobile/setup-mobile.sh [options]

Modes:
  --local                USB ADB forward mode (default, http://127.0.0.1:<port>).
  --tailscale            Serve EdgeDeck directly from the phone on your private Tailnet only.
  --public, --funnel     Serve EdgeDeck directly from the phone over the public internet
                         (Tailscale Funnel HTTPS :443). No laptop needed after setup.
  --stop                 Stop EdgeDeck Mobile on the connected Android phone.

Options:
  --api-key <key>        Set a custom Bearer API key on the device (otherwise auto-generated).
  --ts-authkey <key>     Tailscale auth key for unattended login (or set TS_AUTHKEY env var).
  --hostname <name>      Tailscale device hostname (default: edgedeck-mobile).
  --port <port>          Local ADB-forwarded HTTP port in --local mode (default: 8080).
  --serial <adb-serial>  Target a specific ADB device serial.
  --refresh-runtime      Force re-download and re-install of Node.js / Python / Git on device.
  --skip-runtime         Skip provisioning Node.js / Python / Git runtime on device.
  --no-keep-alive        Skip disabling Doze / Phantom Process Killer / Wi-Fi sleep on device.
  -h, --help             Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public|--funnel)
      MODE="funnel"
      shift
      ;;
    --tailscale)
      MODE="tailscale"
      shift
      ;;
    --local)
      MODE="local"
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
    --serial)
      SERIAL="${2:?missing serial}"
      shift 2
      ;;
    --api-key)
      API_KEY_ARG="${2:?missing api-key}"
      shift 2
      ;;
    --hostname)
      HOSTNAME_VAL="${2:?missing hostname}"
      shift 2
      ;;
    --ts-authkey)
      TS_KEY="${2:?missing ts-authkey}"
      if [[ "${MODE}" == "local" ]]; then
        MODE="tailscale"
      fi
      shift 2
      ;;
    --refresh-runtime)
      REFRESH_RUNTIME=1
      shift
      ;;
    --skip-runtime)
      SKIP_RUNTIME=1
      shift
      ;;
    --no-keep-alive)
      KEEP_ALIVE=0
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

if [[ -n "${SERIAL}" ]]; then
  export ANDROID_SERIAL="${SERIAL}"
fi

if ! command -v adb >/dev/null 2>&1; then
  echo "Error: 'adb' not found in PATH." >&2
  exit 1
fi

adb start-server >/dev/null 2>&1 || true
DEVICE_COUNT="$(adb devices | awk 'NR>1 && $2=="device" {count++} END {print count+0}')"
if [[ "${DEVICE_COUNT}" -eq 0 ]]; then
  echo "Error: No authorized ADB device found. Plug in USB / enable USB Debugging and run 'adb devices'." >&2
  exit 1
fi
if [[ "${DEVICE_COUNT}" -gt 1 && -z "${ANDROID_SERIAL:-}" ]]; then
  echo "Error: Multiple ADB devices connected. Re-run with --serial <device-id>." >&2
  adb devices -l
  exit 1
fi
adb wait-for-device

stop_device_agent() {
  adb shell -n "
    pkill -x edgedeck-mobile 2>/dev/null || pkill -f '[/]data/local/tmp/edgedeck-mobile/edgedeck-mobile' 2>/dev/null || true
    i=0
    while [ \$i -lt 30 ]; do
      if ! pgrep -x edgedeck-mobile >/dev/null 2>&1; then
        break
      fi
      sleep 0.1
      i=\$((i + 1))
    done
    pkill -KILL -x edgedeck-mobile 2>/dev/null || true
    for p in /proc/[0-9]*/cwd; do
      target=\$(readlink \"\$p\" 2>/dev/null || true)
      case \"\$target\" in
        '${DEVICE_DIR}/apps'*)
          pid=\${p#/proc/}
          pid=\${pid%/cwd}
          kill -TERM \"\$pid\" 2>/dev/null || true
          ;;
      esac
    done
  "
}

if [[ "${ACTION}" == "stop" ]]; then
  echo "=== Stopping EdgeDeck Mobile on device ==="
  stop_device_agent
  adb forward --remove "tcp:${PORT}" >/dev/null 2>&1 || true
  echo "EdgeDeck Mobile stopped on device."
  exit 0
fi

echo "=== [1/7] Checking toolchain (adb, node, npm, go, python3, dpkg-deb) ==="
for bin in adb node npm go; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "Error: '${bin}' not found in PATH." >&2
    exit 1
  fi
done

echo "=== [2/7] Inspecting connected Android device ==="
DEVICE_MODEL="$(adb shell -n getprop ro.product.model | tr -d '\r\n')"
DEVICE_ANDROID="$(adb shell -n getprop ro.build.version.release | tr -d '\r\n')"
DEVICE_ABI="$(adb shell -n uname -m | tr -d '\r\n')"
case "${DEVICE_ABI}" in
  x86_64|amd64) GOARCH_TARGET="amd64"; TERMUX_ARCH="x86_64" ;;
  aarch64|arm64) GOARCH_TARGET="arm64"; TERMUX_ARCH="aarch64" ;;
  armv7l|armv8l|arm) GOARCH_TARGET="arm"; TERMUX_ARCH="arm" ;;
  *)
    echo "Warning: Unrecognized device arch '${DEVICE_ABI}', defaulting to arm64"
    GOARCH_TARGET="arm64"
    TERMUX_ARCH="aarch64"
    ;;
esac
echo "Connected: ${DEVICE_MODEL} (Android ${DEVICE_ANDROID}, arch=${DEVICE_ABI} -> GOARCH=${GOARCH_TARGET})"

echo "=== [3/7] Building EdgeDeck dashboard & Go mobile agent (${GOARCH_TARGET}) ==="
"${SCRIPT_DIR}/agent/build.sh" "${GOARCH_TARGET}" >/dev/null

echo "=== [4/7] Provisioning Node.js, Python 3 (pip/numpy/pandas) & Git runtime on device ==="
if [[ "${SKIP_RUNTIME}" -eq 1 ]]; then
  echo "Skipping runtime provisioning (--skip-runtime)."
else
  RUNTIME_USR="${DEVICE_DIR}/runtime/usr"
  RUNTIME_OK=0
  if [[ "${REFRESH_RUNTIME}" -eq 0 ]]; then
    if adb shell -n "LD_LIBRARY_PATH='${RUNTIME_USR}/lib' PYTHONHOME='${RUNTIME_USR}' PATH='${RUNTIME_USR}/bin:'\"\$PATH\" '${RUNTIME_USR}/bin/node' -v >/dev/null 2>&1 && LD_LIBRARY_PATH='${RUNTIME_USR}/lib' PATH='${RUNTIME_USR}/bin:'\"\$PATH\" '${RUNTIME_USR}/bin/npm' -v >/dev/null 2>&1 && LD_LIBRARY_PATH='${RUNTIME_USR}/lib' PYTHONHOME='${RUNTIME_USR}' '${RUNTIME_USR}/bin/python3' -c 'import pip, numpy, pandas' >/dev/null 2>&1 && LD_LIBRARY_PATH='${RUNTIME_USR}/lib' '${RUNTIME_USR}/bin/git' --version >/dev/null 2>&1"; then
      RUNTIME_OK=1
    fi
  fi

  if [[ "${RUNTIME_OK}" -eq 1 ]]; then
    echo "On-device Node.js, Python (pip/numpy/pandas), and Git runtime already installed."
  else
    for bin in python3 dpkg-deb tar; do
      if ! command -v "${bin}" >/dev/null 2>&1; then
        echo "Error: '${bin}' is required on host to bundle Android Node.js/Python/Git runtimes." >&2
        exit 1
      fi
    done
    FORCE_FLAG=""
    if [[ "${REFRESH_RUNTIME}" -eq 1 ]]; then
      FORCE_FLAG="--force"
    fi
    python3 "${SCRIPT_DIR}/install-runtime.py" --arch "${TERMUX_ARCH}" --device-dir "${DEVICE_DIR}" --cache-dir "${SCRIPT_DIR}/.cache" ${FORCE_FLAG}
  fi
fi

echo "=== [5/7] Pushing EdgeDeck Mobile agent to ${DEVICE_DIR} ==="
adb shell -n "mkdir -p '${DEVICE_DIR}/apps' '${DEVICE_DIR}/tsnet' '${DEVICE_DIR}/tmp'"
stop_device_agent
sleep 0.2
adb push "${SCRIPT_DIR}/agent/dist-bin/edgedeck-mobile" "${DEVICE_DIR}/edgedeck-mobile" >/dev/null
adb shell -n "chmod +x '${DEVICE_DIR}/edgedeck-mobile'"

echo "=== [6/7] Configuring Bearer API key on device ==="
if [[ -n "${API_KEY_ARG}" ]]; then
  PAAS_API_KEY_VAL="$(adb shell -n "'${DEVICE_DIR}/edgedeck-mobile' --dir '${DEVICE_DIR}' --set-key '${API_KEY_ARG}'" | tr -d '\r\n')"
else
  PAAS_API_KEY_VAL="$(adb shell -n "'${DEVICE_DIR}/edgedeck-mobile' --dir '${DEVICE_DIR}' --print-key" | tr -d '\r\n')"
fi

echo "=== [7/7] Starting EdgeDeck Mobile (${MODE} mode) ==="
if [[ "${KEEP_ALIVE}" -eq 1 ]]; then
  adb shell -n "
    dumpsys deviceidle disable >/dev/null 2>&1 || true
    settings put global settings_enable_monitor_phantom_procs false >/dev/null 2>&1 || true
    device_config set_sync_disabled_for_tests persistent >/dev/null 2>&1 || true
    device_config put activity_manager max_phantom_processes 2147483647 >/dev/null 2>&1 || true
    settings put global wifi_sleep_policy 2 >/dev/null 2>&1 || true
  "
fi
adb shell -n ": > '${DEVICE_DIR}/agent.log'"

if [[ "${MODE}" == "tailscale" || "${MODE}" == "funnel" ]]; then
  EXTRA_FLAGS=""
  if [[ "${MODE}" == "funnel" ]]; then
    EXTRA_FLAGS="--funnel"
  fi

  if [[ -n "${TS_KEY}" ]]; then
    adb shell -n "EDGEDECK_HOSTNAME='${HOSTNAME_VAL}' TS_AUTHKEY='${TS_KEY}' setsid nohup '${DEVICE_DIR}/edgedeck-mobile' --dir '${DEVICE_DIR}' ${EXTRA_FLAGS} </dev/null >'${DEVICE_DIR}/agent.log' 2>&1 &"
  else
    adb shell -n "EDGEDECK_HOSTNAME='${HOSTNAME_VAL}' setsid nohup '${DEVICE_DIR}/edgedeck-mobile' --dir '${DEVICE_DIR}' ${EXTRA_FLAGS} </dev/null >'${DEVICE_DIR}/agent.log' 2>&1 &"
  fi

  PRINTED_LOGIN=0
  FINAL_URL=""
  MAX_WAIT=120
  for _ in $(seq 1 "${MAX_WAIT}"); do
    LOG_TEXT="$(adb shell -n "cat '${DEVICE_DIR}/agent.log' 2>/dev/null || true" | tr -d '\r')"

    READY_LINE="$(printf '%s\n' "${LOG_TEXT}" | grep -E 'EdgeDeck Mobile agent listening (publicly \(Funnel\)|via tsnet) on https://' | tail -n 1 || true)"
    if [[ -n "${READY_LINE}" ]]; then
      FINAL_URL="$(printf '%s' "${READY_LINE}" | grep -oE 'https://[^[:space:]]+' | head -n 1)"
      break
    fi

    if ! adb shell -n "pgrep -x edgedeck-mobile >/dev/null 2>&1 || pgrep -f '[/]data/local/tmp/edgedeck-mobile/edgedeck-mobile' >/dev/null 2>&1"; then
      echo "Error: edgedeck-mobile exited during Tailscale startup. Device log:" >&2
      printf '%s\n' "${LOG_TEXT}" >&2
      exit 1
    fi

    if [[ "${PRINTED_LOGIN}" -eq 0 ]]; then
      LOGIN_URL="$(printf '%s\n' "${LOG_TEXT}" | grep -oE 'https://login\.tailscale\.com/a/[^[:space:]]+' | head -n 1 || true)"
      if [[ -n "${LOGIN_URL}" ]]; then
        PRINTED_LOGIN=1
        echo ""
        echo "Tailscale approval required — open this URL once in your browser:"
        echo "  ${LOGIN_URL}"
        echo "Waiting for approval (tip: pass --ts-authkey tskey-auth-... next time for unattended setup)..."
      fi
    fi

    sleep 1
  done

  if [[ -z "${FINAL_URL}" ]]; then
    echo "Timed out waiting for Tailscale URL. Latest device log:" >&2
    adb shell -n "tail -n 20 '${DEVICE_DIR}/agent.log' 2>/dev/null || true" >&2
    exit 1
  fi

  SCOPE_LABEL="Private Tailnet HTTPS URL"
  if [[ "${MODE}" == "funnel" ]]; then
    SCOPE_LABEL="Public Internet HTTPS URL (Tailscale Funnel)"
  fi

  cat <<EOF

========================================================================
EdgeDeck Mobile is LIVE on ${DEVICE_MODEL} (${DEVICE_ABI})!

  ${SCOPE_LABEL}:
    ${FINAL_URL}/?mode=live

  Bearer API Key:  ${PAAS_API_KEY_VAL}

  First-time browser setup:
    1. Open ${FINAL_URL}/?mode=live
    2. Click "Live Server" (or Settings) -> paste the Bearer API Key above
    3. Click "Test Connection" -> "Save Configuration"

  You can unplug USB now — your phone serves the dashboard and apps directly.
  To stop anytime: ./mobile/setup-mobile.sh --stop
========================================================================
EOF
else
  adb shell -n "setsid nohup '${DEVICE_DIR}/edgedeck-mobile' --dir '${DEVICE_DIR}' --local=':${PORT}' </dev/null >'${DEVICE_DIR}/agent.log' 2>&1 &"
  sleep 0.5
  adb forward "tcp:${PORT}" "tcp:${PORT}" >/dev/null

  READY=0
  for _ in $(seq 1 20); do
    if command -v curl >/dev/null 2>&1; then
      if curl -m 2 -sf "http://127.0.0.1:${PORT}/_paas/healthz" >/dev/null 2>&1; then
        READY=1
        break
      fi
    else
      sleep 1
      READY=1
      break
    fi
    sleep 0.5
  done

  if [[ "${READY}" -ne 1 ]]; then
    echo "Error: Agent did not respond on http://127.0.0.1:${PORT}/_paas/healthz. Device log:" >&2
    adb shell -n "cat '${DEVICE_DIR}/agent.log' 2>/dev/null || true" >&2
    exit 1
  fi

  cat <<EOF

========================================================================
EdgeDeck Mobile is LIVE on ${DEVICE_MODEL} (${DEVICE_ABI})!

  Local USB URL:   http://127.0.0.1:${PORT}/?mode=live
  Bearer API Key:  ${PAAS_API_KEY_VAL}

  First-time browser setup:
    1. Open http://127.0.0.1:${PORT}/?mode=live
    2. Click "Live Server" (or Settings) -> paste the Bearer API Key above
    3. Click "Test Connection" -> "Save Configuration"

  To expose over Tailscale or public internet (no USB needed after setup):
    ./mobile/setup-mobile.sh --tailscale
    ./mobile/setup-mobile.sh --public --ts-authkey tskey-auth-...

  To stop anytime:
    ./mobile/setup-mobile.sh --stop
========================================================================
EOF
fi
