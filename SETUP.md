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
on Windows too.

---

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

Ask which apps they use if it isn't obvious. Register under the name `remora` (keep an existing entry if one
already points at `<BRIDGE>/server/index.mjs`, whatever its name). Command: `node`, args: `["<BRIDGE>/server/index.mjs"]`.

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

Optional: if the user wants it to start with the computer, ask first, then add a login item (Windows: a shortcut in
`shell:startup` running the command above; macOS: a LaunchAgent; Linux: a systemd user service).

## 6. Pick the browser and its build

Ask which browser they use day to day (the one with their sign-ins).

| Browser | Load this folder | Extensions page |
|---|---|---|
| Chrome, Edge, Brave, Vivaldi, Opera, Opera GX, Arc | `<BRIDGE>/extension` | `chrome://extensions`, `edge://extensions`, `brave://extensions`, `vivaldi://extensions`, `opera://extensions` |
| Firefox 128+ | `<BRIDGE>/dist/firefox` (run `node <BRIDGE>/build/build.mjs firefox` first) | `about:debugging#/runtime/this-firefox` |
| Safari | macOS only, see step 7c | |

## 7. Load the extension (USER)

Copy the folder path to the clipboard for them (`Set-Clipboard` on Windows, `pbcopy` on macOS), then give these
steps, short and numbered.

### 7a. Chromium browsers

1. Open the extensions page from the table above (type it in the address bar).
2. Turn on **Developer mode** (top right; in Opera it's at the top of the page).
3. Click **Load unpacked** and pick the folder (paste the copied path into the folder dialog's address bar).

### 7b. Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `<BRIDGE>/dist/firefox/manifest.json`.
3. In the tab it opens, click **Allow access to all sites**.

Tell them: Firefox removes temporary add-ons when it closes, so this step comes back after every restart until the
add-on is signed and published.

### 7c. Safari (Mac with Xcode, Safari 16.4 or newer)

1. You run: `xcrun safari-web-extension-converter <BRIDGE>/dist/safari --macos-only` (after `node <BRIDGE>/build/build.mjs safari`).
2. USER: build and run the app in Xcode, then in Safari: Settings → Advanced → **Show features for web developers**,
   Develop → **Allow Unsigned Extensions**, and turn the extension on in Settings → Extensions.
3. USER: in Settings → Extensions → Remora → **Edit Websites…**, set **Other Websites** to **Allow**. Safari grants
   site access one site at a time otherwise. Without it, the agent can't read or click pages, and tab titles and URLs
   come back empty.

Safari turns unsigned extensions off at every launch.

## 8. Pair (USER, one click)

On first install the extension opens its settings in a new tab. If it didn't, they click the extension's toolbar
icon (pin it from the puzzle-piece menu).

They click **Get token**. The status turns **Connected**.

- **Waiting for bridge**: the daemon from step 5 isn't running. Start it again.
- **Wrong token**: the keys in `~/.remora` changed. Click **Get token** again.

## 9. Check it works

The MCP tools only appear in a new session of the AI app, so first check from the shell. In `<BRIDGE>/server`:

```
node -e "const W=require('ws'),fs=require('fs'),os=require('os'),p=require('path');const s=new W('ws://127.0.0.1:17345');s.on('open',()=>s.send(JSON.stringify({type:'hello',role:'client',token:fs.readFileSync(p.join(os.homedir(),'.remora','token'),'utf8').trim()})));s.on('message',r=>{const m=JSON.parse(r);if(m.type==='welcome')return s.send(JSON.stringify({id:1,method:'__status'}));if(m.id===1){console.log(JSON.stringify(m.result));process.exit(0)}});s.on('error',()=>{console.log('bridge not running');process.exit(1)});setTimeout(()=>{console.log('no answer');process.exit(1)},5000)"
```

Pass: the output shows the extension connected (its browser and version). Then tell the user to restart their AI
app (or open a new session) and ask it to call the `status` tool, or try "list my open tabs".

## 10. Finish

Tell the user in two or three lines: which app it's registered in, which browser is connected, and what they'll need
to redo (Firefox and Safari: after every browser restart).

---

## Rules for the agent

- Don't change browser settings, flags or profiles yourself, and don't use screen control to click Developer mode or
  Load unpacked for the user. Those are theirs to click.
- Never print, paste or upload the token. It stays in `~/.remora/`.
- Don't install anything (Node, pnpm, browsers) without the user's OK.
- If a step fails, say exactly which step, the error line, and what you'll try next. Don't skip to the end.

## Uninstall

1. Remove the extension on the browser's extensions page (USER).
2. Remove the `remora` entry from each AI app's config (`claude mcp remove remora --scope user` for Claude Code).
3. Stop the daemon: end the `node … index.mjs --daemon` process.
4. Delete `~/.remora/` to remove the keys and pairing history.
