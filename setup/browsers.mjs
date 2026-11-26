#!/usr/bin/env node
// Finds the browsers installed on this computer, for SETUP.md's automated install.
//   node setup/browsers.mjs              JSON list: id, name, engine, path, isDefault, extensionsPage, loadFolder
//   node setup/browsers.mjs --copy page <id>    put that browser's extensions page address on the clipboard
//   node setup/browsers.mjs --copy folder <id>  build the extension for it, put the folder (Firefox: manifest.json)
//                                               to load on the clipboard
// Browsers refuse to open their own pages (chrome://, edge://, opera://) from the command line, so the
// user pastes them: the address into the address bar, then the folder into the file picker.
// Reads only: the Windows registry (StartMenuInternet + the https handler), /Applications on macOS, PATH on Linux.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const slash = (p) => p.replace(/\\/g, "/");

// id, display name, engine, extensions page, and how to recognise it on each OS.
const KNOWN = [
  { id: "chrome", name: "Google Chrome", engine: "chromium", page: "chrome://extensions", win: /\\chrome\.exe$/i, mac: "Google Chrome.app", linux: ["google-chrome", "google-chrome-stable"] },
  { id: "edge", name: "Microsoft Edge", engine: "chromium", page: "edge://extensions", win: /\\msedge\.exe$/i, mac: "Microsoft Edge.app", linux: ["microsoft-edge", "microsoft-edge-stable"] },
  { id: "brave", name: "Brave", engine: "chromium", page: "brave://extensions", win: /\\brave\.exe$/i, mac: "Brave Browser.app", linux: ["brave-browser", "brave"] },
  { id: "vivaldi", name: "Vivaldi", engine: "chromium", page: "vivaldi://extensions", win: /\\vivaldi\.exe$/i, mac: "Vivaldi.app", linux: ["vivaldi", "vivaldi-stable"] },
  { id: "opera-gx", name: "Opera GX", engine: "chromium", page: "opera://extensions", win: /\\Opera GX\\.*opera\.exe$/i, mac: "Opera GX.app", linux: [] },
  { id: "opera", name: "Opera", engine: "chromium", page: "opera://extensions", win: /\\Opera(?! GX)[^\\]*\\.*opera\.exe$/i, mac: "Opera.app", linux: ["opera"] },
  { id: "arc", name: "Arc", engine: "chromium", page: "arc://extensions", win: /\\Arc\.exe$/i, mac: "Arc.app", linux: [] },
  { id: "chromium", name: "Chromium", engine: "chromium", page: "chrome://extensions", win: /\\Chromium\\.*chrome\.exe$/i, mac: "Chromium.app", linux: ["chromium", "chromium-browser"] },
  { id: "firefox", name: "Firefox", engine: "firefox", page: "about:debugging#/runtime/this-firefox", win: /\\firefox\.exe$/i, mac: "Firefox.app", linux: ["firefox"] },
  { id: "safari", name: "Safari", engine: "safari", page: null, win: null, mac: "Safari.app", linux: [] },
];
const LOAD = {
  chromium: { folder: path.join(ROOT, "extension"), how: "Developer mode on, Load unpacked, pick the folder" },
  firefox: { folder: path.join(ROOT, "dist", "firefox"), how: "Load Temporary Add-on..., pick manifest.json in the folder" },
  safari: { folder: path.join(ROOT, "dist", "safari"), how: "convert with xcrun safari-web-extension-converter, build in Xcode (SETUP.md 7c)" },
};

