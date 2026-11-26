# Remora roadmap

Written 2026-11-26 after 0.3.1 (two repairs: sensitive field values kept out of page reads, and real dialogs plus
opt-in recording). Each item says what's there now (with the code it's in), what "done" means, and how to test it.
"Source finding" = read in the code; "fixture" = shown by a local test page; "shipping browser" = seen in a real
installed browser profile.

## Now: the next repairs, in order

### 1. Screenshots of the wrong tab

- **Now (source finding):** `screenshot` in `extension/background.js` (`async screenshot(`, about line 1065)
  activates a background tab (`tabs.update(... { active: true })`) before it checks its arguments (the iframe-ref
  check comes after), so a bad call still switches the user's tab. The page-events path then captures
  `tabs.captureVisibleTab(tab.windowId)`: whatever tab is visible in that window at that moment. If the user
  switches tabs in between, the agent gets another tab's pixels, and `lastShot` (the "unchanged" cache) is
  updated under the requested tab's id.
- **Done when:** the user's focus is kept by default; a background tab returns "this tab isn't visible; take a
  screenshot after `tabs select`, or allow switching with `focus:true`"; arguments are validated before anything
  changes; after capture, the active tab of that window is checked again and a mismatch discards the image
  (no cache update) and says so.
- **Test:** two local fixture pages in one window. Screenshot of the background one: no tab switch, clear result.
  With `focus:true`: a switch, then a switch back by the "user" (browser automation) during the capture: no image
  of the other page is returned and the cache isn't touched. Both drivers, Chromium and Firefox.

### 2. Each client's own tabs

- **Now (source finding):** `agentTabs()` / `rememberAgentTab()` keep one set per browser session in
  `storage.session`. Every MCP client shares it, so `tabs close_mine` closes tabs another client (another AI
  session) opened. `withChanges` listens to `tabs.onCreated` for the whole browser (about line 863), so a tab the
  user or another client opens during an action shows up as "opened new tab" in this action's report.
- **Done when:** the bridge gives each client connection an id and passes it with every call; ownership is stored
  per client id; `close_mine` closes only that client's tabs; a tab is reported as opened by an action only if its
  `openerTabId` is the action's tab (or it was created by the action's own call); tabs from before this version
  ("unknown owner") are never closed by `close_mine` and are listed as such.
- **Test:** two MCP clients and the "user" each open a tab; each `close_mine` closes exactly its own; a tab the
  user opens during client A's click isn't in A's report.

### 3. First pairing and recovery

- **Now (source finding):** `server/index.mjs`: the first extension to ask is approved without asking
  (`anyApproved`, line 286). `pairedList()` (line 96) returns `[]` when `paired.json` is unreadable, which looks
  like "nobody approved yet", so the next extension to ask is trusted on first use again. `writePaired()` writes
  the file in place (a crash mid-write leaves it corrupt).
- **Done when:** every pairing, the first included, needs a local approval (`setup/pair.mjs approve <code>`, which
  the automated setup can run after the user confirms the code in the popup). `paired.json` states are told apart:
  absent, corrupt (refuse and say how to repair; never treat as empty), denied, pending, approved. Writes go to a
  temporary file and are renamed into place. Existing approved entries keep working; the release notes explain
  the one-time change.
- **Test:** unit tests with a fake file system and a fake socket: absent / corrupt / approved / denied / pending,
  interrupted write, and the migration of an existing file.

### 4. Interrupted actions

- **Now (source finding):** the hub forwards a relay's call as `pending.set(id, { client, origId })` (line 429)
  with no deadline and no record of which client or extension connection it belongs to; if the extension
  reconnects (a new connection) the old entry can sit there. A timeout (line 496) can happen after a click was
  already sent to the page, and the error reads like "it didn't happen".
- **Done when:** each pending call carries its owner, the extension connection's generation and a deadline, and is
  cleared when any of them ends. Errors after the action may have started say "outcome unknown: check the page
  before trying again". A batch stops at such a step and doesn't run the rest; nothing is retried automatically.
- **Test:** a fake extension that never answers, answers late, or reconnects mid-call; a relay client that
  disconnects mid-call; a batch whose second step times out.

### 5. Setup readiness

- **Now (source finding):** `setup/check.mjs` says "ok" as soon as an extension socket is connected (line 40),
  even if the browser hasn't granted site access (Firefox, Safari) or a capability the user expects is missing.
- **Done when:** `check.mjs` reports separately: bridge running, paired, connected, site access granted (asked of
  the extension), capabilities (debugger or page events, tab groups, dialogs), each with one concrete fix. A local
  demo page (served by the bridge on 127.0.0.1) lets the check click and read something end to end without
  visiting a personal site.
- **Test:** each state faked in turn; the demo page round trip in Chromium and Firefox.

