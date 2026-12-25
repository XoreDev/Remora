# Setting up Remora by hand

Remora lets an AI app (Claude Code, Claude Desktop, Codex, Cursor, …) read and use the tabs in the browser you
already use, with your sign-ins. It has two parts that talk over a private connection on your own computer:

- **the bridge**, a small Node.js program the AI app starts, and
- **the extension**, which you add to your browser.

Nothing goes over the internet: the extension only talks to `127.0.0.1` (your own computer), and only with a key
that lives in a folder in your home directory.

Would you rather have your AI app do it? Tell it "set up Remora using SETUP.md in this folder". It does everything
except the few clicks a browser keeps for you, and tells you when it's your turn.

About 10 minutes. You need:

- Windows, macOS or Linux
- [Node.js](https://nodejs.org) 20 or newer (check with `node --version`)
- one of: Chrome, Edge, Brave, Vivaldi, Opera, Opera GX, Arc, Firefox 140+, or Safari 16.4+ (Mac with Xcode)

In the commands below, replace `<BRIDGE>` with the full path of the Remora folder, for example
`C:/Users/you/Remora` or `/Users/you/Remora`.

---

## 0. Get Remora

Download `remora-<version>.zip` and extract it to a folder you'll keep, for example `Documents/Remora` (not your
Downloads folder, which you might clean out). The browser runs the extension straight from this folder, so don't
delete it while you use Remora.

## 1. Install the bridge

Open a terminal in the `server` folder inside Remora and run:

```
npm install
```

(`pnpm install` works too.) Then create your keys:

```
node index.mjs --print-token
```

It prints a long code. You don't need to copy it: the extension gets its own key in step 5. Keep it private.

## 2. Connect your AI app

Pick the app you use.

**Claude Code**: run

```
claude mcp add remora --scope user -- node <BRIDGE>/server/index.mjs
```

