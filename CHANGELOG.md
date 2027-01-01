# Changelog

All notable changes to Remora are documented here. Every release keeps the Chromium, Firefox, Safari (`Remora.app`), and Node MCP/CLI connector locked to one unified version.

## [3.1.1] - 2027-01-02

### Changed
- **Chrome Web Store Listing & Search Discoverability:** Updated extension name to `Remora - AI Browser Agent & MCP`, tightened the manifest summary (`124` chars, policy-clean), and refreshed `docs/store/listing.md` for v3.1 capabilities (AI Side Panel, voice dictation, Target Lens, local MCP bridge, Watchers, and Playbooks).
- **Leaner MCP Tool Schemas (`server/index.mjs`):** Tightened redundant tool description prose across all 30 MCP tools (`~3,578` -> `~3,426` est. JSON tokens, saving ~152 tokens per turn while keeping every parameter intact).
- **Package & Repo Discoverability:** Expanded `package.json` npm keywords and GitHub repository topics for browser-agent and MCP clients.

---

## [3.1.0] - 2026-12-30

### Added
- **Side Panel v2 & Turbo Speed (0 New Permissions):**
  - **Persistent Warm `stream-json` Worker Pool & Speed Tiers (`server/agent-runner.mjs`):** Keeps local Antigravity CLI (`agy`) and Claude Code (`claude`) workers warm across turns with zero-PII background cache pre-warming, cutting repeat turns from 21s cold down to ~2.0-2.5s (**8x-10x faster**), plus **Fast / Balanced / Deep** speed controls, a live Ready indicator, and **+ New** chat reset.
  - **Zero-LLM Reflex Router & Speculative Pre-Action (`extension/reflex.js`):** Executes pure browser commands (`open youtube`, `refresh`, `go back`, `scroll down`, `mute tab`, `search youtube for ...`) in `<80 ms` with 0 tokens, and starts navigating immediately on composite tasks while the warm agent loads.
  - **Live Local Whisper Voice Dictation & Mic/Language Picker:** Split SVG microphone button (`[mic | caret]`) with input device selector, language lock (auto-defaults to browser language), live audio level meter, real VRAM background warmup (`267 ms` warm CUDA inference), and 1-click `mic-perm.html` permission helper.
  - **Target Lens Visual Thumbnail Chip & Multi-Exit Cancel:** Picking any element with Target Lens (`Alt+Shift+E`) crops a crisp element thumbnail preview above the composer, with clean toggleable `Cancel Pick` button, `Esc` cancel from both Side Panel and page, right-click cancel, and clickable page banner `Cancel`.
  - **Smooth 60fps Bezier SVG Cursor (`extension/overlay.js` v5):** Curved quadratic Bezier glide (`translate3d`), subtle velocity bank tilt, motion trail, click press squish + concentric ripple ring, and smooth fade-out (auto-hidden during screenshots).
  - **Live Inline Step Feed & Shield Approvals:** AI message bubbles display a live elapsed stopwatch and inline action chips (`instant`, `active`, `ok`) alongside mirrored Action Shield / Injection Guard approval cards.
  - **9-Browser Automatic Theme Sync & Quick Starter Prompts:** Side Panel loads `themes.css` + `theme.js` to match Opera GX, Chrome, Edge, Brave, Vivaldi, Firefox, or Safari before first paint, plus 4 one-click starter prompt chips.
- **Real 7-Task Multi-Origin Hard-DOM Browser E2E Benchmark (`bench/hard-dom-e2e.mjs`):**
  - Verified **7/7 PASS** in live Opera GX (`6.9 s` total) across 3-level nested Shadow DOM, true two-origin cross-origin iframes, Rust 12 ms canvas grid + RGB pixel probe, drag-and-drop reorder + modal isolation, 500-row truly virtualized list (`scroll({ until })` in 1 call, raised to 200-step stride cap), same-name row disambiguation + in-page grep + ad folding, and W3C WebMCP + passive Turnstile human-check detection.
- **Animated Demo GIFs & GitHub Pages Docs Site:**
  - Added 3 deterministic animated demos (`docs/demos/demo-overlay-lens.gif`, `demo-sidepanel.gif`, `demo-benchmarks.gif`) rendered via `scripts/render_demos.py` and embedded in `README.md`.
  - Added live documentation site (`docs/index.html` + `.github/workflows/pages.yml`) for `https://xoredev.github.io/Remora/`.
