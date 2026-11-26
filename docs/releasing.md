# Releasing Remora

Remora ships as one zip, not through browser stores. Users extract it and load the extension in developer mode.

1. Bump `version` in `extension/manifest.json` and `server/package.json` (and the MCP server's version in
   `server/index.mjs`).
2. Run the tests (README, Test).
3. `node build/package.mjs` writes `dist/remora-<version>.zip`: the extension, the prebuilt Firefox and Safari
   folders, the bridge without `node_modules`, the setup scripts and the docs, all under `remora/`.
4. Publish the zip (for example as a GitHub release asset) with a short list of what changed.

Keep the `key` in `extension/manifest.json`: it gives every unpacked install the same ID
(`cogmbhkcekhjofpchejfkmlgpneminli`), so pairing approvals survive updates and moved folders. Only the public half
exists; nothing secret is needed to load an unpacked extension.

## Firefox: a signed add-on that survives restarts (free)

Firefox removes unsigned add-ons when it closes. Mozilla signs add-ons for free without listing them in its store
("On your own" distribution), and the signed `.xpi` then installs permanently in normal Firefox.

Once, before the first upload: check the add-on id in `build/build.mjs` (`remora@xore.dev`). It can't change after
the first upload. It only has to be unique; it doesn't have to be a domain you own.

Each release:

1. `node build/package.mjs firefox` writes `dist/remora-firefox-<version>.zip`. Mozilla's checker, run locally:
   `npx web-ext lint --source-dir dist/firefox` (0 errors; 1 known warning, below).
2. Sign in at https://addons.mozilla.org/developers/ (a free Mozilla account).
3. First time: **Submit a New Add-on**. Later versions: the add-on's page → **Upload New Version**.
4. Choose **On your own** (not "On this site"), upload the zip.
5. Source code question: **No** (the code isn't minified or bundled).
6. Notes for reviewers, paste:
   > Remora connects the user's own AI app to their browser through a bridge program on the same computer
   > (ws://127.0.0.1 only; nothing is sent to the developer or any third party). The eval in dom.js is the
   > "javascript" tool: it runs code the user's AI app sends from the user's own computer, in the page, only when
   > asked. Setup and source: the Remora zip, README.md and docs/manual-setup.md.
7. Automatic signing usually takes minutes. Download the signed `.xpi` from the version's page and publish it next
   to the release zip as `remora-<version>.xpi`.

Every new version needs a higher `version` in `extension/manifest.json`: Mozilla never signs the same version twice.
Users update by opening the new `.xpi`.

Signing from the command line instead: create API credentials at
https://addons.mozilla.org/developers/addon/api/key/, put them in the environment as `WEB_EXT_API_KEY` and
`WEB_EXT_API_SECRET` (never in the repo), then
`npx web-ext sign --channel=unlisted --source-dir dist/firefox --artifacts-dir dist`.
