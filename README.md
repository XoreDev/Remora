# GX Agent Bridge

Lets Claude Code drive **Opera GX** with your real profile and sign-ins, with no Chrome needed.

```
Claude Code ──stdio──▶ server/index.mjs (MCP "opera-gx") ──ws://127.0.0.1:17345──▶ extension (Opera GX)
```

- The first Claude session to start becomes the **hub** and binds the port. Other sessions **relay** through it, and if the hub's session exits, one of them takes the port over.
- The connection only listens on localhost and needs a 48-hex-char token (stored in `~/.opera-bridge/token`). Connections that come from a web page are refused.
- Clicks, typing, screenshots and JS go through `chrome.debugger` (CDP), so Opera shows a "started debugging this browser" bar while Claude is attached. That bar is your visible sign that Claude is in control.

## One-time setup

1. `cd server; pnpm install` (already done).
2. Opera GX → `opera://extensions` → turn on **Developer mode** → **Load unpacked** → pick the `extension` folder.
3. Copy the token: `Get-Content ~/.opera-bridge/token | Set-Clipboard`
4. Click the extension's toolbar icon, paste the token, then **Save**.
5. Restart Claude Code (or start a new session). The `opera-gx` MCP server is registered in `~/.claude.json`.
   The popup shows **Connected** and the badge says **ON** whenever a Claude session is running.

## Always-on mode

`node server/index.mjs --daemon` runs just the hub (no MCP) and logs to `~/.opera-bridge/daemon.log`. It starts at login
through `Startup\GX Agent Bridge.vbs` (delete that file to turn off autostart). Claude sessions relay through it, so Opera
stays connected while sessions start and stop.

The popup's **Disconnect** button drops the connection, releases any tabs Claude is attached to, and stays off
(even across Opera restarts) until you press **Connect**. While the bridge isn't running, the popup shows
"Waiting for bridge" and retries quietly with backoff (up to every 15s).

## Tools (`mcp__opera-gx__*`)

`status`, `tabs_list`, `tabs_create`, `tabs_close`, `tabs_select`, `navigate` (url / back / forward), `get_page_text`,
`read_page` (`[ref_N]` lines), `find`, `screenshot` (image px == CSS px), `click` (ref or x/y, modifiers, double/triple),
`hover`, `type`, `key` (`"ctrl+a Backspace"`), `scroll`, `form_input`, `javascript`, `console_messages`, `wait`.

## Limits

- `opera://`, `chrome://` and extension-store pages can't be controlled. That's a Chromium rule.
- `read_page` covers the top frame only (no iframes yet).
- No network-request capture yet.

## Test

`cd server; node test/e2e.mjs` starts a throwaway Opera GX profile with the extension loaded, on test port 17399, and runs every tool end-to-end.
