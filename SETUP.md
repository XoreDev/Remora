# SETUP.md: instructions for an AI agent

The user said something like "set up Remora" or "connect my browser". You, the agent, do every step you can.
Only the steps marked **USER** need the user's hands: browsers don't let programs turn on developer mode, load an
unpacked extension, or press the extension's pairing button.

Work through the steps in order. Every step can be run again safely: check first, skip what's already done.
Tell the user in one line what you're doing at each step. Don't paste long logs.

```
AI app ──MCP (stdio)──▶ server/index.mjs ──ws://127.0.0.1:17345──▶ browser extension ──▶ the user's tabs
```

Below, `<BRIDGE>` is the absolute path of the folder that holds this file. Use forward slashes in config files,
on Windows too. A person setting it up by hand should read [docs/manual-setup.md](docs/manual-setup.md) instead.

---

## 0. Make sure Remora is in a folder they'll keep

Remora comes as `remora-<version>.zip`, and the browser runs the extension from the extracted folder. If this file
is in a temporary place (Downloads, a temp or zip-preview folder), ask where to keep it (suggest
`Documents/Remora`), move the whole folder there, and use that path as `<BRIDGE>` from now on.

## 1. Check Node.js

Run `node --version`. It must be 20 or newer.

- Missing or older: tell the user, then install it with their consent:
  - Windows: `winget install OpenJS.NodeJS.LTS`
  - macOS: `brew install node`
  - Linux: the distro package manager or nodejs.org.
  After installing, open a new shell so `node` is on PATH.

## 2. Install the server's dependencies

In `<BRIDGE>/server`:

- `pnpm-lock.yaml` is committed, so use `pnpm install` if pnpm exists.
- Otherwise `npm install`.
- If the folder was moved or renamed after an earlier install, run the install again: pnpm's links point at the old
  path, and the server fails with `Cannot find package '@modelcontextprotocol/sdk'`. Without a terminal, pnpm asks
  before replacing `node_modules`; set `CI=true` for that one command.

Check: `<BRIDGE>/server/node_modules/ws` exists.

## 3. Create the keys

Run `node <BRIDGE>/server/index.mjs --print-token > <null device>` (`$null` in PowerShell, `/dev/null` elsewhere).

This creates `~/.remora/token` and `~/.remora/extension-token` if they're missing. Don't print the
token in chat, don't put it in a URL or a page, and don't put it in any config file. The server reads it from disk
by itself.

## 4. Register the MCP server with the user's AI app

Register it with the app you're running in. Ask whether they use other AI apps too, and register those they name.
Use the name `remora` (keep an existing entry if one already points at `<BRIDGE>/server/index.mjs`, whatever its
name). Command: `node`, args: `["<BRIDGE>/server/index.mjs"]`.

| App | How |
|---|---|
| Claude Code | `claude mcp add remora --scope user -- node <BRIDGE>/server/index.mjs` (check with `claude mcp list`) |
| Claude Desktop | Add to `mcpServers` in `claude_desktop_config.json`: Windows `%APPDATA%\Claude\`, macOS `~/Library/Application Support/Claude/` |
| Codex | Add to `~/.codex/config.toml`: `[mcp_servers.remora]` with `command = "node"` and `args = ["<BRIDGE>/server/index.mjs"]` |
| Cursor | Add to `mcpServers` in `~/.cursor/mcp.json` |
| Anything else | The same command and args in that app's MCP settings, stdio transport |

JSON form for the apps that use `mcpServers`:

```json
"remora": { "command": "node", "args": ["<BRIDGE>/server/index.mjs"] }
```

Edit JSON and TOML files by merging into what's there. Never overwrite the file, and keep the user's other servers.

## 5. Start the always-on bridge

Start it detached so the browser can connect before any AI session runs:

- Windows (PowerShell): `Start-Process node -ArgumentList '<BRIDGE>/server/index.mjs','--daemon' -WindowStyle Hidden`
- macOS / Linux: `nohup node <BRIDGE>/server/index.mjs --daemon >/dev/null 2>&1 &`

If one is already running with the same or newer code, the new copy exits by itself. Check
`~/.remora/daemon.log` for `hub listening on 127.0.0.1:17345`.

Then ask: "Start the bridge when the computer starts?" Only on a yes, add a login item:

- Windows: a shortcut in the Startup folder:
  ```powershell
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut("$([Environment]::GetFolderPath('Startup'))\Remora bridge.lnk")
  $s.TargetPath = (Get-Command node).Source; $s.Arguments = '"<BRIDGE>/server/index.mjs" --daemon'; $s.WindowStyle = 7; $s.Save()
  ```
- macOS: a LaunchAgent in `~/Library/LaunchAgents/dev.remora.bridge.plist` running `node <BRIDGE>/server/index.mjs --daemon`
  with `RunAtLoad` true, then `launchctl load` it.
- Linux: a systemd user service (`~/.config/systemd/user/remora.service`, `ExecStart=node <BRIDGE>/server/index.mjs --daemon`),
  then `systemctl --user enable --now remora`.

## 6. Find the user's browsers and ask which one

**Already installed from the Chrome Web Store?** Ask the user first (or check if they mentioned installing Remora from
the Chrome Web Store: `https://chromewebstore.google.com/detail/remora/hbhofgellmolddhpibhohbhggljnjodg`). If they
already installed the store extension in their browser, **skip steps 6 and 7 completely** (no Developer mode or Load
unpacked needed) — just ask them to pin Remora to their toolbar and jump straight to **Step 8 (Pair)**.

