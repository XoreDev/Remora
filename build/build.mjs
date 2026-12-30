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

// Firefox and Safari: no debugger, tabGroups, tabCapture, offscreen or sidePanel APIs.
const CHROMIUM_ONLY_PERMS = new Set(["debugger", "tabGroups", "tabCapture", "offscreen", "sidePanel"]);
const CHROMIUM_ONLY_FILES = new Set(["offscreen.html", "offscreen.js"]);
const withoutChromiumOnly = (perms) => perms.filter((p) => !CHROMIUM_ONLY_PERMS.has(p));
const stripChromiumCommands = (cmds) => {
  if (!cmds || typeof cmds !== "object") return cmds;
  const { "listen-tab": _drop, ...rest } = cmds;
  return rest;
};
// Firefox's default MV3 policy adds upgrade-insecure-requests, which turns ws://127.0.0.1 into
// wss:// and the connection fails. Keep the default script rule, allow plain ws only to localhost.
const LOCAL_WS_CSP = { extension_pages: "script-src 'self'; connect-src 'self' ws://127.0.0.1:*" };

const targets = {
  chromium: (m) => m,
  // "key" fixes the Chromium extension ID for unpacked loads (the same ID wherever the folder is); the
  // other browsers have their own ids.
  firefox: (m) => {
    const { minimum_chrome_version, key, side_panel, ...rest } = m;
    return {
      ...rest,
      permissions: withoutChromiumOnly(m.permissions),
      commands: stripChromiumCommands(m.commands),
      sidebar_action: { default_panel: "sidepanel.html", default_title: "Remora" },
      // Firefox MV3 has no extension service workers; it runs background scripts as an event page.
      background: { scripts: ["background.js"], type: "module" },
      content_security_policy: LOCAL_WS_CSP,
      // Firefox 140+ asks add-ons to declare data they send out. Remora sends nothing to its developer or
      // any third party: only to the bridge on the user's own computer (PRIVACY.md).
      browser_specific_settings: { gecko: { id: "remora@xore.dev", strict_min_version: "140.0", data_collection_permissions: { required: ["none"] } } },
    };
  },
  safari: (m) => {
    const { minimum_chrome_version, key, side_panel, ...rest } = m;
    return {
      ...rest,
      permissions: withoutChromiumOnly(m.permissions),
      commands: stripChromiumCommands(m.commands),
      // MV3 background pages are always non-persistent in Safari; "persistent" is an MV2-only key there.
      // Floor is Safari 16.4: storage.session, scripting.registerContentScripts and module backgrounds.
      background: { scripts: ["background.js"], type: "module" },
      content_security_policy: LOCAL_WS_CSP,
    };
  },
};

const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : Object.keys(targets)) {
  if (!targets[name]) throw new Error(`Unknown target ${name}; use ${Object.keys(targets).join(", ")}`);
  const out = path.join(root, "dist", name);
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(src, out, {
    recursive: true,
    filter: (p) => {
      const baseName = path.basename(p);
      if (baseName === "manifest.json") return false;
      if (name !== "chromium" && CHROMIUM_ONLY_FILES.has(baseName)) return false;
      return true;
    },
  });
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(targets[name](base), null, 2) + "\n");
  console.log(`built dist/${name}`);
}
