# Remora roadmap

Written 2026-11-26 after 0.3.1 (two repairs: sensitive field values kept out of page reads, and real dialogs plus
opt-in recording). Each item says what's there now (with the code it's in), what "done" means, and how to test it.
"Source finding" = read in the code; "fixture" = shown by a local test page; "shipping browser" = seen in a real
installed browser profile.

## Now: the repairs (all five done)

### 1. Screenshots of the wrong tab: done (0.3.1)

`screenshot` checks its arguments first, captures only a tab that's on screen (a background tab or minimized
window gets "isn't on screen ... pass focus:true", and the user's tab stays in front), and after capturing checks
the tab is still the visible one: if the user switched, the image is discarded and the "unchanged" cache isn't
touched. Tested with two pages and a tab switch mid-capture (`screenshotFocusSuite`: Chromium debugger and page
capture, Firefox).

### 2. Each client's own tabs: done (0.3.1)

Every MCP session sends an id with its calls (`__owner`, from the bridge). The extension records which session
opened each agent tab; `tabs list` marks yours, another session's, and "owner unknown" (recorded by 0.3.0);
`close_mine` closes only the caller's. A change report lists only tabs whose opener is the action's tab. Found on
the way: after the user closed the "Remora" tab group, the next agent tab lost its owner (Firefox, Chrome, Edge).
Tested by `ownershipSuite`: two sessions, the user, a 0.3.0 entry, a tab opened by the user during an action,
and a popup the page itself opens (Chromium).

### 3. First pairing and recovery: done (0.3.1)

No trust on first use: every extension, the first too, waits for the user's approval of the code its popup shows.
`server/pairing.mjs` keeps `paired.json` apart from the bridge with distinct states (absent, ok, damaged; per
extension approved, denied, unknown), refuses to treat a damaged file as empty (pairing refused with close code 4008,
the extension key not accepted, status and `setup/pair.mjs` say how to fix it, the file left untouched), and writes
through a temporary file renamed into place. Entries from before approvals existed still count as approved.
Tested by `test/pairing.mjs` (fake file system and the bridge over its local socket) and both browser suites.

### 4. Interrupted actions: done (0.4.0)

Each pending call (`server/index.mjs`, `#track`) carries its method, owner, the extension connection's generation and
a deadline, and ends when any of them does: the deadline (the relay's limit plus 2 s on the hub, so the relay reports
it first), the extension connection closing or being replaced (the old connection's calls end at once), or the relay
client that asked leaving. A late answer is logged and dropped, and an answer from another connection is never
matched to a call. An action cut off after it was sent says "outcome unknown: check the page before trying again";
a read says it's safe to call again; a call never sent says so. `batch` stops at an unknown step and says why the
rest wasn't run. Nothing is retried. Status lists pending calls. Tested by `test/interrupted.mjs` (no browser): a
fake extension that never answers, answers late, reconnects and disconnects mid-call; a relay client leaving
mid-call; a relay bridge whose hub exits mid-call; a batch whose second step times out.

### 5. Setup readiness: done (0.4.0)

`setup/check.mjs` checks, in order, bridge running, paired (approved, waiting with its code, or the list damaged),
connected, site access, capabilities and a demo, each with `ok` and one fix; parts after a failure say "not
checked". Site access and capabilities come from the extension (`readiness`: `permissions.contains(<all_urls>)`,
debugger or page events, the Input setting, tab groups, how dialogs are answered); an older extension is told to
reload. The bridge serves a static page at `http://127.0.0.1:<port>/demo` (strict CSP, nothing else served); the check
opens it in a background tab it owns, finds and presses its button, reads a random value back and closes the tab.
`--no-demo` skips that. Tested by `test/readiness.mjs` (each state faked, no browser) and `setupCheckSuite` in the
Chromium and Firefox suites (the real check, demo included).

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

**Chosen for 0.4: 2 (Hand control back to me), then 1 (Share just this tab).** Both are built: see below. Pause is small, has no tradeoff, and
fixes the most common real problem (the person must do a step themselves while the agent keeps acting). Its
"every queued call checks one flag in `handle()`" gate is the same choke point "Share just this tab" needs, so
building Pause first lays the enforcement path that read-only sharing then extends with per-tab and per-tool rules.
Feature 6 (limits) is small enough to ride along with either.

