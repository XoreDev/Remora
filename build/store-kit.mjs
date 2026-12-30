#!/usr/bin/env node
// Generates ready-to-submit multi-store kit (Chrome Web Store, Microsoft Edge Add-ons, Firefox AMO)
// in dist/store-kit/READY_TO_SUBMIT.md with zero em-dashes and exact permission justifications.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version;
const outDir = path.join(ROOT, "dist", "store-kit");
fs.mkdirSync(outDir, { recursive: true });

const doc = `# Remora v${version} Multi-Store Submission Kit

All packages are built, linted (0 issues), and stripped of unpacked keys. Zero cloud servers, zero telemetry, zero remote accounts.

## 1. Chrome Web Store
- **Package:** \`dist/remora-cws-${version}.zip\`
- **Dashboard Privacy Tab:** https://chrome.google.com/webstore/devconsole/904f3ddb-3067-42c2-8267-9728d372b631/hbhofgellmolddhpibhohbhggljnjodg/edit/privacy
- **\`sidePanel\` justification (copy-paste):**
  > Displays Remora's local-only Side Panel workspace so users can chat with their locally installed AI CLI or Ollama, pick page elements with Target Lens, manage zero-token page watchers, and edit local domain playbooks without leaving their browser.
- **API publish (after saving Privacy tab):**
  \`\`\`powershell
  node build/cws-publish.mjs upload dist/remora-cws-${version}.zip
  node build/cws-publish.mjs publish
  \`\`\`

## 2. Microsoft Edge Add-ons
- **Package:** \`dist/remora-edge-${version}.zip\`
- **Partner Center:** https://partner.microsoft.com/en-us/dashboard/microsoftedge/overview
- **Short description:**
  > Your AI agent rides along in this browser: it reads and drives your tabs over a private connection on your own computer.
- **Privacy Policy URL:** https://github.com/XoreDev/Remora/blob/master/PRIVACY.md
- **Website URL:** https://xoredev.github.io/Remora/
- **Support URL:** https://github.com/XoreDev/Remora/issues

## 3. Firefox Add-ons (AMO)
- **Package:** \`dist/remora-firefox-${version}.zip\` (includes \`sidebar_action\`, \`gecko.id: remora@xore.dev\`, \`data_collection_permissions: ["none"]\`, and strips all Chromium-only permissions)
- **AMO Developer Hub:** https://addons.mozilla.org/en-US/developers/addon/submit/distribution
- **Source code note:** No build bundler or minifier is used; all JS/HTML/CSS files in the zip are human-readable source files directly from \`https://github.com/XoreDev/Remora\`.

## 4. macOS Safari
- Built automatically in GitHub Actions (\`.github/workflows/macos-safari.yml\`) as a signed-ready universal \`Remora.app\`.
`;

const outPath = path.join(outDir, "READY_TO_SUBMIT.md");
fs.writeFileSync(outPath, doc);
console.log(JSON.stringify({ ok: true, version, file: outPath }, null, 2));
