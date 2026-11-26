# Store listings

Everything the extension stores ask for, ready to paste. Build the upload files with `node build/package.mjs`
(writes `dist/remora-<browser>-<version>.zip`).

## Listing text

**Name:** Remora

**Summary** (Chrome Web Store limit 132 characters):
> Let your own AI app (Claude, Codex, Cursor…) read and use your browser tabs, over a private connection on your computer.

**Description:**

> Remora connects the AI app you already use (Claude Code, Claude Desktop, Codex, Cursor or any MCP app) to the
> browser you already use, with your sign-ins. Ask your AI to compare prices across your open tabs, fill in a long
> form, sort out your inbox in the browser, or check a web app you're building, and it works in your real tabs.
>
> How it works: a small bridge program runs on your computer, and this extension connects to it over your
> computer's internal network address (127.0.0.1). Nothing goes over the internet from Remora, and it has no
> servers or accounts. You pair it with one click, and you can disconnect at any time from its popup.
>
> What your AI can do: list, open and switch tabs (its own tabs go in a "Remora" group); read pages; click, type,
> scroll, drag and fill forms; upload files you name; answer "Are you sure?" pop-ups; take screenshots; read the
> console and network requests; work inside embedded frames.
>
> Setup: install the bridge from the Remora repository (or ask your AI app to set it up), add this extension, press
> Get token.

**Category:** Developer Tools (Chrome), Productivity (Edge, Opera), Other (Firefox: "Developer Tools").

**Privacy policy URL:** the published copy of `PRIVACY.md`.

**Screenshots** (1280x800): the popup connected; an AI app's chat next to the browser; `docs/themes.png` cropped.
**Icon:** `extension/icons/icon-128.png`.

## Single purpose (Chrome)

> Remora has one purpose: to let an AI app the user installed and connected read and operate the user's browser
> tabs on the user's request, through a bridge program running on the user's own computer.

## Permission justifications

| Permission | Why |
|---|---|
| `tabs` | List, open, switch and close tabs, and read their titles and addresses, when the user's AI app asks. |
| `scripting` | Read a page's content and controls and perform clicks, typing and form input in it. |
| Host access `<all_urls>` | The user decides which sites their AI works on, so the extension can't know them in advance. It acts only on requests from the user's own paired bridge. |
| `debugger` (Chromium) | Sends clicks and key presses the way a real user does, which many sites require; also answers page dialogs and reads console and network activity of tabs the AI is working on. Attached only to tabs the AI acts on. |
| `storage` | Saves the pairing key, port and settings. |
| `alarms` | Reconnects to the bridge on the user's computer if it restarts. |
| `tabGroups` (Chromium) | Puts the tabs the AI opens into a "Remora" group so the user can see and close them. |

## Remote code

> No. All code is in the package. The extension runs JavaScript in pages only when the user's AI app asks it to
> (the `javascript` tool), and that code comes from the user's own computer, not from a server.

## Data use (Chrome Web Store form)

- Collected: none of the listed types are collected by the developer.
- Handled locally: website content, web history (tab titles and URLs), user activity (clicks and typing the AI
  performs). They go only to the bridge on the user's own computer, and from there to the AI app the user chose.
- Certifications: not sold to third parties; not used for unrelated purposes; not used for creditworthiness or
  lending.

## Firefox (addons.mozilla.org)

- The Firefox build declares `data_collection_permissions: { required: ["none"] }`: nothing is sent to the
  developer or any third party; the only destination is the user's own computer (127.0.0.1). **Judgment call:**
  a reviewer may count passing page content to the user's AI app as "website content" transfer. If they ask,
  switch to `required: ["websiteContent", "browsingActivity"]` in `build/build.mjs`; users then see those in the
  install prompt.
- Source code: the package isn't minified or bundled, so no separate source upload is needed.
- Add-on id: `remora@xore.dev` (change it to your own domain before the first upload; it can't change later).
- Self-distribution (signed but not listed) is possible too: upload as "On your own", then the signed `.xpi`
  installs permanently, unlike a temporary add-on.

## Safari (App Store)

Needs an Apple Developer account ($99 a year), a Mac with Xcode, and App Store Connect:
`xcrun safari-web-extension-converter dist/safari --app-name Remora --bundle-identifier <your id>`, then archive
and upload from Xcode. Apple reviews the containing app too: it needs a short window explaining how to turn the
extension on (the converter's template does this).

## Edge and Opera

Edge Add-ons and Opera add-ons accept the Chromium zip as is. Opera reviewers ask for setup steps they can follow:
link `docs/manual-setup.md`.
