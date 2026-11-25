# Cross-browser plan: Chromium, Firefox, Safari (full control, not read-only)

Status, 2026-11-25: step 1 and the `dom` driver (step 2) are built; e2e passes on Opera GX with `cdp` and `dom`.
`dist/firefox` and `dist/safari` build but haven't been loaded in those browsers. `bidi` and `os` drivers not started.

## The problem

Clicks and keys today go through `chrome.debugger` (CDP). That gives *trusted* input
(`event.isTrusted === true`), works in background tabs and doesn't move the user's cursor.
Only Chromium browsers have it. Firefox and Safari extensions have no debugger API, so they
need other ways to send real input.

## Input drivers (picked per browser, best available first)

| Driver | How | Trusted? | Browsers | Trade-offs |
|---|---|---|---|---|
| `cdp` | `chrome.debugger` → `Input.dispatch*` | yes | Chrome, Edge, Brave, Vivaldi, Opera, Arc | Shows "debugging this browser" bar |
| `bidi` | Server talks WebDriver BiDi to Firefox started with `--remote-debugging-port`; `input.performActions` | yes | Firefox | User must launch Firefox with the flag (we ship a launcher shortcut); striped URL bar while controlled |
| `os` | Extension reports where the page sits on screen; server sends real mouse/keyboard (Windows `SendInput`, macOS `CGEvent`, Linux `xdotool`/uinput) | yes | any, mainly Safari and Firefox without the flag | Window must be visible and in front; moves the real cursor; macOS needs Accessibility permission |
| `dom` | Content script: `el.click()`, native value setter + `input`/`change`, `execCommand('insertText')`, `form.requestSubmit()` for Enter | no | any | Fails where sites check `isTrusted`, and for native widgets (file pickers, drag, clipboard) |

Every action tool takes optional `driver`, and reports which one it used. Default order:
Chromium `cdp`; Firefox `bidi` → `os` → `dom`; Safari `os` → `dom`.

Screen mapping for `os`: Firefox exposes `window.mozInnerScreenX/Y` (exact content-area origin).
Safari has no equivalent: estimate from `screenX/Y` + `outerWidth-innerWidth` /
`outerHeight-innerHeight`, then calibrate once by clicking a probe element and reading back the
`clientX/Y` it received. Multiply by `devicePixelRatio` for physical pixels.

## Code layout

```
extension/
  core/            shared: connection, page.js snapshots, command router
  drivers/         cdp.js, dom.js, os-bridge.js (asks the server to do OS input)
  platform.js      browser = globalThis.browser ?? chrome; feature detection, internal-URL rules
  manifest.chromium.json / manifest.firefox.json / manifest.safari.json
build/             script that emits dist/chromium, dist/firefox, dist/safari
server/
  drivers/bidi.mjs, os-win.mjs, os-mac.mjs, os-linux.mjs
```

Manifest differences: Firefox MV3 needs `background.scripts` (no service worker) and
`browser_specific_settings.gecko.id`; host permissions are opt-in there, so the popup must ask
for them. Safari needs the extension wrapped in a macOS app
(`xcrun safari-web-extension-converter`). Server origin check must also accept
`moz-extension://` and `safari-web-extension://`.

## Unverified, check first

- Whether a Safari extension's background page may open `ws://127.0.0.1`. If not, it goes through
  native messaging to its containing app, which forwards to the server.
- Whether Firefox's remote agent can be turned on for the user's everyday profile without the
  command-line flag. Assumed no.

## What can be built and tested where

- Windows (this PC): Chromium `cdp`, Firefox (`bidi`, `os` via `SendInput`, `dom`). Needs Firefox
  and `web-ext` installed.
- macOS only: everything Safari, plus `os-mac`. Needs a Mac with Xcode. Shipping to other
  people needs an Apple Developer account ($99/yr); unsigned local testing needs
  Safari → Develop → Allow Unsigned Extensions, which resets on each Safari launch.

## Order

1. git init; split extension into core + drivers + platform; build script; rebrand. Chromium e2e still green.
2. `dom` driver (works everywhere, baseline), with e2e on Chromium forcing `driver: "dom"`.
3. Firefox: manifest, `os-win` driver, `bidi` driver, launcher; e2e in a throwaway Firefox profile.
4. Token work from the release plan (change summaries after actions, scaled-down screenshots, trimmed `tabs_list`, `wait_for`, `batch`).
5. Safari: converter project, `os-mac`, calibration, on a Mac.
