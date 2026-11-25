#!/usr/bin/env node
// Emits one extension folder per browser family from extension/ (which loads unpacked in Chromium as is).
//   node build/build.mjs            -> dist/chromium, dist/firefox, dist/safari
//   node build/build.mjs firefox    -> just dist/firefox
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "extension");
const base = JSON.parse(fs.readFileSync(path.join(src, "manifest.json"), "utf8"));

const withoutDebugger = (perms) => perms.filter((p) => p !== "debugger");

const targets = {
  chromium: (m) => m,
  firefox: (m) => {
    const { minimum_chrome_version, ...rest } = m;
    return {
      ...rest,
      permissions: withoutDebugger(m.permissions),
      // Firefox MV3 has no extension service workers; it runs background scripts as an event page.
      background: { scripts: ["background.js"], type: "module" },
      browser_specific_settings: { gecko: { id: "agent-bridge@xore.dev", strict_min_version: "128.0" } },
    };
  },
  safari: (m) => {
    const { minimum_chrome_version, ...rest } = m;
    return {
      ...rest,
      permissions: withoutDebugger(m.permissions),
      background: { scripts: ["background.js"], type: "module", persistent: false },
    };
  },
};

const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : Object.keys(targets)) {
  if (!targets[name]) throw new Error(`Unknown target ${name}; use ${Object.keys(targets).join(", ")}`);
  const out = path.join(root, "dist", name);
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(src, out, { recursive: true, filter: (p) => path.basename(p) !== "manifest.json" });
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(targets[name](base), null, 2) + "\n");
  console.log(`built dist/${name}`);
}