**Claude Desktop**: open Settings → Developer → Edit Config, and add this inside `"mcpServers"` (create that
section if it's missing), then restart Claude Desktop:

```json
"remora": { "command": "node", "args": ["<BRIDGE>/server/index.mjs"] }
```

**Codex**: add to `~/.codex/config.toml`:

```toml
[mcp_servers.remora]
command = "node"
args = ["<BRIDGE>/server/index.mjs"]
```

**Cursor**: Settings → MCP → Add new server, or add the same JSON as Claude Desktop to `~/.cursor/mcp.json`.

**Anything else that supports MCP**: command `node`, argument `<BRIDGE>/server/index.mjs`, transport stdio.

## 3. Start the bridge

The AI app starts the bridge whenever it runs. To let the browser connect even while no AI app is open, also start
the always-on copy:

- Windows (PowerShell): `Start-Process node -ArgumentList '<BRIDGE>/server/index.mjs','--daemon' -WindowStyle Hidden`
- macOS / Linux: `nohup node <BRIDGE>/server/index.mjs --daemon >/dev/null 2>&1 &`

To start it with your computer, see step 5 of [SETUP.md](../SETUP.md).

## 4. Add the extension to your browser

### Chrome, Edge, Brave, Vivaldi, Opera, Opera GX, Arc

1. Type the extensions page into the address bar:
   `chrome://extensions`, `edge://extensions`, `brave://extensions`, `vivaldi://extensions`, `opera://extensions`
   (Opera and Opera GX) or `arc://extensions`.
2. Turn on **Developer mode** (top right; in Opera it's at the top of the page).
3. Click **Load unpacked** and choose the `extension` folder inside Remora (the folder itself, not the zip).
4. Pin it so the icon stays in the toolbar: click the puzzle-piece icon, then the pin next to **Remora**.

### Firefox

If your download came with `remora-<version>.xpi` (the version Mozilla signed): open it in Firefox (drag it onto a
Firefox window, or File → Open File), click **Add**, and allow it to run on all sites when asked. It stays installed
across restarts. Then go to step 5.

Otherwise, load it as a temporary add-on:

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and choose `dist/firefox/manifest.json` inside Remora.
3. In the tab that opens, click **Allow access to all sites**.

Firefox only keeps add-ons that Mozilla has signed, so it removes this one when it closes: repeat steps 1 to 3
after each restart. (Firefox Developer Edition and Nightly can keep unsigned add-ons: set
`xpinstall.signatures.required` to `false` in `about:config`, then install `dist/firefox` zipped as an `.xpi`.)

### Safari (macOS)

**Option A — Prebuilt Universal `Remora.app` (no Xcode needed):**
1. Download the latest **Remora-macOS-Safari** artifact from the GitHub Actions workflow (or GitHub Releases) and unzip `Remora.app` into `/Applications`.
2. Right-click `Remora.app` → **Open** (or allow in System Settings → Privacy & Security if unsigned), then click **Open Safari Extensions Settings…**.

**Option B — Build locally with Xcode (1 command):**
1. Install Xcode from the App Store.
2. In the Remora folder, run:
   ```sh
   node build/safari-xcode.mjs --build
   ```
   This converts `dist/safari`, automatically patches App Transport Security (`NSAllowsLocalNetworking`) and Sandbox (`com.apple.security.network.client`) so `ws://127.0.0.1:17345` works, compiles Universal `Remora.app` (`arm64` + `x86_64`), and outputs `dist/Remora-macOS-Safari-<version>.zip`.

**Enable in Safari (both options):**
1. In Safari: **Settings → Advanced** → turn on **Show features for web developers**, then **Develop → Allow Unsigned Extensions** (skip this if using a Developer ID signed build).
2. **Settings → Extensions** → turn on **Remora**.
3. Click **Edit Websites…** and set **Other Websites** to **Allow** (otherwise Safari prompts on every domain).
4. Optional always-on bridge at login (macOS LaunchAgent):
   ```sh
   node setup/daemon.mjs install-startup
   ```
5. Optional Apple Silicon Metal GPU voice-note transcription (`mlx-whisper` + Homebrew `ffmpeg`):
   ```sh
   brew install ffmpeg
   node setup/install-audio.mjs
   ```

Safari turns unsigned extensions off after each restart unless signed with an Apple Developer ID, so re-enable **Develop → Allow Unsigned Extensions** when restarting Safari.

## 5. Pair it

The extension opens its setup page when you add it. If you closed it, click the Remora icon in the toolbar.

Click **Get token**. It says **Waiting for approval** and shows a 6-digit code. That's a safety check: any extension
in your browser could ask, so you approve Remora on your computer. In a terminal in the Remora folder run
`node setup/pair.mjs`, check the code listed there is the one in the popup, then:

```
node setup/pair.mjs approve <code>
```

Or tell your AI app the code and ask it to approve it. The status turns green: **Connected**. You do this once per
browser (and again only if you remove the approval).

## 6. Try it

Restart your AI app (or open a new chat/session), then ask it something like:

- "List my open tabs."
- "Open example.com and tell me what's on the page."
- "Fill in the search box on this page with 'running shoes' and press Enter."

---

## Using it

Click the Remora icon for its controls:

| Control | What it does |
|---|---|
| **Disconnect / Connect** | Cuts the AI off from this browser, or lets it back in. Disconnect stays off after a browser restart. |
| **Connect automatically when the browser opens** | On (default): every browser start reconnects, even after Disconnect. Off: it starts disconnected until you press Connect. |
| Settings → **Input method** | **Auto** is best. **Debugger** (Chromium only) gives the most reliable clicks and typing but shows a "started debugging this browser" bar. **Page events** hides that bar; a few sites ignore its clicks. |
| Settings → **Port**, **Bridge token** | Only for unusual setups; Get token fills in the token. |
| **Put the AI's tabs in a "Remora" tab group** | On by default where the browser has tab groups (not Opera or Safari). |
| Settings → **Theme** | Looks only. |

The toolbar badge shows the state: **ON** connected, **…** waiting for the bridge, **KEY** needs Get token.

What the AI can do: list, open, switch and close tabs; read pages; click, type, press keys, scroll, hover and fill
forms; drag things; upload files you name; take screenshots; run JavaScript in a page; wait for something to appear;
answer pop-ups like "Are you sure?" during its own actions; work inside embedded frames. It can read a tab's console
and network requests only after you press **Record this tab** in the popup for that tab (it stops by itself after the
time you pick, or when you press Stop or Disconnect). Outside its own actions, pop-ups work as usual and you answer
them.
The tabs it opens go in a "Remora" tab group (where your browser has them; switch it off in the popup), so you can
see them and close them together. It can't open the browser's own pages (settings, extensions, the web stores).

Keep in mind it acts as you, on sites where you're signed in. Disconnect when you don't want it to.

## When something's wrong

Run `node <BRIDGE>/setup/check.mjs`. It checks each part in turn (bridge running, paired, connected, site access,
what your browser can do) and gives one fix for the first part that fails. Last, it opens a small page that Remora's
bridge serves on your own computer in a background tab, presses its button, reads the result and closes the tab:
proof that clicking and reading work, without visiting any real site. `--no-demo` skips that.

| The popup says | Do this |
|---|---|
| **Waiting for bridge** | The bridge isn't running: start it (step 3) or open your AI app. |
| **Token needed** | Click **Get token**. |
| **Wrong token** | The keys changed: click **Get token** again. |
| **Taken over elsewhere** | Another browser or profile connected after this one. Only one is connected at a time; press **Connect** here to take it back. |
| **Disconnected** | You pressed Disconnect: press **Connect**. |
| **Waiting for approval** | Approve the code it shows: `node setup/pair.mjs approve <code>` (step 5). |

| Your AI app says | Do this |
|---|---|
| It has no browser tools | Restart the app after step 2. In Claude Code, `claude mcp list` should show `remora`. |
| "The browser extension is not connected" | Check the popup (table above). |
| "Remora isn't allowed on this site" | Firefox: click **Allow access to all sites** in the popup. Safari: step 4.5 above. |
| "Cannot control browser-internal page" | It's on a settings page or a web store; go to a normal website. |
| After moving or renaming the Remora folder: `Cannot find package` | Run `npm install` in `server` again, and load the extension again from its new place. |

## Updating

1. Download the new zip and extract it over your Remora folder (replace the files). Your keys and approvals live in
   `.remora` in your home directory, so they stay.
2. Run `npm install` in `server` again.
3. On your browser's extensions page, click the reload icon on Remora (Firefox: **Reload** on `about:debugging`).
4. Restart your AI app.

In Chrome, Edge and the other Chromium browsers, Remora's ID is the same wherever its folder is
(`cogmbhkcekhjofpchejfkmlgpneminli`), so a moved or re-extracted folder doesn't need pairing again.

## Removing it

1. Remove Remora on your browser's extensions page.
2. Remove `remora` from your AI app's settings (Claude Code: `claude mcp remove remora --scope user`).
3. Stop the always-on bridge (end the `node` process running `index.mjs --daemon`), and remove it from your startup
   items if you added it.
4. Delete the `.remora` folder in your home directory.

## Which extensions can connect

`node setup/pair.mjs` lists the extensions you approved and any waiting for approval. `node setup/pair.mjs forget
<origin>` removes one (it's disconnected at once). Remora's privacy policy: [PRIVACY.md](../PRIVACY.md).