If they use a Chromium browser and haven't installed the extension yet, you can offer them the Chrome Web Store link
above as the easiest option, or walk them through loading `extension/` unpacked below.

Otherwise, run `node <BRIDGE>/setup/browsers.mjs`. It prints the installed browsers as JSON, the default one first:
`id`, `name`, `engine` (chromium, firefox or safari), `isDefault`, `extensionsPage`, `loadFolder`.

Show the user a short numbered list of the names, mark the default, and ask which browser Remora should go in
(the one with their sign-ins is usually best). Don't pick for them unless only one is installed.

- More than one is fine (repeat steps 7 and 8 for each), but only one is connected at a time: the browser that
  connected last takes over, and the other one's popup shows "Taken over elsewhere" until they press Connect there.
- Firefox: tell them before you start that Firefox removes unsigned add-ons at every restart, so step 7b comes back
  each time they open Firefox.
- Safari: only on a Mac with Xcode and Safari 16.4 or newer.
- Not in the list (a portable browser, say): ask for its name, and use the Chromium steps for any browser built
  on Chromium.

## 7. Load the extension (USER)

Give the steps short and numbered, one browser at a time. You put each thing they need on the clipboard right
before they need it, so they only ever paste:

- `node <BRIDGE>/setup/browsers.mjs --copy page <id>` copies the extensions page address.
- `node <BRIDGE>/setup/browsers.mjs --copy folder <id>` builds the extension for that browser if needed and copies
  the folder (Firefox: its `manifest.json`).

If the output says `"ok": false`, there's no clipboard tool: show them the `copied` text to copy themselves.
Browsers don't open their own pages from the command line, so don't try to open them for the user.

### 7a. Chromium browsers (Chrome, Edge, Brave, Vivaldi, Opera, Opera GX, Arc)

