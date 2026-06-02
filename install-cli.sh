#!/bin/bash
set -e

echo "AlertD MCP CLI Installer"
echo "========================"

REPO="alert-d/alertd-claude"
BIN_NAME="alertd"
ASSET_PREFIX="alertd-mcp"
INSTALL_DIR="${ALERTD_INSTALL_DIR:-/usr/local/bin}"

# --- Detect OS ---
case "$(uname -s)" in
  Linux*)  OS="linux" ;;
  Darwin*) OS="macos" ;;
  MINGW*|MSYS*|CYGWIN*) OS="windows" ;;
  *) echo "Error: unsupported OS '$(uname -s)'" >&2; exit 1 ;;
esac

# --- Detect architecture ---
case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Error: unsupported architecture '$(uname -m)'" >&2; exit 1 ;;
esac

# Windows only ships an x64 build
if [ "$OS" = "windows" ]; then
  ASSET="${ASSET_PREFIX}-windows-x64.exe"
else
  ASSET="${ASSET_PREFIX}-${OS}-${ARCH}"
fi

# --- Resolve release tag (default: latest) ---
TAG="${ALERTD_VERSION:-latest}"
if [ "$TAG" = "latest" ]; then
  DOWNLOAD_URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
else
  DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${TAG}/${ASSET}"
fi

echo "Platform : ${OS}-${ARCH}"
echo "Asset    : ${ASSET}"
echo "Release  : ${TAG}"
echo "Install  : ${INSTALL_DIR}/${BIN_NAME}"
echo ""

# --- Ask for permission before installing ---
# Read from the terminal even when the script is piped via `curl | sh`.
if [ -z "$ALERTD_YES" ]; then
  if [ -r /dev/tty ]; then
    printf "Proceed with installation? [y/N] "
    read -r REPLY < /dev/tty
  else
    printf "Proceed with installation? [y/N] "
    read -r REPLY
  fi
  case "$REPLY" in
    [yY]|[yY][eE][sS]) ;;
    *) echo "Aborted."; exit 1 ;;
  esac
fi

echo "Downloading from ${DOWNLOAD_URL} ..."

TMP_FILE="$(mktemp)"
trap 'rm -f "$TMP_FILE"' EXIT

if ! curl -fSL -H 'Cache-Control: no-cache' "$DOWNLOAD_URL" -o "$TMP_FILE"; then
  echo "Error: download failed. Check that release '${TAG}' has asset '${ASSET}'." >&2
  exit 1
fi

chmod +x "$TMP_FILE"

# --- Install ---
DEST="${INSTALL_DIR}/${BIN_NAME}"
echo "Installing to ${DEST} ..."

if [ -w "$INSTALL_DIR" ] || mkdir -p "$INSTALL_DIR" 2>/dev/null && [ -w "$INSTALL_DIR" ]; then
  mv "$TMP_FILE" "$DEST"
else
  echo "Elevated permissions needed to write to ${INSTALL_DIR}."
  sudo mv "$TMP_FILE" "$DEST"
fi
trap - EXIT

# --- macOS: remove quarantine attribute ---
if [ "$OS" = "macos" ]; then
  echo "Removing macOS quarantine attribute..."
  xattr -d com.apple.quarantine "$DEST" 2>/dev/null || true
fi

echo ""
echo "Done! Installed ${BIN_NAME} to ${DEST}"

echo ""
echo "Authenticating — this will open your browser..."
"$DEST" login || echo "Login skipped or failed. Run '${BIN_NAME} login' anytime to authenticate."

echo ""
echo "Usage:"
"$DEST" --help
