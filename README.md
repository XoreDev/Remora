# Agent Bridge

Lets an AI agent (Claude Code or any MCP client) drive **your own browser** with your real profile and sign-ins.

```
MCP client ──stdio──▶ server/index.mjs (MCP) ──ws://127.0.0.1:17345──▶ extension (your browser)
```

| Browser | Build | Input drivers | Status |
|---|---|---|---|
| Chrome, Edge, Brave, Vivaldi, Opera / Opera GX, Arc | `extension/` (or `dist/chromium`) | `cdp` (trusted), `dom` | Tested (Opera GX, both drivers) |
| Firefox 128+ | `dist/firefox` | `dom` | Tested (Firefox 161) |
| Safari (macOS) | `dist/safari` + Xcode wrapper | `dom` | Page side tested in WebKit 27.2; extension itself needs a Mac |

Every tool works with every driver. `cdp` uses `chrome.debugger` for trusted input (`isTrusted === true`) and shows
the browser's "started debugging this browser" bar. `dom` sends page events and performs the default action itself
(focus, caret moves, typing, Enter submits, Tab moves focus, scrolling), so it works in any browser and shows no bar.
Its limits: events have `isTrusted === false` (a few sites ignore them), it can't open native dropdown lists or file
pickers (use `form_input` for `<select>`), it can't paste, and `javascript` fails on pages whose CSP blocks `eval`.
`auto` (default) picks `cdp` where it exists. Users can force one in the popup; each tool call can pass `driver`.

- The first MCP session to start becomes the **hub** and binds the port. Other sessions **relay** through it.
- The connection only listens on localhost and needs a 48-hex-char token (`~/.opera-bridge/token`). Connections that
  come from a web page are refused.

## Build

`node build/build.mjs` writes `dist/chromium`, `dist/firefox`, `dist/safari` (or name one target).

## One-time setup

1. `cd server; pnpm install`.
2. Load the extension:
   - Chromium browsers: extensions page → Developer mode → **Load unpacked** → `extension` (or `dist/chromium`).
   - Firefox: `about:debugging` → This Firefox → **Load Temporary Add-on** → `dist/firefox/manifest.json`.
     Then open the popup and press **Allow access to all sites**.
   - Safari: on a Mac, `xcrun safari-web-extension-converter dist/safari --macos-only`, build the app in Xcode,
     then Safari → Settings → Advanced → show Develop menu → Develop → **Allow Unsigned Extensions**.
3. Copy the token: `Get-Content ~/.opera-bridge/token | Set-Clipboard`
4. Click the extension's toolbar icon, paste the token, then **Save**.
5. Register the MCP server with your client (Claude Code: in `~/.claude.json`) and restart it.

## Always-on mode

`node server/index.mjs --daemon` runs just the hub (no MCP) and logs to `~/.opera-bridge/daemon.log`.
MCP sessions relay through it, so the browser stays connected while sessions start and stop.

The popup's **Disconnect** button drops the connection, releases any debugger attachments, and stays off (even across
restarts) until you press **Connect**.

## Tools

`status`, `tabs_list`, `tabs_create`, `tabs_close`, `tabs_select`, `navigate` (url / back / forward), `get_page_text`,
`read_page` (`[ref_N]` lines), `find`, `screenshot` (image px == CSS px), `click` (ref or x/y, modifiers,
double/triple), `hover`, `type`, `key` (`"ctrl+a Backspace"`), `scroll`, `form_input`, `javascript`,
`console_messages`, `wait`.

## Limits

- Browser-internal pages (`chrome://`, `about:`, extension stores) can't be controlled.
- `read_page` covers the top frame only (no iframes yet).
- No network-request capture yet.

## Test

`cd server; node test/e2e.mjs` starts a throwaway Opera GX profile with the extension loaded, on test port 17399, and
runs every tool end-to-end twice: once with `cdp`, once with `dom` (the Firefox/Safari path).

`$env:FIREFOX_EXE = "<path to firefox.exe>"; node test/e2e-firefox.mjs` does the same in a throwaway Firefox profile: it builds
`dist/firefox`, installs it as a temporary add-on through Firefox's WebDriver BiDi, and runs the same suite.

`$env:PLAYWRIGHT_CORE = "<playwright-core folder>"; node test/e2e-webkit.mjs` runs the same suite against WebKit
(Safari's engine) on Windows or Linux. It uses the extension's real page code but stands in for Safari's extension
runtime, so manifest, permissions, the localhost WebSocket and tab capture still need a real Safari on a Mac.
