#!/usr/bin/env node
// Automated macOS Safari Web Extension packager for Remora.
// Converts dist/safari into a signed/ad-hoc-signed Universal Remora.app via Apple's
// safari-web-extension-converter + xcodebuild, automatically patching ATS localhost WebSocket
// permissions, App Sandbox network client entitlements, and the Remora host app onboarding UI.
//
// Usage:
//   node build/safari-xcode.mjs --check   Verify dist/safari manifest & helpers (any OS)
//   node build/safari-xcode.mjs           Generate patched Xcode project in dist/safari-app/
//   node build/safari-xcode.mjs --build   Generate, compile Universal Remora.app, and zip dist/Remora-macOS-Safari-<version>.zip
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const SAFARI_EXT = path.join(DIST, "safari");
const PROJECT_DIR = path.join(DIST, "safari-app");
const DERIVED_DIR = path.join(DIST, "safari-derived");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version;
const BUNDLE_ID = process.env.REMORA_BUNDLE_ID || "dev.remora.Remora";
const ARGS = new Set(process.argv.slice(2));
const DO_BUILD = ARGS.has("--build");
const CHECK_ONLY = ARGS.has("--check");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: false, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited with code ${r.status}`);
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function plistBuddy(file, expr) {
  return spawnSync("/usr/libexec/PlistBuddy", ["-c", expr, file], { stdio: "pipe", encoding: "utf8" });
}

function patchInfoPlist(file) {
  // Allow ws://127.0.0.1:17345 local bridge traffic under macOS App Transport Security (ATS).
  if (fs.existsSync("/usr/libexec/PlistBuddy")) {
    plistBuddy(file, "Add :NSAppTransportSecurity dict");
    const set = plistBuddy(file, "Set :NSAppTransportSecurity:NSAllowsLocalNetworking true");
    if (set.status !== 0) {
      const add = plistBuddy(file, "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true");
      if (add.status !== 0) throw new Error(`PlistBuddy failed on ${file}: ${add.stderr}`);
    }
    const lint = spawnSync("plutil", ["-lint", file], { stdio: "pipe", encoding: "utf8" });
    if (lint.status !== 0) throw new Error(`plutil lint failed on ${file}: ${lint.stderr || lint.stdout}`);
    return;
  }
  // Fallback pure-JS XML patch (used only if PlistBuddy is absent).
  let xml = fs.readFileSync(file, "utf8");
  if (!xml.includes("NSAllowsLocalNetworking")) {
    xml = xml.replace(
      /<\/dict>\s*<\/plist>\s*$/,
      "  <key>NSAppTransportSecurity</key>\n  <dict>\n    <key>NSAllowsLocalNetworking</key>\n    <true/>\n  </dict>\n</dict>\n</plist>\n",
    );
    fs.writeFileSync(file, xml, "utf8");
  }
}

function patchEntitlements(file) {
  // Allow outbound WebSocket connections to 127.0.0.1 inside the macOS App Sandbox.
  if (fs.existsSync("/usr/libexec/PlistBuddy")) {
    const set = plistBuddy(file, "Set :com.apple.security.network.client true");
    if (set.status !== 0) {
      const add = plistBuddy(file, "Add :com.apple.security.network.client bool true");
      if (add.status !== 0) throw new Error(`PlistBuddy failed on ${file}: ${add.stderr}`);
    }
    const lint = spawnSync("plutil", ["-lint", file], { stdio: "pipe", encoding: "utf8" });
    if (lint.status !== 0) throw new Error(`plutil lint failed on ${file}: ${lint.stderr || lint.stdout}`);
    return;
  }
  let xml = fs.readFileSync(file, "utf8");
  if (!xml.includes("com.apple.security.network.client")) {
    xml = xml.replace(
      /<\/dict>\s*<\/plist>\s*$/,
      "  <key>com.apple.security.network.client</key>\n  <true/>\n</dict>\n</plist>\n",
    );
    fs.writeFileSync(file, xml, "utf8");
  }
}

function patchPbxproj(file) {
  // Xcode 16/26+ synthesizes sandbox entitlements from project.pbxproj build settings rather than
  // static .entitlements files. Ensure Outgoing Network Connections (com.apple.security.network.client)
  // is enabled and MARKETING_VERSION stays locked to Remora's unified version.
  let txt = fs.readFileSync(file, "utf8");
  let changed = false;
  if (!txt.includes("ENABLE_OUTGOING_NETWORK_CONNECTIONS")) {
    const next = txt.replace(/ENABLE_APP_SANDBOX = YES;/g, "ENABLE_APP_SANDBOX = YES;\n\t\t\t\tENABLE_OUTGOING_NETWORK_CONNECTIONS = YES;");
    if (next !== txt) { txt = next; changed = true; }
  }
  const verNext = txt.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${VERSION};`);
  if (verNext !== txt) { txt = verNext; changed = true; }
  if (changed) fs.writeFileSync(file, txt, "utf8");
  return changed;
}

