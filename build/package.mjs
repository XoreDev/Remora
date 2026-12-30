#!/usr/bin/env node
// The release: one zip a user downloads, extracts to a folder they keep, and sets up from (SETUP.md or
// docs/manual-setup.md). Same layout as the repo, so every path in the docs works:
//   remora/extension/      load this unpacked in Chromium browsers (fixed ID via the manifest key)
//   remora/dist/firefox/   Firefox: Load Temporary Add-on, pick manifest.json
//   remora/dist/safari/    Safari: convert in Xcode
//   remora/server/         the bridge (npm install here; node_modules isn't included)
//   remora/setup/          browsers.mjs, check.mjs, pair.mjs
// Usage: node build/package.mjs           -> dist/remora-<version>.zip
//        node build/package.mjs firefox   -> dist/remora-firefox-<version>.zip, for Mozilla to sign
//                                            (manifest.json at the top: docs/releasing.md)
//        node build/package.mjs cws       -> dist/remora-cws-<version>.zip, for Chrome Web Store
//                                            (manifest.json at the top, without unpacked "key")
//        node build/package.mjs edge      -> dist/remora-edge-<version>.zip, for Microsoft Edge Add-ons
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8")).version;

execFileSync(process.execPath, [path.join(root, "build", "build.mjs")], { stdio: "ignore" });

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walk(p) : [p];
});
const INCLUDE = [
  "README.md", "CHANGELOG.md", "SETUP.md", "PRIVACY.md", "LICENSE", "SECURITY.md", "install.ps1", "install.sh",
  "docs/manual-setup.md", "docs/releasing.md", "docs/themes.png",
  "extension", "dist/firefox", "dist/safari", "build/build.mjs", "build/safari-xcode.mjs", "setup",
  "server/index.mjs", "server/cli.mjs", "server/pairing.mjs", "server/audio.mjs",
  "server/chat-loop.mjs", "server/workflows.mjs", "server/pdf.mjs", "server/native.mjs",
  "server/agent-runner.mjs", "server/watchers.mjs", "server/playbooks.mjs", "server/stt_worker.py",
  "server/package.json", "server/pnpm-lock.yaml",
];
const SKIP = (rel) => /(^|\/)remora\.svg$/.test(rel); // the icons' source; browsers use the PNGs
const mode = process.argv[2] || "";
const FIREFOX = mode === "firefox";
const EDGE = mode === "edge";
const CWS = mode === "cws" || mode === "chrome";
const STORE_CHROMIUM = CWS || EDGE;
// Release: paths from the repo root, under remora/. Store uploads: extension files at the top.
const base = FIREFOX ? path.join(root, "dist", "firefox") : STORE_CHROMIUM ? path.join(root, "dist", "chromium") : root;
const prefix = FIREFOX || STORE_CHROMIUM ? "" : "remora/";
const entries = (FIREFOX || STORE_CHROMIUM ? [base] : INCLUDE.map((rel) => path.join(root, rel))).flatMap((abs) =>
  fs.statSync(abs).isDirectory() ? walk(abs) : [abs],
).map((abs) => path.relative(base, abs).split(path.sep).join("/")).filter((rel) => !SKIP(rel)).sort();

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };

// A plain deflate zip with fixed timestamps, so the same files give the same zip.
const local = [], central = [];
let offset = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
for (const rel of entries) {
  let data = fs.readFileSync(path.join(base, rel));
  if (STORE_CHROMIUM && rel === "manifest.json") {
    // Chrome Web Store and Edge Add-ons reject manifests containing an unpacked "key" field.
    const { key: _drop, ...m } = JSON.parse(data.toString("utf8"));
    data = Buffer.from(JSON.stringify(m, null, 2) + "\n", "utf8");
  }
  const packed = zlib.deflateRawSync(data, { level: 9 });
  const name = Buffer.from(prefix + rel, "utf8");
  const crc = crc32(data);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
  h.writeUInt16LE(DOS_DATE, 12); h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26);
  local.push(h, name, packed);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
  c.writeUInt16LE(DOS_DATE, 14); c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28);
  c.writeUInt32LE(offset, 42);
  central.push(c, name);
  offset += h.length + name.length + packed.length;
}
const cd = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
const out = path.join(root, "dist", FIREFOX ? `remora-firefox-${version}.zip` : EDGE ? `remora-edge-${version}.zip` : CWS ? `remora-cws-${version}.zip` : `remora-${version}.zip`);
fs.writeFileSync(out, Buffer.concat([...local, cd, end]));
console.log(`dist/${path.basename(out)}: ${(fs.statSync(out).size / 1024).toFixed(0)} kB, ${entries.length} files`);
