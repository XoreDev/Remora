#!/usr/bin/env node
// Automated Chrome Web Store, Firefox AMO & Safari release pre-flight compliance linter:
//   1. Version parity across extension/manifest.json & server/package.json
//   2. Every manifest.json permission documented in PRIVACY.md
//   3. Multi-target build validation (dist/chromium, dist/firefox, dist/safari):
//      ensures Chromium-only perms (debugger, tabGroups, tabCapture, offscreen) and offscreen.*
//      never leak into Safari or Firefox
//   4. All extension icons & required runtime files exist and match declared PNG dimensions
//   5. All server modules imported by server/index.mjs are included in build/package.mjs
//   6. Yellow Argon keyword-spam guard on manifest description
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const EXT = path.join(REPO, "extension");

execFileSync(process.execPath, [path.join(HERE, "build.mjs")], { stdio: "ignore" });

const issues = [];
const ok = [];
const assert = (label, cond, detail = "") => {
  if (cond) ok.push(label);
  else issues.push(`${label}${detail ? ": " + detail : ""}`);
};

const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "server", "package.json"), "utf8"));
const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
const privacy = fs.readFileSync(path.join(REPO, "PRIVACY.md"), "utf8");

// 1. Unified version parity across extension, server, npm root package, and every browser target (Chromium, Firefox, Safari)
assert("version parity (manifest === server/package.json === package.json)", manifest.version === pkg.version && manifest.version === rootPkg.version, `manifest=${manifest.version} server=${pkg.version} root=${rootPkg.version}`);
for (const target of ["chromium", "firefox", "safari"]) {
  const tm = JSON.parse(fs.readFileSync(path.join(REPO, "dist", target, "manifest.json"), "utf8"));
  assert(`version parity (dist/${target} === ${manifest.version})`, tm.version === manifest.version, `got ${tm.version}`);
}

// 2. Permission parity with PRIVACY.md
for (const perm of manifest.permissions || []) {
  assert(`PRIVACY.md documents permission "${perm}"`, privacy.includes(`\`${perm}\``), `missing \`${perm}\` in PRIVACY.md`);
}

// 3. Required extension files exist
for (const f of ["background.js", "page.js", "dom.js", "report.js", "overlay.js", "recorder.js", "audio-hook.js", "offscreen.html", "offscreen.js", "popup.html", "popup.js", "sidepanel.html", "sidepanel.js", "bg/activity.js", "bg/shield.js"]) {
  assert(`extension/${f} exists`, fs.existsSync(path.join(EXT, f)));
}

// 4. Icon PNG header dimension check
for (const [size, rel] of Object.entries(manifest.icons || {})) {
  const fp = path.join(EXT, rel);
  if (!fs.existsSync(fp)) { assert(`icon ${rel} exists`, false); continue; }
  const buf = fs.readFileSync(fp);
  const isPng = buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const w = isPng ? buf.readUInt32BE(16) : 0;
  const h = isPng ? buf.readUInt32BE(20) : 0;
  assert(`icon ${rel} is ${size}x${size} PNG`, isPng && w === Number(size) && h === Number(size), `got ${w}x${h}`);
}

// 5. Yellow Argon keyword-spam guard on manifest description (<=132 chars, no parenthetical brand lists)
const desc = String(manifest.description || "");
assert("manifest description <= 132 chars", desc.length > 0 && desc.length <= 132, `${desc.length} chars`);
const brandSpam = /\((?:[^)]*,\s*){3,}[^)]*\)/.test(desc);
assert("manifest description free of keyword-stuffing brand lists", !brandSpam, desc);

// 6. Safari & Firefox target hygiene (zero Chromium-only permissions or offscreen files)
const CHROMIUM_ONLY = ["debugger", "tabGroups", "tabCapture", "offscreen", "sidePanel"];
for (const target of ["safari", "firefox"]) {
  const dir = path.join(REPO, "dist", target);
  const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const leaked = (m.permissions || []).filter((p) => CHROMIUM_ONLY.includes(p));
  assert(`dist/${target} manifest has 0 Chromium-only perms`, leaked.length === 0, leaked.join(", "));
  assert(`dist/${target} omits offscreen.js`, !fs.existsSync(path.join(dir, "offscreen.js")));
  assert(`dist/${target} strips key & minimum_chrome_version`, !("key" in m) && !("minimum_chrome_version" in m));
  assert(`dist/${target} strips listen-tab command`, !m.commands?.["listen-tab"]);
}

// 7. Release package completeness: every local ./foo.mjs imported by server/index.mjs must be in build/package.mjs
const indexSrc = fs.readFileSync(path.join(REPO, "server", "index.mjs"), "utf8");
const pkgSrc = fs.readFileSync(path.join(HERE, "package.mjs"), "utf8");
for (const m of indexSrc.matchAll(/from\s+"\.\/([^"]+)"/g)) {
  assert(`build/package.mjs includes server/${m[1]}`, pkgSrc.includes(`server/${m[1]}`));
}

console.log(JSON.stringify({ ok: issues.length === 0, version: manifest.version, passed: ok.length, issues }, null, 2));
process.exit(issues.length === 0 ? 0 : 1);