function patchMainHtml(file) {
  const orig = fs.readFileSync(file, "utf8");
  // Preserve Apple's generated <head> links/scripts (Style.css, Script.js) so the native
  // Safari extension state & Open Safari Extensions Settings button work across Xcode versions.
  const headMatch = orig.match(/<head>([\s\S]*?)<\/head>/i);
  const headInner = headMatch ? headMatch[1] : '<meta charset="utf-8"><script src="../Script.js" defer></script>';
  const customStyle = `<style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; padding: 28px 24px;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
      background: #0d0d11; color: #f4f4f6; text-align: center;
    }
    .logo {
      width: 56px; height: 56px; border-radius: 14px; margin-bottom: 14px;
      background: linear-gradient(145deg, #ef4444, #991b1b);
      display: flex; align-items: center; justify-content: center;
      font-weight: 800; font-size: 28px; color: #fff;
      box-shadow: 0 10px 28px rgba(239, 68, 68, 0.35);
    }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    .sub { margin: 0 0 18px; color: #a1a1aa; max-width: 340px; }
    .steps {
      width: 100%; max-width: 360px; text-align: left;
      background: #16161d; border: 1px solid #272732; border-radius: 12px;
      padding: 14px 16px; margin: 0 0 18px; list-style: none;
    }
    .steps li { margin: 7px 0; color: #d4d4dc; }
    .steps b { color: #fff; }
    .state-on, .state-off, .state-unknown { margin: 0 0 14px; font-weight: 600; }
    .state-on { color: #4ade80; }
    .state-off { color: #fca5a5; }
    .state-unknown { color: #d4d4dc; }
    button.open-preferences {
      border: 0; border-radius: 10px; padding: 10px 18px;
      background: #dc2626; color: #fff; font: inherit; font-weight: 600;
      cursor: pointer; box-shadow: 0 6px 20px rgba(220, 38, 38, 0.35);
    }
    button.open-preferences:hover { filter: brightness(1.08); }
    .ver { margin-top: 14px; font-size: 11px; color: #71717a; }
  </style>`;
  const html = `<!DOCTYPE html>
<html>
<head>${headInner}${customStyle}</head>
<body>
  <div class="logo">R</div>
  <h1>Remora for Safari</h1>
  <p class="sub">Private localhost bridge so your AI assistant can work inside your real Safari tabs.</p>
  <p class="platform-mac state-unknown">Turn on Remora in Safari Extensions Settings.</p>
  <p class="platform-mac state-on">Remora is enabled in Safari. Open the toolbar icon to connect.</p>
  <p class="platform-mac state-off">Remora is currently turned off in Safari Extensions Settings.</p>
  <ol class="steps">
    <li><b>1.</b> Click <b>Open Safari Extensions Settings</b> below and check <b>Remora</b>.</li>
    <li><b>2.</b> Click <b>Edit Websites…</b> and set Other Websites to <b>Allow</b> (or allow per site).</li>
    <li><b>3.</b> Start the bridge in Terminal: <code>node setup/daemon.mjs start</code>.</li>
  </ol>
  <button class="platform-mac open-preferences">Open Safari Extensions Settings…</button>
  <div class="ver">Remora v${VERSION} · 127.0.0.1 local bridge</div>
</body>
</html>
`;
  fs.writeFileSync(file, html, "utf8");
}

// 1. Always build fresh dist/safari first.
execFileSync(process.execPath, [path.join(ROOT, "build", "build.mjs"), "safari"], { stdio: "inherit" });
const manifest = JSON.parse(fs.readFileSync(path.join(SAFARI_EXT, "manifest.json"), "utf8"));
const badPerms = ["debugger", "tabGroups", "tabCapture", "offscreen"].filter((p) => (manifest.permissions || []).includes(p));
if (badPerms.length) {
  console.error(`[safari-xcode] dist/safari/manifest.json contains Chromium-only permissions: ${badPerms.join(", ")}`);
  process.exit(1);
}
if (CHECK_ONLY) {
  console.log(`[safari-xcode] check OK: dist/safari v${VERSION} (${(manifest.permissions || []).join(", ")})`);
  process.exit(0);
}

