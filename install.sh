#!/usr/bin/env sh
# Remora 1-Line macOS / Linux Installer
# Usage: curl -fsSL https://raw.githubusercontent.com/XoreDev/Remora/master/install.sh | sh
set -eu

printf "\n  Remora v3.1 Installer\n  Private localhost AI bridge & Side Panel for your real browser (127.0.0.1)\n\n"

node_major() {
  if ! command -v node >/dev/null 2>&1; then
    echo 0
    return
  fi
  node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

MAJOR="$(node_major)"
if [ "$MAJOR" -lt 20 ]; then
  printf "Node.js 20+ is required (detected: v%s).\n" "$MAJOR"
  if command -v brew >/dev/null 2>&1; then
    printf "Installing Node.js via Homebrew...\n"
    brew install node
    MAJOR="$(node_major)"
  fi
  if [ "$MAJOR" -lt 20 ]; then
    printf "Please install Node.js 20+ from https://nodejs.org (macOS: brew install node) and re-run.\n" >&2
    exit 1
  fi
fi

printf "[1/2] Configuring your AI assistants with auto-updating remora-mcp@latest...\n"
npx -y remora-mcp@latest init

STORE_URL="https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg"
printf "\n[2/2] Install the Remora browser extension if you have not already:\n"
printf "  Chrome / Opera GX / Brave / Edge / Arc: %s\n" "$STORE_URL"
printf "  Firefox / Safari / Releases:            https://github.com/XoreDev/Remora/releases/latest\n"
printf "  Docs & Demos:                           https://xoredev.github.io/Remora/\n\n"
if command -v open >/dev/null 2>&1; then
  open "$STORE_URL" >/dev/null 2>&1 || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$STORE_URL" >/dev/null 2>&1 || true
fi
printf "Next: Click the Remora icon in your browser toolbar -> Get token -> approve the 6-digit code.\n"
