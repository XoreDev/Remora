# Remora 0.4.0: what changed

For the release page (docs/releasing.md, step 4). Details and tests for each item: docs/roadmap.md.

- **Pause: I'll do this part.** A popup button for a login, captcha or payment. Your AI agent can't do anything in
  the browser until you press Resume. Calls already running stop, and after Resume the agent reads the page again
  before it clicks by position. Badge **II**.
- **Share only this tab.** Read-only access to one tab for 5, 15 or 60 minutes. Every other tab and every click,
  keystroke, form, script and navigation is refused, and iframes from other sites are left out of reads. When the
  share ends (time, Stop, Pause, the tab closing or going to another site), Remora pauses instead of giving back
  every tab. Badge **TAB**.
- **Interrupted calls say "outcome unknown".** A call cut off by its deadline, a reconnect or a client leaving now
  ends right away and says whether the action may have happened. `batch` stops at such a step. Nothing is retried.
- **Setup check, step by step.** `node setup/check.mjs` checks the bridge, pairing, connection, pause or share, site
  access and input. It then clicks a button on a local demo page. Each problem comes with its own fix
  (`--no-demo` skips the demo).
- **Fixed:** after Pause or Disconnect, the next action could fail with "Debugger is not attached".

Tests: 650 checks (Chromium 322, Firefox 188, WebKit page code 62, pairing 24, setup check 23, interrupted calls
22, bridge handover 9).