- **Auto-Node Installers, Edge Store Target & CI Hygiene:**
  - Upgraded `install.ps1` and `install.sh` with automatic Node.js 20+ bootstrapping (`winget`/`brew`) and browser store launch.
  - Added `edge` target to `build/package.mjs` (`dist/remora-edge-3.1.0.zip`), `build/store-kit.mjs` multi-store submission guide, and `concurrency` cancel-in-progress to GitHub Actions workflows.

---

## [3.0.0] - 2026-12-30

### Added
- **In-Browser Remora Side Panel (`sidepanel.html` + `sidepanel.js`, Firefox `sidebar_action` + Chromium `sidePanel`):**
  - Chat directly inside Chrome, Opera GX, Brave, Edge, Vivaldi, or Firefox using any local coding agent CLI you already have (`claude`, `codex`, `agy`, `cursor`, `gemini`, `opencode`) or local **Ollama** (`server/agent-runner.mjs`) with zero API keys and zero cloud relay.
  - Built-in **Watchers** and **Playbook** tabs, live Pause (`Alt+Shift+P`) that hard-aborts active runs immediately, and 1-click **Open Side Panel** button in the popup.
- **Target Lens ("Point & Pick", `Alt+Shift+E`):**
  - Hover reticle piercing Shadow DOM (`ArrowUp` widens to parent, `ArrowDown` narrows to child, `Esc` cancels) with capture-phase click blocking so clicking a page button while picking never triggers the site.
  - Works in **both** the Side Panel composer AND externally from any MCP client via `ask_user({ reason: "pick_element" })`.
- **`REMORA_TOOLSET=nano` (2-Tool Ultra-Compact MCP Mode):**
  - Exposes just `browser` + `batch` at **234 schema tokens/turn** (**-93%** vs `full` 3,578 tokens/turn; `core` is 1,526 tokens/turn, -57%). Supported in `remora init --profile nano`.
- **Hard-DOM Engine v3 & Rust Canvas Vision:**
  - **Same-Name Row Disambiguation:** Repeated buttons/links/checkboxes (`"Reply"`, `"Delete"`, `"Add to cart"`) automatically include their parent row/card context (`(@ "...")`).
  - **In-Page Virtualized List Scrolling (`scroll({ until })`):** Strides scrollable lists or pages in-page until target text renders without burning extra LLM turns.
  - **In-Page `get_page_text({ grep })`:** Regex/substring filtering with line context before sending bytes over WebSocket.
  - **Drag Handle Refs & Reorder Diff:** Includes `[draggable="true"]` and `cursor: grab` handles and appends the reordered sibling list after `drag()`.
  - **Clean-DOM Ad Folding:** Automatically skips ad containers (`ins.adsbygoogle`, `[data-ad-slot]`, known ad iframes) in `read_page`.
  - **Passive Human-Check Detection:** Read-only detection of Cloudflare Turnstile, reCAPTCHA, hCaptcha, Arkose, and AWS WAF gates inside `read_page`, immediately prompting the AI to hand off to the human via `ask_user({ reason: "captcha" })` without touching or bypassing the challenge.
  - **Auto-Surfaced W3C WebMCP Tools:** `read_page` automatically announces declarative `form[toolname]` / `[data-webmcp-tool]` tools so AIs discover deterministic page tools in 0 extra turns.
  - **Rust Canvas Grid & RGB Pixel Probe (`native/src/vision.rs`):** `screenshot({ grid: true })` renders labelled pixel axes in `~12 ms`, plus `probePixel` and `imageDhash` exports.
- **Live On-Page Visual Presence Overlay (`extension/overlay.js` v3):**
  - Smooth crimson focus frame, gliding action cursor dot, and auto-fading bottom-right status pill (`"Remora · Clicking ... · Alt+Shift+P pause"`), automatically hidden during `screenshot()` captures so screenshots remain pixel-clean.
- **Zero-Token Scheduled Page Watchers (`watch` tool + `server/watchers.mjs`):**
  - Daemon-driven background watchers using Rust perceptual `dHash` or text SHA-256 diffing: burns **0 LLM tokens** while unchanged and reports concise added/removed diffs only when a page actually changes.
- **Per-Domain Playbooks (`playbook` tool + `server/playbooks.mjs`):**
  - Value-free human-editable Markdown playbooks (`~/.remora/playbooks/<domain>.md`) automatically surfaced as a 1-line `[playbook <domain>]` hint in `read_page`.
