# Remora

*Your AI rides along in your real browser.*

[Docs & Demos](https://xoredev.github.io/Remora/) · [Chrome Web Store](https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg) · [npm (`remora-mcp`)](https://www.npmjs.com/package/remora-mcp) · [Changelog](CHANGELOG.md) · [Releases](https://github.com/XoreDev/Remora/releases) · [Security](SECURITY.md) · [Privacy](PRIVACY.md) · [MIT License](LICENSE)

Like a remora riding with a shark, Remora lets your AI assistant work inside the browser you already use, with your existing tabs, logins, bookmarks, extensions, and local files, over a private, paired `127.0.0.1` connection.

```
Side Panel / MCP client ──▶ npx remora-mcp (Node + Rust napi-rs) ──ws://127.0.0.1:17345──▶ extension (your browser)
```

> **Latest: v3.1.0 (Side Panel v2, Voice Mic, Target Lens Thumbnails, 7/7 Hard-DOM E2E & Live Docs Site):** Side Panel now includes browser-matched theming (9 themes), voice mic dictation, visual element thumbnail chips on Target Lens (`Alt+Shift+E`), live step timeline pills, inline Action Shield approvals, and 1-click starter prompts. Verified **7/7** on a real multi-origin Hard-DOM browser benchmark (`6.9 s` total) alongside **234-token `nano` MCP** (`-93%`), Rust `-95%` diff-crop vision, W3C WebMCP auto-discovery, and 0-token Rust watchers. See [CHANGELOG.md](CHANGELOG.md).

## See It in Action

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/demos/demo-overlay-lens.gif" alt="Remora Live Visual Overlay and Target Lens">
      <p><b>Live Visual Overlay + Target Lens (Alt+Shift+E):</b> Crimson focus frame &amp; gliding cursor (auto-masked from screenshots) plus hover-to-pick element lens with parent widening and thumbnail chip.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/demos/demo-sidepanel.gif" alt="Remora Side Panel v2 local CLI chat">
      <p><b>In-Browser Side Panel v2 (Zero API Keys):</b> Runs on Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode, or local Ollama with voice mic, live step pills, and 0-token Watchers.</p>
    </td>
  </tr>
</table>

## Measured Benchmarks (Reproducible)

<p align="center">
  <img src="docs/benchmarks/remora-v3-bench.svg" alt="Remora v3.1 Measured Token, Rust Native and 7/7 Hard-DOM E2E Benchmarks" width="790">
</p>

Run `node bench/hard-dom-e2e.mjs` (live 7-task multi-origin browser suite: nested Shadow DOM, true cross-origin iframe, Rust canvas grid + RGB probe, drag reorder + modal isolation, 500-row virtualized list in 1 call, row disambiguation + grep + ad folding, and W3C WebMCP + passive human-check detection) and `node bench/hard-suite.mjs` on your own machine to reproduce every number.

## What You Can Use Remora For

Because Remora runs inside your real browser with native file uploads, compact DOM understanding, Site Memory, and instant human takeover (`Alt+Shift+P`), it shines on everyday tasks that need your actual accounts, files, or live judgment:

- **Selling & listing items (Facebook Marketplace, eBay, Craigslist, Depop):** Point your AI at a local folder of photos and rough notes. Remora uploads the images straight from your computer, fills out titles, descriptions, categories, condition, and pricing across multiple listings, and stops before publishing so you can review and click **Post**.
- **Live web-app debugging & QA:** Developing on `localhost` or staging? Turn on opt-in **Record this tab** in Remora's popup so your AI can reproduce flows in your actual browser, inspect console errors and failed network calls (with response bodies if enabled), and verify UI fixes in real time.
- **Multi-tab product, travel & vendor research:** Ask your AI to compare specs, prices, flights, apartments, or suppliers across 5-10 tabs, even on sites where you're already signed in. Remora opens them neatly inside a `"Remora"` tab group, extracts the exact details, and gives you a clean comparison table.
- **Forms, admin portals & cloud dashboards:** Knock out repetitive multi-step forms, expense reports, CMS updates, store listings, or dashboard configurations using your existing SSO session. Hit **`Alt+Shift+P`** (or **Pause**) anytime to step in for 2FA, payment, or final approval, then press **Resume**.
- **Creator & project workspace chores:** Upload media and thumbnails, fill metadata/release descriptions, organize bookmarks, triage GitHub issues, or update Notion, Linear, and Jira boards, using multi-step **batched actions** and **Site Memory** to speed up sites you visit often.
- **Safe read-only help on sensitive pages:** Turn on **Share only this tab** (5–60 min, read-only) when you want your AI to analyze a report, analytics dashboard, or complex document while every click, keystroke, upload, and other tab stays completely blocked.

### Example Prompts You Can Try Right Away

```text
"Draft a Facebook Marketplace listing using the photos in ~/Desktop/bike-photos: 2024 mountain bike, barely ridden, $650 OBO, local pickup. Fill everything out and pause before clicking Publish so I can review it."
```

```text
"Open these 5 monitor links in a Remora tab group, pull panel type, refresh rate, brightness, USB-C wattage, and current price from each page, and build me a ranked comparison table."
```

```text
"I turned on Record this tab on localhost:3000. Click through the checkout flow, grab any console errors or 4xx/5xx network responses, and tell me what broke."
```

```text
"I shared only this tab (read-only). Read the billing table on screen and flag any unexpected charges compared to last month."
```

## Quick Setup (30 Seconds: Chrome Web Store + `npx remora-mcp`)

**Chrome Web Store:** [Install Remora on Chrome Web Store](https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg) *(works in Chrome, Opera GX, Brave, Edge, Arc, Vivaldi)*

1. **Install the extension** from the [Chrome Web Store](https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg) and pin **Remora** to your toolbar.
2. **Add the Remora MCP server (one command, no `git clone` needed):**
   - **Windows PowerShell 1-line installer:**
     ```powershell
     irm https://raw.githubusercontent.com/XoreDev/Remora/master/install.ps1 | iex
     ```
   - **macOS / Linux 1-line installer:**
     ```bash
     curl -fsSL https://raw.githubusercontent.com/XoreDev/Remora/master/install.sh | sh
     ```
   - **Or directly via `npx` (auto-updates on restart):**
     ```bash
     npx -y remora-mcp@latest init
     ```
   - **Claude Code:**
     ```bash
     claude mcp add remora --scope user -- npx -y remora-mcp@latest
     ```
   - **Manual `mcpServers` JSON (any MCP client):**
     ```json
     "remora": { "command": "npx", "args": ["-y", "remora-mcp@latest"] }
     ```
3. **Pair in one click:** click the Remora icon in your toolbar → press **Get token** → approve the 6-digit code:
   ```bash
   npx -y remora-mcp@latest pair approve <code>
   ```
   *(Or just read the 6-digit code to your AI assistant and it approves it for you.)*

## Manual Install (Without Chrome Web Store)

Prefer to install unpacked from source (or use Firefox / Safari)?

1. **Clone or download Remora** into a folder you'll keep (e.g. `Documents/Remora`):
   ```bash
   git clone https://github.com/XoreDev/Remora.git
   cd Remora/server
   npm install
   ```
   *(Or download `remora-2.0.0.zip` from [Releases](https://github.com/XoreDev/Remora/releases) and extract it.)*
2. **Load the extension in your browser:**
   - **Chrome / Opera GX / Brave / Edge / Vivaldi / Arc:** open `chrome://extensions` (or `opera://extensions`), turn on **Developer mode**, click **Load unpacked**, and select the `Remora/extension` folder. Pin **Remora** to your toolbar.
   - **Firefox / Safari:** see the full step-by-step guide in [docs/manual-setup.md](docs/manual-setup.md).
3. **Connect your AI app (MCP):**
   - **Claude Code:** `claude mcp add remora --scope user -- node <path-to-Remora>/server/index.mjs`
   - **Cursor / Claude Desktop / other MCP apps:** add to `mcpServers`:
     ```json
     "remora": { "command": "node", "args": ["<path-to-Remora>/server/index.mjs"] }
     ```
   - **Start always-on bridge (optional):** `node setup/daemon.mjs start`
4. **Pair:** click the Remora icon → **Get token** → approve the 6-digit code with:
   ```bash
   node setup/pair.mjs approve <code>
   ```
5. **Verify:** run `node setup/check.mjs`.

*(Or just clone/download the repo and tell your AI `"set up Remora using SETUP.md"`, and it handles steps 1-5 for you.)*

## Why Remora

Remora is built from the ground up for **interactive human + AI collaboration inside the browser you already use**:

- **Your real browser & sessions:** Works directly inside Chrome, Opera GX, Brave, Edge, Vivaldi, Arc, Firefox, and macOS Safari (`Remora.app`), reusing the logins, tabs, extensions, and local files you already have open.
- **Fast & light on tokens:** Compact `[N]` refs with landmark nav folding, dialog-first modal isolation, anonymous icon-button collapsing, server-side `diff:"auto"`, spill-to-disk for huge payloads, `REMORA_TOOLSET=core` (-48% session tokens), SIMD WebP `screenshot({ diff:"crop" })` (-95% vision tokens on localized UI changes), `screenshot({ ocr:true })` (~15 ms zero-model local OCR), 1-turn `batch`, parallel multi-tab `extract(urls[])`, Site Memory, and **Record-Me-Once -> 0-token workflows**.
- **Safety & human control built in:** Localhost-only `127.0.0.1` pairing with 6-digit approval, instant Pause (`Alt+Shift+P`), timed read-only 1-tab Share, `ask_user` in-tab handoff banner, Sensitive Action Shield, **Prompt Injection Guard**, **Domain Blocklist**, opt-in **Native OS Fallback** (off by default, interactive Yes/No prompt on blocked pages, browser-window scoped, password managers hard-blocked), automatic password/OTP/card redaction, and a Value-Free Activity Log.
- **Audio, Documents & DevTools included:** Instant captions + `<300 ms` voice-note capture with local NVIDIA CUDA / Apple Silicon Metal (`mlx-whisper`) transcription, `devtools` Core Web Vitals / WCAG accessibility audit / device & dark-mode emulation, full-page & pixel-diff screenshots, authenticated PDF extraction, and local Downloads tracking.
- **Works with any AI or terminal:** Install in one command via `npx -y remora-mcp` for Claude Code, Claude Desktop, Cursor, Antigravity, Codex, Windsurf, or drive it directly from the `remora` CLI.

## Browser Support & Drivers

| Browser | Build | Input drivers | Status |
|---|---|---|---|
| Chrome, Edge, Brave, Vivaldi, Opera / Opera GX, Arc | `extension/` (or `dist/chromium`) | `cdp` (trusted), `dom` | Tested (Opera GX, both drivers) |
| Firefox 140+ | `dist/firefox` | `dom` | Tested (Firefox 140+) |
| Safari (macOS) | `dist/safari` + Universal `Remora.app` (same Remora version via `build/safari-xcode.mjs --build`) | `dom` | Verified in Apple Silicon CI (WebKit E2E + Xcode Universal build + entitlements) |

Every tool works with every driver. `cdp` uses `chrome.debugger` for trusted input (`isTrusted === true`) and shows
the browser's "started debugging this browser" bar. `dom` sends page events and performs the default action itself
(focus, caret moves, typing, Enter submits, Tab moves focus, scrolling), so it works in any browser and shows no bar.
Its limits: events have `isTrusted === false` (a few sites ignore them), it can't open native dropdown lists or file
pickers (use `form_input` for `<select>`), it can't paste, and `javascript` fails on pages whose CSP blocks `eval`.
`auto` (default) picks `cdp` for the tab you're looking at and `dom` for background tabs and minimized windows, where
debugger input waits on rendering that doesn't happen. Users can force one in the popup; each tool call can pass
`driver`.

- The first MCP session to start becomes the **hub** and binds the port. Other sessions **relay** through it.

## Looks native in every browser

The popup themes itself after the browser it runs in: Opera GX, Opera, Chrome, Edge, Brave, Firefox and Safari each
get their own colors, in light and dark (following the browser's mode; Opera GX is dark only). Vivaldi and Arc look
like plain Chromium to extensions, so they get a neutral theme. Any theme can be picked in Settings → Theme.

![Popup themes](docs/themes.png)

## Everything stays on your computer

The bridge only listens on `127.0.0.1` (your own machine); nothing is sent to any server, ours included. Two keys,
both generated on first run and stored only in `~/.remora/`:

| Key | File | Who uses it | What it allows |
|---|---|---|---|
| Full token | `token` | Your AI tools (MCP clients) | Sending commands to the browser |
| Extension key | `extension-token` | The browser extension | Receiving commands, nothing else |

**Get token** in the extension popup asks the bridge for the extension key over that same localhost connection.
The bridge only answers browser extensions: browsers attach the extension's identity (its `chrome-extension://` or
`moz-extension://` origin) to the request, and web pages are refused outright.

Every extension that asks, the very first one included (it could be another extension in your browser, not Remora),
gets a 6-digit code instead of the key, shown in Remora's popup, and waits until you approve it on your computer:
`node setup/pair.mjs approve <code>`, or read the code to your AI agent, which runs that for you. The extension key
only works from an approved extension, so a copied key is useless elsewhere. `node setup/pair.mjs` lists approved,
denied and waiting extensions; `forget <origin>` removes one and cuts it off. Approvals live in
`~/.remora/paired.json`, written atomically. If that file is ever damaged, Remora doesn't treat it as empty (that
would trust the next extension that asks): it refuses pairing and says how to fix it. Approvals from earlier versions
keep working.
To reset everything, delete the folder. See also [PRIVACY.md](PRIVACY.md) and [CHANGELOG.md](CHANGELOG.md).

## Build

`node build/build.mjs` writes `dist/chromium`, `dist/firefox`, `dist/safari` (or name one target).
`node build/package.mjs` makes the release zip: see [docs/releasing.md](docs/releasing.md).

## Setup

- **Chrome Web Store + Your AI (fastest):** install from the [Chrome Web Store](https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg), then paste the prompt in [Quick Setup](#quick-setup-60-seconds--chrome-web-store--your-ai) above into your AI assistant.
- **Manual / unpacked install:** follow [Manual Install](#manual-install-without-chrome-web-store) above, or [docs/manual-setup.md](docs/manual-setup.md) for detailed Windows / macOS / Linux / Firefox / Safari instructions.
- **Check it:** `node setup/check.mjs` checks bridge, pairing, connection, site access and what the browser can do,
  each with one fix, then clicks and reads a local demo page the bridge serves (in a background tab it closes;
  `--no-demo` skips it).
- **Update it:** `node setup/update.mjs` updates the local connector and applies any staged browser extension update without touching `~/.remora` keys.

## Always-on mode

`node server/index.mjs --daemon` runs just the hub (no MCP) and logs to `~/.remora/daemon.log`.
MCP sessions relay through it, so the browser stays connected while sessions start and stop.
`node server/index.mjs --reload-extension` reloads the browser extension through the bridge after an update.

The popup's **Disconnect** button drops the connection and releases any debugger attachments. It stays off until you
press **Connect** or, with **Connect automatically when the browser opens** checked (the default), until the browser
is next opened. Uncheck that option to have the browser always start disconnected.

## Tools

28 compact tools (~1,420 tokens total):

- **Core Navigation & Reading:** `status`, `tabs` (`list`, `create`, `close`, `select`, `keep`, `close_mine`), `navigate` (`url` / `back` / `forward`), `read_page` (compact `[N]` refs with nav folding, duplicate-button disambiguation, `scope:"page"`, `diff:true`), `find`, `get_page_text` (`from:"end"` for chats), `extract` (`products`, `table`, `article`, `chat`, `links`, `forms`, `pdf` for authenticated PDFs, plus `urls:[]` for **parallel multi-tab extraction**).
- **Vision & Interaction:** `screenshot` (896 px default, `annotate:true` Set-of-Marks `[N]` badges, `fullPage:true`, `diff:true` pixel-change detector, `ref` element crop), `click`, `hover`, `type` (`ref`/`target`, `clear`, `submit`, `waitReply`, `autoTyping`, `autoListen`), `typing` (live typing-indicator pulse), `key`, `scroll`, `form_input`, `drag`, `upload` (local files, up to 25 MB), `javascript`, `page_tool` (WebMCP discovery & calls).
- **Human Handoff & Safety:** `ask_user` (in-tab Shadow-DOM handoff card for login/2FA/CAPTCHA/review), **Prompt Injection Firewall** (strips stealth-hidden 0-opacity/1px traps + 1-shot Shield gate on flagged pages), **Domain Blocklist** (never-touch sites in popup Settings), **Sensitive Action Shield**, **Pause** (`Alt+Shift+P`), **Share only this tab** (read-only), and **Value-Free Activity Log**.
- **DevTools & QA:** `devtools` (`perf` Core Web Vitals + CDP metrics, `a11y` WCAG contrast/label/alt audit with `[N]` refs, `emulate` mobile/dark-mode/reduced-motion/3G/offline, `reset`), `console_messages`, `network` (opt-in per-tab recording).
- **Audio v2, Workflows & Speed:** `listen` (5 ms instant captions, `<300 ms` Engine A voice-note grabber, live tab audio with local CUDA / Apple Silicon `mlx-whisper` Metal GPU / Cloud STT), `wait` (`seconds`, text/selector/URL, `change:true`, or `download:true` local Downloads watcher), `batch` (1-turn chains + `parallel:true` multi-tab reads), `workflow` (0-token local macro replay + popup **Record Workflow** human recorder), `chat_autopilot` (sub-2 s local chat loop).

- **Iframes**, cross-origin included: `read_page` and `find` list the ones on screen as `iframe N <url>:` with refs
  like `[2.5]`, and every tool that takes a ref works on them.
- **Pop-up dialogs** (`alert`, `confirm`, `prompt`): the action returns at once and names the dialog; answer with
  `key Enter`/`Escape` or `type`, or pass `dialog:"accept"` on the action. Firefox and Safari answer them in the page
  (Cancel unless `dialog:"accept"`) and report what was asked. Only while that action runs, and only in its page:
  at any other time the page's real dialog appears and the user answers it (nested actions such as `type` with
  `submit` share one answer).

### Pause: hand control back to you

For a step you have to do yourself (signing in, a captcha, a payment), press **Pause: I'll do this part** in
Remora's popup. The toolbar badge shows **II**. Until you press **Resume** there:

- every call your AI app makes fails with "Paused by the user", and a call that was running stops at once (a
  `batch` stops at that step and doesn't run the rest; an action cut off this way says "outcome unknown");
- recordings end, the debugger lets go of your tabs, and Remora answers no dialogs;
- `status` tells the agent it's paused and to wait for you.

Only the popup can pause or resume: the agent can't, and it can't run code in Remora's own pages. After Resume,
anything based on what the agent saw before (a ref, x/y, or typing and keys into whatever field has focus now) is
refused in a tab until it reads that tab again with `read_page`, `find` or `screenshot`. A pause lasts until you
resume or restart the browser. `setup/check.mjs` reports a pause as its own step.

### Share only this tab

For help with one page without handing over the whole browser: open the popup on that tab, pick how long (5 min,
15 min or 1 hour) and press **Share only this tab**. The badge shows **TAB**. Until it ends, your AI app can only
**read** that tab: `read_page`, `find`, `get_page_text`, `screenshot`, `wait`, and its console and network if you
record it. Everything else is refused, inside a `batch` too: every other tab, and every click, keystroke, form, drag,
upload, `javascript`, navigation and tab change. `tabs list` shows only that tab, calls without a `tabId` go to it (not
to whichever tab is in front), and reads leave out iframes from other sites (a screenshot still shows what's on
screen). `status` tells the agent what's shared.

It ends when its time is up, when you press **Stop sharing** or **Pause**, when you close the tab, or when the tab goes
to another site. Ending never gives more access: Remora pauses and says why, and you choose to share again or
press **Resume** for every tab. A disconnect, reconnect or browser restart doesn't widen it either.

### Console and network recording

Off by default, for every tab. The user turns it on for one tab in the popup (**Record this tab**, for 5 or 15
minutes or an hour, optionally **Also keep response bodies**); the agent can't, and calling `console_messages` or
`network` while it's off returns a short "isn't recorded" message saying so, without recording anything. Listing
gives metadata (request lines, console messages); a response body needs the bodies option. It ends on time, on
**Stop recording**, on Disconnect, when another browser takes over, and when the tab closes; `tabs list` marks a
recorded tab `(recording)`.

- Chromium (debugger): the tab's Runtime and Network events, only while recorded. The browser itself keeps response
  bodies up to 2 MB each and 10 MB per tab.
- Firefox, Safari, or the "Page events" input method: `diagnostics.js` goes into that tab's pages only. It records
  fetch and XHR calls (bodies read from a copy of the response, at most 20 kB each, 1 MB in all, so a large or
  endless response is never read to the end) and lists other resources from Resource Timing. Clearing keeps the
  site's own Resource Timing. It starts as each page loads, so a page's first few milliseconds can be missed.
- Remora 0.3.0 put a hook in every page that answered pop-ups by itself and recorded traffic. Updating removes it
  and gives pages that still run it their real pop-ups back right away; its passive recording in those pages stops
  when they reload, and nothing reads it.
- **Its own tabs**: tabs the agent opens go in a "Remora" tab group (Chromium except Opera, Firefox 138+). Each AI
  session owns the tabs it opened: `tabs list` marks them `(yours)`, another session's `(another AI session's)`, and
  `tabs close_mine` closes only that session's, never the user's, another session's, or ones an older Remora recorded
  without an owner (`(an AI's, owner unknown)`). An action's report lists only tabs its own page opened.

Refs survive sites that recycle elements (chat lists, feeds): an action checks the ref still shows what it did when
it was found, follows it if it moved, checks what's under the pointer right before a debugger click, and refuses
rather than clicking the wrong thing. Waiting for replies runs in the extension, so it keeps working in background
tabs (where page timers are throttled), and every page or debugger call is time-limited, so a frozen tab can't hang a
command.

## Passwords, codes and card numbers

Values of sensitive fields never come back to the AI app from Remora's routine page reads. A field counts as
sensitive when it's `type="password"`, or an input, select or textarea whose `autocomplete` list contains
`current-password`, `new-password`, `one-time-code` or any `cc-…` token (`"section-pay billing cc-number"`
counts). Such a field is still listed with its label, role, ref and state, and `(filled; value hidden)` when it
has a value, so the agent can fill it and check it took.

Covered: `read_page` (every scope and filter, iframes included), `find` (it can't match on the value either),
`read_page diff:true` (including lines cached before a field turned into a password), the change reports after
every action, and the receipts of `type` (no value, not even its length), `form_input` and answering a
`prompt()`.

Separate surfaces, not covered by this: **screenshots** (browsers mask passwords, but codes and card numbers show
in the pixels), **`get_page_text`** (page text; a site that prints a value into the page shows it there),
**`javascript`** (code the agent runs can read anything on the page), **`console_messages` and `network`**
(whatever the page logs or sends, and only when you turn recording on), and the AI app's own record of what it
typed (it sent that text, so it has it). Fields marked only by custom code, such as six single-digit boxes with no
`autocomplete`, aren't recognized.

## Built to be light on tokens

Everything a tool returns ends up in the AI's context, so the bridge is designed to say as little as possible:

- **Actions report what changed** (new or changed elements with their refs, new text such as toasts and errors,
  navigation, new tabs, focus), so the AI can check a result without a screenshot.
- **Screenshots** are 896 px wide by default (coordinates read off them still click the right spot), support `annotate:true`
  Set-of-Marks `[N]` badges, `fullPage:true`, `diff:true` pixel-change reports, element cropping, and deduplicate identical images.
- **`read_page` lists what's on screen**, folds large navigation bars, disambiguates duplicate buttons, and uses short refs and paths instead of full URLs; `find` searches the rest.
- **Tool definitions are hand-written and compact**, covering all 28 tools (with MCP safety annotations) in ~3,294 estimated JSON tokens per turn.

`node test/bench.mjs` measures a fixed 14-step session (busy page, 25 tabs, a small app) through the real v1.1.0 extension:

| Step | Unoptimized Baseline | **Remora v1.1.0** | Savings |
|---|---:|---:|---:|
| Tab list (25 tabs) | 2,041 | **519** | −75% |
| `read_page` on a busy page (nav folded) | 2,758 | **955** | −65% |
| `get_page_text` (first page) | 2,455 | **1,527** | −38% |
| Screenshot (`896×501` default JPEG) | 1,905 | **620** | −67% |
| Click, then verify what changed | 1,817 (needs screenshot) | **39** (inline DOM diff) | **−98%** |
| **All 14 tool outputs combined** | **11,000+** | **3,829** | **−65%+** |

`node test/scenario.mjs` benchmarks a multi-step interactive workflow in a synthetic SPA that dynamically rebuilds
list rows from cloned DOM nodes on every update while running in a background tab: locate the tab, search and open a
row, submit updates, and wait for live UI responses. **7 agent turns and about 215 tokens** across three round trips:
minimizing tool turns cuts model round-trip latency dramatically.

## Limits

- Browser-internal pages (`chrome://`, `about:`, extension stores) can't be controlled.
- Inside iframes, input uses page events (not the debugger), and element screenshots aren't supported.
- `network` in Firefox and Safari sees fetch and XHR calls fully; other resources (images, scripts) without bodies.
  Console and network need the user's recording (above).
- Uploads: 25 MB per call.
- Only one browser is connected at a time: the last one to connect takes over until you press Connect in the other.

## When a call is cut off

Every call has a deadline (60 s, plus any `wait` or `waitReply` asked for) and belongs to one extension connection
and one AI session. It ends when its deadline passes, when that connection closes or is replaced (the extension
reconnected), or when the session that asked goes away; a late answer is logged and dropped, never given to another
call. Nothing is retried. If an action (click, type, navigate, tabs create...) was already sent, the error says
**outcome unknown**: it may have happened, so check the page before trying again. A read that's cut off says it's safe
to call again. A `batch` stops at such a step and says the rest wasn't run. A call that couldn't be sent at all (not
connected) says so plainly.

## Changelog

Full version history lives in [CHANGELOG.md](CHANGELOG.md).

- **v1.1.1:** Smarter auto-update detection and guidance across Chrome Web Store, `npx`/`npm`, release `.zip`, and manual unpacked installs, plus refreshed store listing assets.
- **v1.1.0:** Standalone npm MCP (`npx -y remora-mcp init`), Prompt Injection Guard & Domain Blocklist, parallel multi-tab `extract(urls[])` & `batch(parallel:true)`, DevTools QA (`perf`, `a11y`, `emulate`), popup 0-token Workflow Recorder, full-page & pixel-diff screenshots, authenticated PDF reader, Downloads watcher, and unified `v1.1.0` version lock across Chromium/Firefox/Safari/Node.
- **v1.0.0:** Universal macOS Safari `Remora.app` Xcode packager + Apple Silicon CI, Apple Silicon `mlx-whisper` Metal GPU STT & CUDA Audio v2 (5 ms captions, `<300 ms` voice notes, live tab audio), `ask_user` handoff banner, Sensitive Action Shield, Ghost Halo, Value-Free Activity Log, Set-of-Marks `[N]` screenshots, nav folding, WebMCP `page_tool`, `chat_autopilot`, `workflow` engine, CLI, and store linter.
- **v0.5.0:** Chrome Web Store launch, Fin-Blade Red R icon, Site Memory, Speed Pack, MCP tool annotations, always-on daemon CLI with log rotation, and auto-update sync.
- **v0.4.0:** Pause (`Alt+Shift+P`), Share only this tab (read-only), Setup Readiness (`setup/check.mjs`), and interrupted-call safety.
- **v0.3.1:** Password/OTP/card redaction, action-scoped dialogs, opt-in console/network recording, tab ownership, and 6-digit localhost pairing.

## Testing

- **Full local suite (Windows/Linux/macOS):** `cd server && node test/run-all.mjs` runs all 11 suites using throwaway browser profiles, temporary keys, and isolated loopback ports (never touches `~/.remora`).
- **Store & version compliance check:** `node build/lint-store.mjs` verifies manifest permissions, icons, Safari/Firefox target hygiene, release zip completeness, and unified version parity across all targets.
- **macOS & Safari CI:** Every push runs `.github/workflows/macos-safari.yml` on Apple Silicon (`macos-latest`) to execute the macOS Node suites, LaunchAgent plist checks, WebKit E2E suite, and Universal Xcode `Remora.app` build + entitlement verification.