if (process.platform !== "darwin") {
  console.error("[safari-xcode] Building Remora.app requires macOS with Xcode installed (or run via GitHub Actions macos-safari.yml).");
  console.error("[safari-xcode] Clean dist/safari/ is ready at:", SAFARI_EXT);
  process.exit(1);
}

// 2. Convert dist/safari into a macOS Xcode project.
fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
fs.mkdirSync(PROJECT_DIR, { recursive: true });
console.log("[safari-xcode] Running xcrun safari-web-extension-converter...");
run("xcrun", [
  "safari-web-extension-converter",
  SAFARI_EXT,
  "--macos-only",
  "--app-name", "Remora",
  "--bundle-identifier", BUNDLE_ID,
  "--swift",
  "--no-open",
  "--no-prompt",
  "--force",
  "--project-location", PROJECT_DIR,
]);

// 3. Patch Info.plist (ATS NSAllowsLocalNetworking), .entitlements / project.pbxproj (network.client), and Main.html.
const allFiles = walk(PROJECT_DIR);
const plists = allFiles.filter((f) => path.basename(f) === "Info.plist");
const ents = allFiles.filter((f) => f.endsWith(".entitlements"));
const pbxprojs = allFiles.filter((f) => path.basename(f) === "project.pbxproj");
const mains = allFiles.filter((f) => path.basename(f) === "Main.html");
for (const f of plists) patchInfoPlist(f);
for (const f of ents) patchEntitlements(f);
let pbxPatched = 0;
for (const f of pbxprojs) if (patchPbxproj(f)) pbxPatched++;
for (const f of mains) patchMainHtml(f);
console.log(`[safari-xcode] Patched ${plists.length} Info.plist, ${ents.length} entitlements, ${pbxPatched} pbxproj, ${mains.length} Main.html.`);

if (!DO_BUILD) {
  console.log(`[safari-xcode] Xcode project ready at: ${PROJECT_DIR}`);
  process.exit(0);
}

// 4. Locate .xcodeproj & macOS scheme, compile Universal Remora.app, and zip with ditto.
function findXcodeproj(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && e.name.endsWith(".xcodeproj")) return p;
    if (e.isDirectory()) {
      const hit = findXcodeproj(p);
      if (hit) return hit;
    }
  }
  return null;
}
const xcodeproj = findXcodeproj(PROJECT_DIR);
if (!xcodeproj) throw new Error(`No .xcodeproj found under ${PROJECT_DIR}`);

const listRaw = execFileSync("xcodebuild", ["-list", "-json", "-project", xcodeproj], { encoding: "utf8" });
const schemes = JSON.parse(listRaw)?.project?.schemes || [];
const scheme = schemes.find((s) => /macOS/i.test(s)) || schemes.find((s) => s === "Remora") || schemes[0];
if (!scheme) throw new Error(`No Xcode scheme found in ${xcodeproj}`);
console.log(`[safari-xcode] Building scheme "${scheme}" from ${path.relative(ROOT, xcodeproj)}...`);

fs.rmSync(DERIVED_DIR, { recursive: true, force: true });
const signId = process.env.MACOS_SIGN_IDENTITY || "-";
const baseBuildArgs = [
  "-project", xcodeproj,
  "-scheme", scheme,
  "-configuration", "Release",
  "-derivedDataPath", DERIVED_DIR,
  "ARCHS=arm64 x86_64",
  "ONLY_ACTIVE_ARCH=NO",
  "ENABLE_OUTGOING_NETWORK_CONNECTIONS=YES",
  `MARKETING_VERSION=${VERSION}`,
  `CURRENT_PROJECT_VERSION=${VERSION}`,
];

