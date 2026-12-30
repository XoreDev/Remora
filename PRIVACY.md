# Remora privacy policy

*Last updated: 30 December 2026*

Remora is a browser extension and a small program (the "bridge") that runs on your own computer. Together they let
an AI app that you choose and install (for example Claude Code, Claude Desktop, Codex or Cursor) read and use the
tabs in your browser.

## What Remora collects

Nothing. Remora has no servers, no accounts, no analytics, no crash reporting and no advertising. Its developers
never receive any data from it.

## What Remora handles, and where it goes

When your AI app asks it to, the extension reads what's needed to do the task: the open tabs' titles and addresses,
the text and controls of a page, screenshots of the visible page, and the result of actions like clicks and typing.

A page's **console messages and network requests are not recorded** unless you turn recording on for that tab in
the popup ("Record this tab"), for 5 minutes, 15 minutes or an hour. Your AI app can't turn it on, and asking while
it's off records nothing. Response bodies are kept only if you also tick "Also keep response bodies". Recording ends
when the time is up, when you press Stop, when you press Disconnect, when another browser takes over the
connection, and when the tab closes.

Remora answers a page's pop-ups (alert, confirm, prompt) only while one of its own actions runs in that page and
asked to. At any other time the page's real pop-up appears and your answer is the one the page gets.

Values of password, one-time-code and payment-card fields are never sent in page reads, searches, change reports
or action receipts (README, "Passwords, codes and card numbers", lists exactly which outputs). Screenshots and
code your AI app runs in the page are separate: a screenshot shows what's on screen.

That data goes to **one place only**: the bridge on your own computer, over a connection to `127.0.0.1` (your
computer's internal address). It never goes over the internet from Remora. The extension refuses connections from
web pages, and only talks to a bridge that holds the key you paired it with.

The bridge passes the data to the AI app you connected. What that app does with it (for example, sending it to its
AI model provider) is covered by that app's own privacy policy, not this one. Disconnect Remora (the popup's
**Disconnect** button) whenever you don't want your AI app to see your browser.

## What Remora stores

- In the browser (extension storage, on your computer): the pairing key, the port number, and your settings
  (connect automatically, input method, tab grouping, theme).
- In the `.remora` folder in your home directory: the keys, the list of extensions you approved, optional local
  config (`config.json`), temporary oversized-response spill files (`spill/`, private `0600` permissions, auto-deleted
  after 2 hours), and the bridge's log file (connection events, no page content).
- Optional **Native OS Fallback** (off by default; enabled only if you tick "Native OS fallback" in Settings or run
  `remora init --native`): lets the local Rust native helper read and click browser-restricted pages (`chrome://`,
  Chrome Web Store, browser-owned OS file dialogs) using your OS's built-in local OCR (`Windows.Media.Ocr` / Apple
  Vision). It is strictly scoped to your browser window, hard-blocks password manager windows, obeys Pause
  (`Alt+Shift+P`), and never sends anything over the network.
- Only while you record a tab: its console messages (up to 500, 2,000 characters each) and network requests (up to
  300; response bodies only if you chose them, text only, up to 20 kB each and 1 MB in all). In Chromium browsers
  they're held by the extension; in Firefox and Safari, in that page's own memory. They're deleted when recording
  ends. Clearing them never touches the site's own performance records.

Removing the extension deletes its browser storage. Deleting the `.remora` folder removes the rest.

## Files

The upload tool reads files from your computer only when your AI app names them in a request, and only to put them
into the page it's working on.

## Permissions

All used only for requests from your connected AI app:

| Permission | Why |
|---|---|
| Access to all websites | You decide which sites your AI works on, so Remora can't know them in advance. |
| `tabs` | List, open, switch and close tabs; read their titles and addresses. |
| `scripting` | Read a page's content and controls; click, type and fill forms in it. |
| `debugger` (Chromium) | Clicks and key presses that behave like a real user's; answers a page pop-up when the AI's own action asks it to; console and network activity only for a tab you record. Attached only to tabs the AI works on. |
| `storage` | The pairing key, port and settings. |
| `alarms` | Reconnect to the bridge if it restarts. |
| `tabGroups` (Chromium) | Put the AI's tabs in a "Remora" group. |
| `tabCapture` (Chromium) | Capture audio from a single tab only when you explicitly press "Listen to this tab" (or Alt+Shift+L) for local transcription. |
| `offscreen` (Chromium) | Process user-approved tab audio in a hidden MV3 offscreen document while keeping playback audible in your speakers. |
| `sidePanel` (Chromium) | Show Remora's local-only Side Panel workspace (chat with your local CLI/Ollama, Target Lens, zero-token Watchers, and value-free domain Playbooks). |

## Children

Remora isn't directed at children and collects no data from anyone.

## Changes

Changes to this policy are published in this file, with the date at the top.

## Contact

Questions: open an issue in the Remora repository.
