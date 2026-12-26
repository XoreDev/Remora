# Changelog

All notable changes to Remora are documented here. Every release keeps the Chromium, Firefox, Safari (`Remora.app`), and Node MCP/CLI connector locked to one unified version.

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