1. You: `--copy page <id>`. USER: in that browser, click the address bar, paste, press Enter.
2. USER: turn on **Developer mode** (a switch at the top right; in Opera and Opera GX it's at the top of the page).
3. You: `--copy folder <id>`. USER: click **Load unpacked**, click the folder dialog's address bar, paste, press
   Enter, then **Select Folder**.
4. USER: pin it: the puzzle-piece icon in the toolbar, then the pin next to Remora.

### 7b. Firefox

If there's a signed `remora-*.xpi` next to `<BRIDGE>` or in it: copy its path (`Set-Clipboard` / `pbcopy`), and the
USER opens it in Firefox (File → Open File, paste, Enter), clicks **Add**, and allows all sites. It survives
restarts. Otherwise, the temporary add-on:

1. You: `--copy page firefox`. USER: paste it into the address bar, press Enter.
2. You: `--copy folder firefox`. USER: click **Load Temporary Add-on…**, paste the path into the file dialog, press Enter.
3. USER: in the setup tab that opens, click **Allow access to all sites**.

### 7c. Safari (Mac with Xcode, Safari 16.4 or newer)

1. You run: `node <BRIDGE>/build/build.mjs safari`, then
   `xcrun safari-web-extension-converter <BRIDGE>/dist/safari --macos-only --app-name Remora --bundle-identifier dev.remora.Remora --no-open --no-prompt --project-location <BRIDGE>/dist/safari-app`.
2. You run: `xcodebuild -list -project <BRIDGE>/dist/safari-app/Remora/Remora.xcodeproj` to see the scheme name, then
   `xcodebuild -project <BRIDGE>/dist/safari-app/Remora/Remora.xcodeproj -scheme <scheme> -configuration Debug build`
   (or tell the user to open the project in Xcode and press Run). Open the built `Remora.app` once.
3. USER, in Safari: Settings → Advanced → **Show features for web developers**; Develop → **Allow Unsigned
   Extensions** (asks for their password); Settings → Extensions → turn **Remora** on.
4. USER: Settings → Extensions → Remora → **Edit Websites…** → set **Other Websites** to **Allow**. Otherwise Safari
   asks site by site, and the agent can't read or click a page until it's allowed.

Safari turns unsigned extensions off at every launch: step 3's Allow Unsigned Extensions comes back each time.

## 8. Pair (USER clicks, you approve)

On first install the extension opens its setup page in a new tab. If it didn't, they click the toolbar icon.

They click **Get token**. The popup shows **Waiting for approval** with a 6-digit code: every extension needs the
user's approval, the first one too. Ask the user to read you the code in Remora's popup, run
`node <BRIDGE>/setup/pair.mjs` and check the same code is listed, and only if they match run
`node <BRIDGE>/setup/pair.mjs approve <code>`. The status turns **Connected**. Never approve a code the user didn't
read to you from Remora's popup: another extension may be asking. If the user says no, `deny <code>`.

- **Waiting for bridge** or **The bridge didn't answer**: the bridge from step 5 isn't running. Start it again.
- **Wrong token**: the keys in `~/.remora` changed. Click **Get token** again.
- **The list of approved browsers ... is damaged**: `node <BRIDGE>/setup/pair.mjs` prints what's wrong with
  `~/.remora/paired.json`. Tell the user; with their OK, delete that file and pair again (this step).

## 9. Check it works

Run `node <BRIDGE>/setup/check.mjs`. It checks each part in order and prints JSON: `checks` lists bridge, paired,
connected, notPaused, siteAccess, capabilities and demo, each with `ok` and, if it failed, the one `fix` for it (parts after a
failure say "not checked"). The demo opens the bridge's own page (`http://127.0.0.1:<port>/demo`) in a background
tab, clicks its button, reads the result and closes the tab, so nothing personal is visited. It exits 0 only when
every part passes; otherwise `problem` and `fix` name the first failure. Tell the user before running it that a tab
will open and close by itself; `--no-demo` skips that part. `capabilities` also says what this browser can do (trusted
input or page events, tab groups, how dialogs are answered): pass that on when it explains a difference the user will
notice.

The MCP tools only appear in a new session of the AI app. Tell the user to restart the app (or open a new
session) and ask it to "list my open tabs".

## 10. Finish

Tell the user in two or three lines: which app it's registered in, which browser is connected, and what they'll need
to redo (Firefox: load it again after every restart; Safari: Allow Unsigned Extensions after every launch).

---

## Rules for the agent

- Don't change browser settings, flags or profiles yourself, and don't use screen control to click Developer mode or
  Load unpacked for the user. Those are theirs to click.
- Don't launch browsers with `--load-extension` or a separate profile as a shortcut: the extension must go into the
  profile the user actually uses, with their sign-ins.
- Never print, paste or upload the token. It stays in `~/.remora/`.
- Approve a pairing code only after the user confirms it's the one in Remora's popup.
- Don't install anything (Node, pnpm, browsers, login items) without the user's OK.
- If a step fails, say exactly which step, the error line, and what you'll try next. Don't skip to the end.

## Update

1. Extract the new zip over `<BRIDGE>` (replace the files; the keys in `~/.remora` stay), then step 2 again.
2. The next AI session or `--daemon` start takes over with the new code by itself.
3. USER: on the extensions page, click the reload icon on Remora (Firefox: Reload on `about:debugging`).

Chromium browsers give Remora the same ID wherever its folder is (`cogmbhkcekhjofpchejfkmlgpneminli`, from the
manifest's `key`), so moving the folder doesn't need a new approval. Installs from before 0.3.0 had a different ID:
they ask for approval once (step 8), and `node <BRIDGE>/setup/pair.mjs forget <old origin>` removes the old one.

## Uninstall

1. Remove the extension on the browser's extensions page (USER).
2. Remove the `remora` entry from each AI app's config (`claude mcp remove remora --scope user` for Claude Code).
3. Stop the bridge: end the `node … index.mjs --daemon` process, and remove the login item if step 5 added one.
4. Delete `~/.remora/` to remove the keys and pairing history.
