# Remora 1-Line Windows Installer (PowerShell)
# Usage: irm https://raw.githubusercontent.com/XoreDev/Remora/master/install.ps1 | iex
$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "  Remora v3.0 Installer" -ForegroundColor Red
Write-Host "  Private localhost AI bridge for your real browser (127.0.0.1)" -ForegroundColor DarkGray
Write-Host ""

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js 20+ is required. Install it from https://nodejs.org or run: winget install OpenJS.NodeJS.LTS" -ForegroundColor Yellow
  exit 1
}

$nodeVer = (node -v).TrimStart("v")
$major = [int]($nodeVer.Split(".")[0])
if ($major -lt 20) {
  Write-Host "Node.js $nodeVer detected; Remora requires Node.js 20+." -ForegroundColor Yellow
  exit 1
}

Write-Host "[1/2] Configuring your AI assistants (Claude Desktop, Cursor, Antigravity, Windsurf) with auto-updating remora-mcp@latest..."
npx -y remora-mcp@latest init
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host ""
Write-Host "[2/2] Install the Remora browser extension if you have not already:" -ForegroundColor Cyan
Write-Host "  Chrome / Opera GX / Brave / Edge / Arc: https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg"
Write-Host "  Firefox / Safari / Releases:            https://github.com/XoreDev/Remora/releases/latest"
Write-Host ""
Write-Host "Next: Click the Remora icon in your browser toolbar -> Get token -> approve the 6-digit code." -ForegroundColor Green
