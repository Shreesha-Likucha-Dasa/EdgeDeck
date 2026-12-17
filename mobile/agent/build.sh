#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
OUT_DIR="${SCRIPT_DIR}/dist-bin"
OUT_BIN="${OUT_DIR}/edgedeck-mobile"

export PATH="${HOME}/.local/bin:/usr/local/go/bin:${PATH}"

echo "[1/4] Building EdgeDeck React dashboard..."
cd "${REPO_ROOT}"
if [[ ! -d "${REPO_ROOT}/node_modules" ]]; then
  npm install --legacy-peer-deps
fi
npm run build

echo "[2/4] Copying dist/ into mobile/agent/web/ for //go:embed..."
rm -rf "${SCRIPT_DIR}/web"
mkdir -p "${SCRIPT_DIR}/web"
cp -R "${REPO_ROOT}/dist/." "${SCRIPT_DIR}/web/"

TARGET_ARCH="${1:-${GOARCH:-}}"
if [[ -z "${TARGET_ARCH}" ]]; then
  if command -v adb >/dev/null 2>&1 && adb get-state >/dev/null 2>&1; then
    DEVICE_ABI="$(adb shell uname -m 2>/dev/null | tr -d '\r\n' || true)"
    case "${DEVICE_ABI}" in
      x86_64|amd64) TARGET_ARCH="amd64" ;;
      aarch64|arm64) TARGET_ARCH="arm64" ;;
    esac
  fi
fi
TARGET_ARCH="${TARGET_ARCH:-arm64}"

echo "[3/4] Cross-compiling static linux/${TARGET_ARCH} binary..."
cd "${SCRIPT_DIR}"
mkdir -p "${OUT_DIR}"
go mod tidy
CGO_ENABLED=0 GOOS=linux GOARCH="${TARGET_ARCH}" go build -ldflags="-s -w" -o "${OUT_BIN}" .

echo "[4/4] Build complete: ${OUT_BIN}"
ls -lh "${OUT_BIN}"
