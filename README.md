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

## Looks native in every browser

The popup themes itself after the browser it runs in: Opera GX, Opera, Chrome, Edge, Brave, Firefox and Safari each
get their own colors, in light and dark (following the browser's mode; Opera GX is dark only). Vivaldi and Arc look
like plain Chromium to extensions, so they get a neutral theme. Any theme can be picked in Settings → Theme.

![Popup themes](docs/themes.png)

## Everything stays on your computer

The bridge only listens on `127.0.0.1` (your own machine); nothing is sent to any server, ours included. Two keys,
both generated on first run and stored only in `~/.opera-bridge/`:

| Key | File | Who uses it | What it allows |
|---|---|---|---|
| Full token | `token` | Your AI tools (MCP clients) | Sending commands to the browser |
| Extension key | `extension-token` | The browser extension | Receiving commands, nothing else |

**Get token** in the extension popup asks the bridge for the extension key over that same localhost connection.
The bridge only answers browser extensions: browsers attach the extension's identity (its `chrome-extension://` or
`moz-extension://` origin) to the request, web pages are refused outright, and the answer is the extension key only.
So even another extension that pressed the same button couldn't drive your browser with it. Every pairing is
recorded in `~/.opera-bridge/paired.json` and shown by the `status` tool. To reset everything, delete the folder.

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
3. Register the MCP server with your client (Claude Code: in `~/.claude.json`) and start it, so the bridge is running.
4. Click the extension's toolbar icon and press **Get token**. It connects right away (the popup shows **Connected**).
   No terminal needed. If you'd rather paste it by hand, the popup's Settings shows the copy command for your OS.

## Always-on mode

`node server/index.mjs --daemon` runs just the hub (no MCP) and logs to `~/.opera-bridge/daemon.log`.
MCP sessions relay through it, so the browser stays connected while sessions start and stop.

The popup's **Disconnect** button drops the connection and releases any debugger attachments. It stays off until you
press **Connect** or, with **Connect automatically when the browser opens** checked (the default), until the browser
is next opened. Uncheck that option to have the browser always start disconnected.

## Tools

`status`, `tabs` (list with a filter, create, close, select), `navigate` (url / back / forward), `read_page`
(`[N]` refs; viewport by default, `scope:"page"` for everything, `diff:true` for changes only), `find`,
`get_page_text` (paged with `offset`, `from:"end"` for the newest part of a chat), `screenshot` (1024 px wide by
default, `ref` for one element), `click`, `hover`, `type` (`ref` + `submit:true` focuses, types and sends in one
call), `key` (`"ctrl+a Backspace"`), `scroll`, `form_input`, `javascript`, `console_messages`, `wait` (seconds;
until text / selector / URL; or `change:true`: until new text appears, such as a reply, and return it), `batch`
(several steps in one call).

Refs survive sites that recycle elements (chat lists, feeds): an action checks the ref still shows what it did when
it was found, follows it if it moved, and refuses rather than clicking the wrong thing.

## Built to be light on tokens

Everything a tool returns ends up in the AI's context, so the bridge is designed to say as little as possible:

- **Actions report what changed** (new or changed elements with their refs, new text such as toasts and errors,
  navigation, new tabs, focus), so the AI can check a result without a screenshot.
- **Screenshots** are 1024 px wide by default (coordinates read off them still click the right spot), can be cropped
  to one element, and an identical image isn't sent twice.
- **`read_page` lists what's on screen**, with short refs and paths instead of full URLs; `find` searches the rest.
- **Tool definitions are hand-written and short**, because they're re-sent with every message.

`node test/bench.mjs` measures a fixed session (busy page, 25 tabs, a small app) through the real extension:

| | Before | After |
|---|---:|---:|
| Tool definitions, per message | 2,662 | 1,260 |
| Tab list (25 tabs) | 2,041 | 456 |
| `read_page` on a busy page | 2,758 | 1,514 |
| `get_page_text` (first page) | 2,455 | 1,527 |
| Screenshot | 1,905 | 852 |
| Click, then check the result | 1,817 (needs a screenshot) | 39 |
| **Whole session, incl. definitions** | **51,078** | **23,672** |

`node test/scenario.mjs` times a real task, "go to Mayusi and reply", in a messenger that recycles its list like
Snapchat's and shows "typing…" before answering: find the tab, find the person, open the chat, send, wait for the
reply, answer again. **8 calls, about 0.5 s of tool time** (plus the 2 s the other side takes to answer) and
**about 190 tokens** of results, with either input method.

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