### Built: 2. Hand control back to me (Pause)

The popup's **Pause: I'll do this part** (badge **II**) is kept in `storage.session`. Every call fails in `handle()`
with "Paused by the user" (only `readiness` is exempt, for the setup check). Calls already running are rejected at
once (an action says "outcome unknown", so the bridge's `batch` stops there), and `wait` / `waitReply` stop polling.
Pausing also ends recordings, disarms dialogs and detaches the debugger, like Disconnect. Only a message from
Remora's own pages (`sender.url`) pauses or resumes, and extension pages aren't scriptable by the agent. After
Resume, refs, x/y, `type` and `key` are refused per tab until `read_page`, `find` or `screenshot` (without a ref)
reads that tab. The bridge records the pause from a `state` message and `status` shows it. Tested by `pauseSuite`
(Chromium and Firefox: pause mid-batch, a 30 s wait cut off, every call refused, badge, status, refs and focus
refused until a fresh read, the recording ended, the agent unable to resume) and the no-browser suites (the setup
check's `notPaused` step, status, a batch step the extension marks unknown).

### Built: 1. Share just this tab

The popup's **Share only this tab** (5 / 15 / 60 min, badge **TAB**) is kept in `storage.local`. While it lasts,
`handle()` lets only reads of that tab through (`read_page`, `find`, `get_page_text`, `screenshot` without
`focus`, `wait`, `console_messages`, `network`, `tabs list` filtered to that tab). It refuses every other tab and
every other tool, batch steps included, and sends a call without a `tabId` to the shared tab. `snapshotFrames`
leaves out iframes from other origins and says so. Starting a share stops running calls, disarms dialogs and detaches
the debugger. The share ends on time (an alarm, and every call checks), on Stop, on Pause, when the tab closes, or
when the tab's origin changes. Ending pauses Remora with the reason, so access never widens by itself; Resume is the
only way back to every tab. Only Remora's own pages can start or stop it. `status` (from the extension's `state`
message) and `setup/check.mjs` show it. Tested by `test/share.mjs` in Chromium (the popup's buttons) and Firefox (its
message):
- reads allowed, and a call without a `tabId` goes to the shared tab;
- the cross-origin iframe left out;
- other tabs, every mutating tool and a batch step refused;
- Disconnect/Connect not widening it;
- the tab going to another origin ending it into a pause with the reason;
- share again, Stop, Resume.

`test/readiness.mjs` covers the setup check and status.

## Later

- **Faster change reports on long pages.** Measured (WebKit page harness, `node test/perf.mjs`, 20 samples): on a
  page with 10,000 interactive elements the internal before/after snapshot every action takes is p50 1.6 s
  (p95 1.8 s) and 400 kB each, twice per action, while the report the agent gets is 18 bytes. Options, in order:
  snapshot only the viewport plus a margin for change reports; cap lines; compare per-element signatures instead
  of full lines. Must keep the stale-ref checks (`resolveRef`, `rememberSigs`) and navigation detection working;
  `scenario.mjs` and `bench.mjs` measure before and after (bench numbers are estimates: characters / 4).
- **Churning pages wait 700 ms after every action** (`settle` never sees 120 ms of quiet on a page that redraws
  every frame). A smarter quiet test (ignore nodes that change every frame) would save most of it.
- **Recording from the very first line of a page** in Firefox/Safari: a recorded tab's next page gets the recorder
  when it starts loading, so a few milliseconds can be missed (Chromium's debugger catches everything). Would need
  `webNavigation.onCommitted` (a new permission) or a per-origin registered script while recording.
- **Real Safari.** Only the page code is tested (WebKit harness). Needs a Mac: build, sign in Xcode, run the shared
  suites through a Safari harness.
- **Mobile browsers**, and trusted input outside Chromium (the `bidi` / `os` drivers in
  `docs/cross-browser-plan.md`, which is otherwise out of date).
