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

## Optional: a Firefox add-on that survives restarts

Firefox removes unsigned add-ons when it closes. Mozilla signs add-ons for free without listing them: upload
`dist/firefox` (zipped) at addons.mozilla.org → Submit a New Add-on → "On your own". The signed `.xpi` it gives back
installs permanently in normal Firefox; put it in the release next to the zip. The add-on id (`remora@xore.dev` in
`build/build.mjs`) can't change after the first upload, so set your own domain first. The Firefox build already
declares `data_collection_permissions: none` (nothing goes to the developer or any third party).
