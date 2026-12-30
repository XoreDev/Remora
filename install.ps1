# Remora 1-Line Windows Installer (PowerShell)
# Usage: irm https://raw.githubusercontent.com/XoreDev/Remora/master/install.ps1 | iex
$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "  Remora v3.1 Installer" -ForegroundColor Red
Write-Host "  Private localhost AI bridge & Side Panel for your real browser (127.0.0.1)" -ForegroundColor DarkGray
Write-Host ""

function Get-NodeMajor {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return 0 }
  try { return [int]((node -v).TrimStart("v").Split(".")[0]) } catch { return 0 }
}

$major = Get-NodeMajor
if ($major -lt 20) {
  Write-Host "Node.js 20+ is required (detected: v$major)." -ForegroundColor Yellow
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    $ans = Read-Host "Install Node.js LTS automatically via winget now? [Y/n]"
    if ($ans -eq "" -or $ans -match "^[Yy]") {
      winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
      $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
      $major = Get-NodeMajor
    }
  }
  if ($major -lt 20) {
    Write-Host "Please install Node.js 20+ from https://nodejs.org, reopen PowerShell, and re-run this installer." -ForegroundColor Yellow
    exit 1
  }
}

Write-Host "[1/2] Configuring your AI assistants (Claude Desktop, Cursor, Antigravity, Windsurf) with auto-updating remora-mcp@latest..."
npx -y remora-mcp@latest init
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$storeUrl = "https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg"
Write-Host ""
Write-Host "[2/2] Install the Remora browser extension if you have not already:" -ForegroundColor Cyan
Write-Host "  Chrome / Opera GX / Brave / Edge / Arc: $storeUrl"
Write-Host "  Firefox / Safari / Releases:            https://github.com/XoreDev/Remora/releases/latest"
Write-Host "  Docs & Demos:                           https://xoredev.github.io/Remora/"
Write-Host ""
try {
  $open = Read-Host "Open the Chrome Web Store page now? [Y/n]"
  if ($open -eq "" -or $open -match "^[Yy]") { Start-Process $storeUrl }
} catch {}
Write-Host "Next: Click the Remora icon in your browser toolbar -> Get token -> approve the 6-digit code." -ForegroundColor Green