let built = false;
let usedUnsignedFallback = false;
if (signId !== "-") {
  run("xcodebuild", [...baseBuildArgs, `CODE_SIGN_IDENTITY=${signId}`, "build"]);
  built = true;
} else {
  // Headless ad-hoc signed build (Xcode embeds patched entitlements + DER cleanly without an Apple Dev account).
  const r = spawnSync("xcodebuild", [
    ...baseBuildArgs,
    "CODE_SIGN_STYLE=Manual",
    "CODE_SIGN_IDENTITY=-",
    "DEVELOPMENT_TEAM=",
    "PROVISIONING_PROFILE_SPECIFIER=",
    "build",
  ], { stdio: "inherit" });
  if (r.status === 0) {
    built = true;
  } else {
    console.warn("[safari-xcode] Ad-hoc xcodebuild fallback: building unsigned and ad-hoc signing post-build...");
    run("xcodebuild", [
      ...baseBuildArgs,
      "CODE_SIGN_IDENTITY=",
      "CODE_SIGNING_REQUIRED=NO",
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ]);
    built = true;
    usedUnsignedFallback = true;
  }
}
if (!built) throw new Error("xcodebuild did not produce Remora.app");

const releaseDir = path.join(DERIVED_DIR, "Build", "Products", "Release");
const appPath = path.join(releaseDir, "Remora.app");
if (!fs.existsSync(appPath)) throw new Error(`Expected built app at ${appPath}`);

// Verify compiled .app contains the Safari .appex plug-in and patched ATS settings.
const pluginsDir = path.join(appPath, "Contents", "PlugIns");
const appex = fs.existsSync(pluginsDir)
  ? fs.readdirSync(pluginsDir).find((n) => n.endsWith(".appex"))
  : null;
if (!appex) throw new Error(`No .appex Safari extension found in ${pluginsDir}`);

const appexPath = path.join(pluginsDir, appex);
const appPlist = path.join(appPath, "Contents", "Info.plist");
const appexPlist = path.join(appexPath, "Contents", "Info.plist");
const appPlistCheck = spawnSync("plutil", ["-p", appPlist], { encoding: "utf8" });
const plistCheck = spawnSync("plutil", ["-p", appexPlist], { encoding: "utf8" });
if (!/NSAllowsLocalNetworking/i.test(plistCheck.stdout || "")) {
  throw new Error(`Compiled extension Info.plist missing NSAllowsLocalNetworking: ${appexPlist}`);
}
for (const [label, out] of [["Remora.app", appPlistCheck.stdout || ""], [appex, plistCheck.stdout || ""]]) {
  const vm = out.match(/"CFBundleShortVersionString"\s*=>\s*"([^"]+)"/);
  if (!vm || vm[1] !== VERSION) {
    throw new Error(`${label} CFBundleShortVersionString mismatch: got "${vm?.[1] || "missing"}", expected "${VERSION}"`);
  }
}

// If unsigned fallback was used, ad-hoc sign with explicit sandbox + network.client entitlements.
if (usedUnsignedFallback) {
  const fallbackEnt = path.join(DIST, "safari-fallback.entitlements");
  fs.writeFileSync(
    fallbackEnt,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>com.apple.security.app-sandbox</key><true/>\n  <key>com.apple.security.network.client</key><true/>\n</dict></plist>\n`,
    "utf8",
  );
  const extEnt = ents.find((f) => /extension/i.test(f)) || fallbackEnt;
  const appEnt = ents.find((f) => !/extension/i.test(f)) || fallbackEnt;
  run("codesign", ["--force", "--sign", "-", "--entitlements", extEnt, appexPath]);
  run("codesign", ["--force", "--sign", "-", "--entitlements", appEnt, appPath]);
}

// Hard gate: verify the signed Safari extension binary actually embeds com.apple.security.network.client!
const entDump = spawnSync("codesign", ["-d", "--entitlements", ":-", appexPath], { encoding: "utf8" });
const entXml = (entDump.stdout || "") + (entDump.stderr || "");
if (!entXml.includes("com.apple.security.network.client")) {
  throw new Error(`Compiled ${appex} is missing com.apple.security.network.client entitlement!\n${entXml}`);
}
console.log(`[safari-xcode] Verified ${appex} v${VERSION}: app-sandbox=${entXml.includes("app-sandbox")}, network.client=true, NSAllowsLocalNetworking=true`);

const outZip = path.join(DIST, `Remora-macOS-Safari-${VERSION}.zip`);
fs.rmSync(outZip, { force: true });
run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, outZip]);
const kb = (fs.statSync(outZip).size / 1024).toFixed(0);
console.log(`[safari-xcode] Built & packaged: dist/${path.basename(outZip)} (${kb} kB, appex=${appex})`);
