#!/usr/bin/env sh
# Remora 1-Line macOS / Linux Installer
# Usage: curl -fsSL https://raw.githubusercontent.com/XoreDev/Remora/master/install.sh | sh
set -eu

printf "\n  Remora v3.0 Installer\n  Private localhost AI bridge for your real browser (127.0.0.1)\n\n"

if ! command -v node >/dev/null 2>&1; then
  printf "Node.js 20+ is required. Install from https://nodejs.org (macOS: brew install node).\n" >&2
  exit 1
fi

MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 20 ]; then
  printf "Node.js %s detected; Remora requires Node.js 20+.\n" "$(node -v)" >&2
  exit 1
fi

printf "[1/2] Configuring your AI assistants with auto-updating remora-mcp@latest...\n"
npx -y remora-mcp@latest init

printf "\n[2/2] Install the Remora browser extension if you have not already:\n"
printf "  Chrome / Opera GX / Brave / Edge / Arc: https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg\n"
printf "  Firefox / Safari / Releases:            https://github.com/XoreDev/Remora/releases/latest\n\n"
printf "Next: Click the Remora icon in your browser toolbar -> Get token -> approve the 6-digit code.\n"