- **Reproducible Benchmark Harness & Trust Artifacts:**
  - Added `bench/hard-suite.mjs`, `docs/benchmarks/remora-v3-bench.svg`, root `LICENSE` (MIT), `SECURITY.md`, and 1-line `install.ps1` / `install.sh` installers.

---

## [2.0.1] - 2026-12-30

### Improved
- **Automatic Connector Updates for `npx` Users:** `setup/init.mjs` and README now configure `npx -y remora-mcp@latest` so restarting your AI app automatically pulls the latest connector instead of reusing a stale `_npx` cache.
- **Toolbar Update Badge (`↑`):** The Remora browser toolbar icon now displays an accented `↑` badge whenever a Chrome Web Store update is staged or the local connector is behind the extension, clearing back to `ON` as soon as versions sync.
- **Unmissable First-Time AI Update Prompt:** The first `[Remora Update]` notice in a session is prepended with an explicit `ACTION REQUIRED` prompt instructing the AI to notify you (with clickable Yes/No buttons where supported) instead of burying it at the end of a tool response; subsequent calls stay compact.

---

## [2.0.0] - 2026-12-30

### Added
- **Optional Rust Native Engine (`@remora-mcp/native` via `napi-rs`, 100% graceful pure-JS fallback):**
  - **Scoped Native OS Fallback for Restricted Pages & Dialogs:** Opt-in toggle in Remora popup Settings (off by default) that lets Remora read and click Chromium-blocked pages (`chrome://`, Chrome Web Store, extension pages) and browser-owned OS file dialogs using built-in OS OCR (`Windows.Media.Ocr` / Apple Vision) and window-clipped OS input. Hard-blocks password managers and immediately stops on Pause (`Alt+Shift+P`).
  - **Interactive Yes/No AI Consent Flow:** When an AI hits a blocked page while Native OS fallback is off, Remora pops a native Yes/No elicitation prompt (on MCP elicitation hosts) or instructs the AI to present clickable `Yes, turn it on` / `No, keep it off` buttons, syncing live to Remora popup Settings and `~/.remora/config.json` with zero restart.
  - **SIMD Vision Engine & Low-Token Vision Modes:** `fast_image_resize` + auto WebP/JPEG encoding, 64-bit perceptual `dHash` dedupe, **`screenshot({ diff: "crop" })`** (crops only the padded changed patch, cutting vision tokens up to 95%), and **`screenshot({ ocr: true })`** (zero-model local OS OCR in ~15 ms, ~90% fewer tokens than images).
  - **Zero-`ffmpeg` Pure-Rust Audio Decoding:** `symphonia` + `rubato` decodes and normalizes browser audio to 16 kHz mono WAV in memory without requiring `ffmpeg` on PATH (with automatic `ffmpeg` fallback).
  - **Pure-Rust PDF Engine:** `lopdf` multi-page PDF extraction with `pageRange` selection (`"1-3"`), compressed object stream support, and automatic scanned-PDF detection (`needsOcr`).
  - **Zero-CPU Download Watcher:** Native OS filesystem events (`notify` crate) powering `wait({ download: true })` instead of 200 ms polling.
- **Token Engine v2:**
  - **MCP Toolset Profiles (`REMORA_TOOLSET=core|dev|full` or `remora init --profile core`):** `core` profile trims per-turn tool schema overhead by ~52% (`3,294` -> `1,590` tokens/turn; `-47.8%` total session tokens in `bench.mjs`) while keeping `full` as the backwards-compatible default.
  - **Dialog-First Focus Isolation:** When an open modal dialog is visible, `read_page` emits only the dialog's controls plus one compact summary line for hidden background elements.
  - **Anonymous Icon-Button Collapsing:** Collapses runs of 4+ unlabeled `button ""` controls into one summary line while keeping every ref clickable.
  - **Server-Side Auto-Diff (`read_page({ diff: "auto" })`):** Skips resending unchanged elements on repeat reads of the same tab and URL.
  - **Out-of-Context Spill-to-Disk (`~/.remora/spill/`):** Automatically spills oversized (>8.5 KB) `network`, `console_messages`, `get_page_text`, and `extract` dumps to private `0600` temp files (auto-pruned after 2 hours) to protect the AI's context window.
- **Action Speed v2:**
  - Adaptive 2-rAF `MutationObserver` settle (~34 ms fast-exit on idle DOM vs 160 ms fixed wait) and faster `waitForLoad` (60 ms vs 300 ms).
