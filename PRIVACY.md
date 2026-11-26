# Remora privacy policy

*Last updated: 26 November 2026*

Remora is a browser extension and a small program (the "bridge") that runs on your own computer. Together they let
an AI app that you choose and install (for example Claude Code, Claude Desktop, Codex or Cursor) read and use the
tabs in your browser.

## What Remora collects

Nothing. Remora has no servers, no accounts, no analytics, no crash reporting and no advertising. Its developers
never receive any data from it.

## What Remora handles, and where it goes

When your AI app asks it to, the extension reads what's needed to do the task: the open tabs' titles and addresses,
the text and controls of a page, screenshots of the visible page, console messages, the page's network requests,
and the result of actions like clicks and typing.

That data goes to **one place only**: the bridge on your own computer, over a connection to `127.0.0.1` (your
computer's internal address). It never goes over the internet from Remora. The extension refuses connections from
web pages, and only talks to a bridge that holds the key you paired it with.

The bridge passes the data to the AI app you connected. What that app does with it (for example, sending it to its
AI model provider) is covered by that app's own privacy policy, not this one. Disconnect Remora (the popup's
**Disconnect** button) whenever you don't want your AI app to see your browser.

## What Remora stores

- In the browser (extension storage, on your computer): the pairing key, the port number, and your settings
  (connect automatically, input method, tab grouping, theme).
- In the `.remora` folder in your home directory: the keys, the list of extensions you approved, and the bridge's
  log file (connection events, no page content).
- In memory while the browser runs: the last console messages and network requests of tabs Remora controls, so the
  AI app can ask for them. They're gone when the tab closes or the browser restarts.

Removing the extension deletes its browser storage. Deleting the `.remora` folder removes the rest.

## Files

The upload tool reads files from your computer only when your AI app names them in a request, and only to put them
into the page it's working on.

## Permissions

The extension asks for access to all websites so it can work on whichever page your AI app needs, and for the
debugger (Chromium browsers) so its clicks and typing behave like a real user's. It uses them only for requests
from your connected AI app. The full list, with reasons, is in [docs/store-listing.md](docs/store-listing.md).

## Children

Remora isn't directed at children and collects no data from anyone.

## Changes

Changes to this policy are published in this file, with the date at the top.

## Contact

Questions: open an issue in the Remora repository.