## Next: features (two chosen for 0.4)

Each: the user problem, the smallest useful version, cost, the privacy or compatibility tradeoff, and the test.

| # | Feature | Problem | Smallest useful version | Cost | Tradeoff | Test |
|---|---|---|---|---|---|---|
| 1 | Share just this tab | Connecting gives the agent every tab; people want help with one page | Popup "Share this tab only, read-only, 15 min": the extension refuses every other tab and every mutating tool, enforced in `handle()` for every route including `batch`; ends on cross-origin navigation; a reconnect can't widen it | M (one gate in `handle()`, tab filtering in `tabs list`, frame filtering) | Big privacy gain; agents need to ask the user for more | Every tool against a non-shared tab and every mutating tool against the shared one is refused, batch included; cross-origin navigation ends it |
| 2 | Hand control back to me | A login, captcha or payment step needs the person, and the agent keeps acting | Popup "Pause": queued calls fail with "paused by the user", refs go stale; "Resume" needs a click and the next call must re-read the page | S | None; makes the user's control explicit | Pause mid-batch: no further steps run; after Resume an old ref is refused until a fresh read |
| 3 | Show what Remora did | People can't see what the agent did in their browser | A local list in the popup: time, action kind, tab alias, outcome, whether focus moved; no text, values, paths, URLs, bodies, codes or keys; Clear button; last 200 | S-M | Stores a little more locally; must stay value-free | Each tool's entry has no argument text (fixture with secrets); Clear empties it |
| 4 | Keep this tab | `close_mine` can close a tab the user started using | "Keep" on an agent tab (popup or tab list), a preview of what `close_mine` would close | S, after repair 2 | None | A kept tab survives `close_mine`; unknown-owner tabs are never closed |
| 5 | Share a selection | A one-off question about some text shouldn't need tab access | Context menu "Send selection to Remora": a local preview the person can trim, then one read-only excerpt for the next call | M (needs `contextMenus`) | New permission; very low exposure | Only the approved excerpt arrives; cancel sends nothing |
| 6 | Explain this browser's limits | People don't know why something fails in Firefox/Safari | Popup shows real capabilities (trusted input or page events, dialogs, groups, site access) and hides controls that do nothing here (the tab-group switch in Opera); keyboard order and a live status line | S | None | Per browser, the popup shows the right list; hidden controls are gone; keyboard-only walkthrough |
| 7 | Choose files to share | `upload` reads any path the agent names | The agent asks; the popup shows the file names and the destination page; the person picks or cancels; it expires | M | More clicks for uploads | Cancel causes zero file reads and zero bytes sent; paths don't appear in receipts or logs |

**Chosen for 0.4: 2 (Hand control back to me), then 1 (Share just this tab).** Pause is small, has no tradeoff, and
fixes the most common real problem (the person must do a step themselves while the agent keeps acting). Its
"every queued call checks one flag in `handle()`" gate is the same choke point "Share just this tab" needs, so
building Pause first lays the enforcement path that read-only sharing then extends with per-tab and per-tool rules.
Feature 6 (limits) is small enough to ride along with either.

## Later

- **Faster change reports on long pages.** Measured (WebKit page harness, `node test/perf.mjs`, 20 samples): on a
  page with 10,000 interactive elements the internal before/after snapshot every action takes is p50 1.6 s
  (p95 1.8 s) and 400 kB each, twice per action, while the report the agent gets is 18 bytes. Options, in order:
  snapshot only the viewport plus a margin for change reports; cap lines; compare per-element signatures instead
  of full lines. Must keep the stale-ref checks (`resolveRef`, `rememberSigs`) and navigation detection working;
  `scenario.mjs` and `bench.mjs` measure before and after (bench numbers are estimates: characters / 4).
- **Churning pages wait 700 ms after every action** (`settle` never sees 120 ms of quiet on a page that redraws
  every frame). A smarter quiet test (ignore nodes that change every frame) would save most of it.
- **Firefox minimum version.** `web-ext lint` warns that `data_collection_permissions` needs Firefox 140 while the
  manifest says 128. Firefox 128 ESR is out of support since 2025; raising `strict_min_version` to 140 silences it.
  Owner decision.
- **Recording from the very first line of a page** in Firefox/Safari: a recorded tab's next page gets the recorder
  when it starts loading, so a few milliseconds can be missed (Chromium's debugger catches everything). Would need
  `webNavigation.onCommitted` (a new permission) or a per-origin registered script while recording.
- **Real Safari.** Only the page code is tested (WebKit harness). Needs a Mac: build, sign in Xcode, run the shared
  suites through a Safari harness.
- **Mobile browsers**, and trusted input outside Chromium (the `bidi` / `os` drivers in
  `docs/cross-browser-plan.md`, which is otherwise out of date).