- **Cross-Platform Rust CI Matrix:** Automated `.github/workflows/native-build.yml` building Windows x64, macOS arm64/x64, and Linux x64 `.node` addons.

### Changed
- Updated `PRIVACY.md`, `setup/check.mjs`, `setup/init.mjs` (`--native`, `--profile`), and `build/package.mjs` for v2.0.0.
- Zero new Chrome Web Store manifest permissions added in `2.0.0`.

---

## [1.1.1] - 2026-12-26

### Fixed
- **Update detection & guidance across all install types:**
  - Manual/unpacked extension installs are detected via missing manifest `update_url` and show a **Reload extension** action instead of triggering the misleading *"Chrome throttled update checks"* message.
  - `npx` and global `npm` installs now report `npx -y remora-mcp@latest` / `npm install -g remora-mcp@latest` in `[Remora Update]` notices instead of pointing into `setup/update.mjs` inside `node_modules`.
  - Release `.zip` updates in `setup/update.mjs` now copy `extension/` and `CHANGELOG.md` and automatically reload manually loaded extensions.
  - Enabled the non-blocking 12-hour cached GitHub release check by default against `XoreDev/Remora` (still disabled when `REMORA_NO_UPDATE_CHECK=1`) so manual/unpacked, Firefox, and Safari installs also receive update notices.

### Changed
- Refreshed Chrome Web Store screenshots and marquee promo tile (`docs/store/`) to reflect `v1.1.1`, 30-second `npx -y remora-mcp init` setup, and Remora's core strengths without competitor comparisons.

---

## [1.1.0] - 2026-12-25

### Added
- **Standalone npm / `npx` MCP package (`remora-mcp`):** Install and run Remora in one command (`npx -y remora-mcp init` or `claude mcp add remora --scope user -- npx -y remora-mcp`) with zero `git clone`.
- **AI Browser Security Shield:**
  - Strips stealth-hidden prompt injection traps (`opacity < 0.05`, `font-size < 2px`, clipped/color-matched invisible text) from page reads.
  - Scans untrusted page content for prompt injection signatures, prepends a security warning, and arms a 1-shot confirmation gate before mutating actions on flagged pages.
  - User-managed **Domain Blocklist** in popup Settings + 1-click **"Block `<host>`"** toggle enforced hard before any script injection or tab read.
- **Parallel Multi-Tab Fan-Out:** `extract({ urls: [...] })` (up to 6 URLs concurrently in 1 turn) and `batch({ parallel: true })` for concurrent read-only tab operations.
- **DevTools Superpowers (`devtools`):**
  - `perf`: Live Core Web Vitals (`TTFB`, `FP`, `FCP`, `LCP`, `CLS`), long tasks, DOM node count, slowest resources, and CDP heap/layout metrics.
  - `a11y`: Instant WCAG accessibility audit (missing `alt`, unlabeled controls, heading order, duplicate IDs, missing landmarks/lang, AA contrast ratios) with live `[N]` refs.
  - `emulate` / `reset`: Mobile presets (`iphone`, `pixel`, `ipad`, `desktop`), dark/light color scheme, reduced motion, and `slow-3g` / `fast-3g` / `offline` network throttling (auto-resets on Pause/Disconnect).
- **Human-Demonstrated 0-Token Workflow Recorder:** Popup **Record Workflow** captures clicks and parameterized `{{var}}` form inputs (strictly skipping password/OTP/card fields) directly into `~/.remora/workflows/` for 0-token replay.
- **Full-Page & Pixel-Diff Screenshots:** `screenshot({ fullPage: true })` (CDP `captureBeyondViewport` + cross-browser scroll stitch) and `screenshot({ diff: true })` reporting `% changed` and changed bounding box.
- **Authenticated PDF Reader & Downloads Watcher:** `extract({ kind: "pdf" })` extracts text locally from logged-in PDF tabs (zero npm bloat, supports `FlateDecode` and `pdftotext`), and `wait({ download: true })` watches `~/Downloads` until a new download finishes (ignoring `.crdownload`/`.part`/`.download`).
- **Unified macOS & Safari Version Lock:** Xcode `safari-xcode.mjs` locks `MARKETING_VERSION` / `CFBundleShortVersionString` in `Remora.app` and `Remora Extension.appex` to match Remora's exact version and verifies `app-sandbox`, `network.client`, and `NSAllowsLocalNetworking` entitlements in Apple Silicon CI.