const regQuery = (args) => {
  try { return execFileSync("reg", ["query", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; }
};

function findWindows() {
  const found = new Map();
  for (const root of ["HKCU\\SOFTWARE\\Clients\\StartMenuInternet", "HKLM\\SOFTWARE\\Clients\\StartMenuInternet", "HKLM\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet"]) {
    const keys = regQuery([root]).split(/\r?\n/).filter((l) => l.startsWith("HKEY_"));
    for (const key of keys) {
      const cmd = regQuery([`${key}\\shell\\open\\command`, "/ve"]).match(/REG_SZ\s+(.+)/)?.[1]?.trim();
      const exe = cmd?.match(/^"([^"]+)"|^(\S+)/)?.slice(1).find(Boolean);
      if (!exe || !fs.existsSync(exe)) continue;
      const b = KNOWN.find((k) => k.win?.test(exe));
      if (b && !found.has(b.id)) found.set(b.id, { ...b, path: exe, regKey: key.split("\\").pop() });
    }
  }
  // Opera GX installs per user and sometimes doesn't register itself.
  const gx = path.join(process.env.LOCALAPPDATA || "", "Programs", "Opera GX", "opera.exe");
  if (!found.has("opera-gx") && fs.existsSync(gx)) found.set("opera-gx", { ...KNOWN.find((k) => k.id === "opera-gx"), path: gx });
  // Default browser: the https handler's ProgId (e.g. "ChromeHTML", "Opera GXStable", "MSEdgeHTM", "FirefoxURL-...").
  const progId = regQuery(["HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"]).match(/REG_SZ\s+(.+)/)?.[1]?.trim() || "";
  const DEFAULT_IDS = [[/^ChromeHTML/i, "chrome"], [/^MSEdge/i, "edge"], [/^Brave/i, "brave"], [/^Vivaldi/i, "vivaldi"], [/^Opera GX/i, "opera-gx"], [/^Opera/i, "opera"], [/^Firefox/i, "firefox"], [/^Arc/i, "arc"], [/^Chromium/i, "chromium"]];
  const defId = DEFAULT_IDS.find(([re]) => re.test(progId))?.[1];
  return [...found.values()].map((b) => ({ ...b, isDefault: b.id === defId }));
}

function findMac() {
  const dirs = ["/Applications", path.join(os.homedir(), "Applications")];
  let defId = null;
  try {
    // LaunchServices records the https handler's bundle id.
    const plist = execFileSync("defaults", ["read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const m = plist.match(/LSHandlerRoleAll = "([^"]+)";\s*LSHandlerURLScheme = https;/);
    const BUNDLE = { "com.google.chrome": "chrome", "com.microsoft.edgemac": "edge", "com.brave.browser": "brave", "com.vivaldi.vivaldi": "vivaldi", "com.operasoftware.operagx": "opera-gx", "com.operasoftware.opera": "opera", "company.thebrowser.browser": "arc", "org.chromium.chromium": "chromium", "org.mozilla.firefox": "firefox", "com.apple.safari": "safari" };
    defId = BUNDLE[m?.[1]?.toLowerCase()] ?? null;
  } catch {}
  const out = [];
  for (const b of KNOWN) {
    const app = dirs.map((d) => path.join(d, b.mac)).find((p) => fs.existsSync(p)) || (b.id === "safari" && fs.existsSync("/System/Cryptexes/App/System/Applications/Safari.app") ? "/System/Cryptexes/App/System/Applications/Safari.app" : null);
    if (app) out.push({ ...b, path: app, isDefault: b.id === defId || (!defId && b.id === "safari") });
  }
  return out;
}

function findLinux() {
  let defDesktop = "";
  try { defDesktop = execFileSync("xdg-settings", ["get", "default-web-browser"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
  const out = [];
  for (const b of KNOWN) {
    for (const bin of b.linux) {
      const p = (process.env.PATH || "").split(":").map((d) => path.join(d, bin)).find((f) => fs.existsSync(f));
      if (p) { out.push({ ...b, path: p, isDefault: defDesktop.toLowerCase().includes(b.id.replace("-", "")) }); break; }
    }
  }
  return out;
}

export function findBrowsers() {
  const list = process.platform === "win32" ? findWindows() : process.platform === "darwin" ? findMac() : findLinux();
  return list.map((b) => ({
    id: b.id, name: b.name, engine: b.engine, path: slash(b.path), isDefault: !!b.isDefault,
    extensionsPage: b.page, loadFolder: slash(LOAD[b.engine].folder), loadHow: LOAD[b.engine].how,
    ...(b.engine === "safari" ? { note: "needs Xcode and Safari 16.4+" } : {}),
  })).sort((a, b) => b.isDefault - a.isDefault);
}

function copyToClipboard(textValue) {
  const run = (cmd, args) => { try { execFileSync(cmd, args, { input: textValue, stdio: ["pipe", "ignore", "ignore"] }); return true; } catch { return false; } };
  if (process.platform === "win32") return run("powershell", ["-NoProfile", "-Command", "$input | Set-Clipboard"]);
  if (process.platform === "darwin") return run("pbcopy", []);
  return run("wl-copy", []) || run("xclip", ["-selection", "clipboard"]) || run("xsel", ["--clipboard", "--input"]);
}


const args = process.argv.slice(2);
if (args[0] === "--copy") {
  const [, what, id] = args;
  const b = findBrowsers().find((x) => x.id === id);
  if (!b || !["page", "folder"].includes(what)) {
    console.error(b ? 'Use --copy page <id> or --copy folder <id>.' : `No installed browser "${id}". Run without arguments to list them.`);
    process.exit(1);
  }
  let value;
  if (what === "page") {
    if (!b.extensionsPage) { console.error(`${b.name} has no extensions page to paste; see SETUP.md.`); process.exit(1); }
    value = b.extensionsPage;
  } else {
    if (b.engine !== "chromium") execFileSync(process.execPath, [path.join(ROOT, "build", "build.mjs"), b.engine], { stdio: "ignore" });
    value = (b.engine === "firefox" ? `${b.loadFolder}/manifest.json` : b.loadFolder).replace(/\//g, path.sep);
  }
  const copied = copyToClipboard(value);
  console.log(JSON.stringify({ browser: b.name, copied: value, ok: copied, ...(copied ? {} : { tell: "Clipboard tool not found: give the user this text to copy." }) }, null, 2));
  process.exit(copied ? 0 : 1);
}
console.log(JSON.stringify(findBrowsers(), null, 2));
