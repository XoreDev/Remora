# Remora 0.3.1: what changed and the evidence

## For a person using Remora

- **Passwords, one-time codes and card numbers stay out of the AI's page reads.** Those fields are still listed
  (label, role, ref, "filled"), but their values never appear in `read_page`, `find`, diffs, change reports or
  action receipts, not even the length of what was typed.
- **Your pop-ups work normally again.** In 0.3.0, Firefox and Safari (and Chromium with "Page events") quietly
  answered every "Are you sure?" on every site with Cancel, even when no AI was connected. Now Remora answers a
  pop-up only during its own action that asked to, in that page; otherwise you see the real one. Pages still
  running the old hook are repaired when the extension updates.
- **Console and network recording is off until you turn it on**, per tab, in the popup (5 min, 15 min or 1 hour,
  bodies optional). The AI can't turn it on, and it stops on time, on Stop, on Disconnect, on takeover and when
  the tab closes.

Baseline: clean 0.3.0 at `7d1e4ee` (checked: `git status` clean, manifest/package/MCP version 0.3.0, committed
`pnpm-lock.yaml`, harnesses `server/test/*`). No differences from the state brief that changed the findings.

## Patch 1: sensitive field values (`6bad75c`)

- `extension/page.js` `snapshotPage`: `sensitive(el)` (type=password, or input/select/textarea whose autocomplete
  token list contains `current-password`, `new-password`, `one-time-code` or `cc-*`) is decided before a line is
  built, so matching (`find`), the diff cache and state snapshots never see the value. The diff cache stores a
  value-free copy (`bares`) used when a field has turned sensitive since; older array caches get the value cut out.
- `focusedSensitive(ref)` makes the `type` receipt say "typed into a hidden-value field" (no length).
- `answerDialog` (background.js) and the dom prompt note no longer echo the answer; `form_input` never did.
- Also fixed on the way: Firefox won't move focus into an iframe from a focused parent field; `type` with a ref now
  writes into that field (`dom.js`, action `type`).
- Covered surfaces and separate surfaces (screenshots, `get_page_text`, `javascript`, recording, the AI app's own
  transcript): README, "Passwords, codes and card numbers".
- Tests: `sensitiveSuite` (shared.mjs): top page, iframe, a field turned into a password after a read, legacy
  cache (WebKit), prompt answer (cdp), positive controls, and a leak scan over every output.

## Patch 2: native dialogs and opt-in recording (`d96b8c5`)

- `console-hook.js` (registered for every page) removed; registration retired on update (`retireOldHook`).
- `page.js` `dialogArm` / `dialogDisarm` / `dialogDisarmAll` / `restoreDialogs`; `background.js` `armDialogs`
  (token per action, cdp arm stack), disarm in `withChanges`' `finally`, `disarmAllDialogs` on Disconnect, takeover
  and a dropped connection; page-side expiry after 60 s.
- `diagnostics.js` (new, injected only into a recorded tab) and background `startDiag` / `endDiag` / `grantFor`;
  cdp Runtime/Network only for a recorded tab; popup "Record this tab".
- Also fixed on the way: `javascript` in cdp mode returned `{}` for a returned promise; evicted Chrome bodies
  explained; a 100 ms pause after attaching (Opera GX stalled the renderer for 5-20 s otherwise; bisected).
- Tests: `nativeDialogSuite` (the "user" answers real dialogs via the browser's own CDP/BiDi: before any action,
  during other agent work, after a failed action, after nested actions, page wrapper added mid-action, after a
  page-events action in an iframe, Disconnect mid-action, 0.3.0 hook repair), `diagSuite` (idle records nothing,
  reads don't start it, metadata vs bodies, 3 MB response with no length, Resource Timing kept, navigation, Stop,
  expiry, Disconnect), popup controls, WebKit page-side dialog checks.

## Also in 0.3.1: screenshots keep your tab in front

`screenshot` no longer switches to a background tab unless the call passes `focus:true`; it validates arguments
first, and discards an image (without caching it) when the visible tab changes during the capture. Roadmap item 1;
test `screenshotFocusSuite` (Chromium debugger and page capture, Firefox).

## Also in 0.3.1: each AI session owns its tabs

`tabs close_mine` closes only the calling session's tabs (never the user's, another session's or an unknown
owner's); `tabs list` tells them apart; action reports list only tabs the action's page opened. Fixed with it: an
agent tab lost its owner after the user closed the Remora tab group. Roadmap item 2; test `ownershipSuite`.

## Also in 0.3.1: every pairing needs your approval

The first extension is no longer trusted automatically: you approve the code its popup shows
(`node setup/pair.mjs approve <code>`, or your AI agent does after you read it the code). A damaged `paired.json` is
never treated as empty; pairing is refused with instructions. Approvals are written atomically; earlier approvals
keep working. Roadmap item 3; tests `test/pairing.mjs` and the browser suites.

## Commands and results (2026-11-26, this machine)

| Command | Result | Evidence type |
|---|---|---|
| `cd server; pnpm test` (runs all below) | all passed | |
| `node test/handover.mjs` | 9 passed | bridge (Node) |
| `node test/e2e-webkit.mjs` | 62 passed | WebKit page harness (not the Safari extension) |
| `node test/e2e.mjs` | 237 passed | Chromium extension integration, Opera GX, cdp and dom |
| `node test/e2e-firefox.mjs` | 112 passed | Playwright Firefox 155 integration (temporary add-on) |
| `npx web-ext lint --source-dir dist/firefox` | 0 errors, 2 warnings | eval (javascript tool, known); Firefox for Android needs 142 for `data_collection_permissions` (Android untested, left as is). Minimum desktop Firefox raised to 140 |
| `node build/package.mjs` and `... firefox`, twice | identical SHA-256: `3acc97e1…f804f` (release, 58 files), `148bbc6f…34c95` (Firefox, 15 files) | reproducible builds |
| Extracted release: `pnpm install --frozen-lockfile`, `--print-token`, `setup/check.mjs`, `browsers.mjs`, `pair.mjs`, daemon on a test port, temp keys | each step behaved as SETUP.md says | release smoke test |

Real Safari: not tested (needs a Mac). Nothing was published, signed or set up persistently.

## Performance (`pnpm run perf`, WebKit page harness, 20 samples, measured)

| What | p50 / p95 | Bytes |
|---|---|---|
| read_page, page with 10,000 interactive elements | 36 / 65 ms | 0.7 kB |
| find on that page (15,000 elements scanned) | 171 / 1,615 ms | 0.1 kB |
| internal state snapshot per action (taken twice) | 1,586 / 1,787 ms | 401 kB (report sent: 18 B) |
| settle on a page that redraws every frame | 747 / 780 ms | |
| 3 MB response, recording with bodies | 47 / 112 ms (33 / 53 not recording) | 391 kB kept for 20 requests |
| idle page Remora never used | no Remora objects, native fetch and confirm | |

The state snapshot is the clear next optimization (docs/roadmap.md, Later).

## Outstanding gaps

- Firefox/Safari: a recorded tab's next page can miss its first milliseconds of console output.
- Chromium keeps response bodies up to 2 MB each; larger ones say so.
- Pages opened before the update keep 0.3.0's passive network/console wrapper until reloaded (nothing reads it).
- Next repairs, features and their tests: docs/roadmap.md.