### Changed
- Refreshed `README.md` with fresh `v1.1.0` measured token benchmarks (`read_page` −65%, `screenshot` −67%, `click + verify` −98%).
- Zero new Chrome Web Store manifest permissions added in `1.1.0` compared to `1.0.0`.

---

## [1.0.0] - 2026-12-25

### Added
- **macOS & Safari First-Class Support:**
  - Automated Universal (`arm64` + `x86_64`) `Remora.app` Xcode packager (`build/safari-xcode.mjs`) with automatic ATS (`NSAllowsLocalNetworking`), App Sandbox (`com.apple.security.network.client`), and branded onboarding UI.
  - macOS `Cmd+A` (`meta+a`) clear-before-type fix, Safari event-page alarm keepalive, `OffscreenCanvas` fallback, Homebrew `ffmpeg` discovery, Apple Silicon **`mlx-whisper` Metal GPU** STT support, and macOS `LaunchAgent` (`setup/daemon.mjs install-startup`).
  - Free Apple Silicon GitHub Actions CI (`.github/workflows/macos-safari.yml`) running macOS Node suites, real macOS WebKit E2E, and Xcode builds on every push.
- **Human Handoff & Safety UX:** `ask_user` in-tab Shadow-DOM handoff banner, Sensitive Action Shield (1-click approval before uploads/payments/deletions), Ghost Halo click highlight, Value-Free Activity Log, and `tabs keep`.
- **Token Debloat & Structured Understanding:** `read_page` landmark nav folding + duplicate-button disambiguation, `tabs list` 50-tab cap, Set-of-Marks `screenshot({ annotate: true })` using pure `fillRect` bitmap digits, `extract` (`products`, `table`, `article`, `chat`, `links`, `forms`), and 2026 WebMCP `page_tool` discovery/invocation.
- **Audio v2 & Realtime Chat Speed:** 5 ms HTML5/YouTube instant captions, `<300 ms` Engine A voice-note grabber, Engine B rolling live tab audio (`tabCapture` + MV3 `offscreen`), local CUDA `faster-whisper` / Cloud STT worker, Think-Time Masking (`autoTyping`), 11 ms hot-focus typing, `chat_autopilot`, and 0-token local `workflow` engine.
- **Developer Tooling:** Dual MCP/CLI entrypoint (`server/cli.mjs`), 1-command client auto-configurator (`setup/init.mjs`), opt-in Multi-Browser Pool (`REMORA_MULTI_BROWSER=1`), and multi-target store compliance linter (`build/lint-store.mjs`).

---

## [0.5.0] - 2026-12-19

### Added
- **Chrome Web Store launch** (`hbhofgellmolddhpibhohbhggljnjodg`) with Fin-Blade Red R logo and browser-native popup themes.
- **Site Memory:** Value-free local UI selector cache speeding up repeat sites without storing typed text or passwords.
- **Speed Pack & Wave 1:** Faster change reports, MCP tool annotations (`readOnlyHint` / `destructiveHint`), always-on daemon CLI (`setup/daemon.mjs`) with log rotation, and rich-editor (`beforeinput`) typing support for Slate/Discord.
- **Auto-Update Sync:** Native extension/connector version detection with `[Remora Update]` notices and `setup/update.mjs`.

---

## [0.4.0] - 2026-11-26

### Added
- **Pause (`Alt+Shift+P`):** Hands the browser back to the user immediately, cancels in-flight calls, and invalidates stale refs until a fresh read after Resume.
- **Share only this tab:** Timed (5 / 15 / 60 min) read-only access locked to a single tab and origin, ending cleanly into Pause.
- **Setup Readiness (`setup/check.mjs`):** Step-by-step diagnostics with a live background demo verification.
- **Interrupted Call Safety:** Tracks deadlines, disconnects, and tab takeovers cleanly with explicit `outcome unknown` reporting.

---

## [0.3.1] - 2026-11-25

### Added
- **Secret Redaction:** Automatically hides password, one-time-code (`one-time-code`), and payment-card (`cc-*`) values from page reads, searches, diffs, and receipts.
- **Action-Scoped Dialogs & Opt-In Recording:** Real browser dialogs stay untouched when idle; console/network recording only runs while explicitly enabled per tab in the popup.
- **Tab Ownership & 6-Digit Pairing:** Per-session tab tracking (`tabs close_mine` never closes user tabs) and strict 6-digit localhost pairing (`setup/pair.mjs`).
