#!/usr/bin/env node
// Renders Chrome Web Store listing assets (1280x800 screenshots + 440x280 small promo tile + 1400x560 marquee)
// as opaque 24-bit PNGs in docs/store/ using Remora's real extension/icons/remora.svg.
// Works out of the box with local Chrome/Edge headless, or PLAYWRIGHT_CORE if set.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "docs", "store");
fs.mkdirSync(outDir, { recursive: true });
const WebSocket = createRequire(path.join(root, "server", "package.json"))("ws");

const version = JSON.parse(fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8")).version;
const logoSvg = fs.readFileSync(path.join(root, "extension", "icons", "remora.svg"), "utf8");

const SCREENSHOT_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0b0c10; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(900px 600px at 18% 20%, rgba(224,17,43,0.18), transparent 65%),
                radial-gradient(700px 500px at 85% 85%, rgba(255,59,82,0.12), transparent 60%),
                #0b0c10;
    color: #f3f4f6;
    display: flex; align-items: center; justify-content: space-between;
    padding: 56px 76px; gap: 56px;
  }
  .left { flex: 1; display: flex; flex-direction: column; gap: 26px; }
  .brand { display: flex; align-items: center; gap: 18px; }
  .brand svg { width: 68px; height: 68px; filter: drop-shadow(0 10px 28px rgba(224,17,43,0.35)); }
  .brand-name { font-size: 40px; font-weight: 800; letter-spacing: -0.03em; }
  .badge {
    display: inline-flex; align-items: center; gap: 8px;
    font-size: 13px; font-weight: 600; color: #ff6b7a;
    background: rgba(224,17,43,0.14); border: 1px solid rgba(255,71,87,0.32);
    padding: 6px 14px; border-radius: 999px; width: fit-content;
  }
  h1 { font-size: 48px; line-height: 1.08; font-weight: 800; letter-spacing: -0.035em; }
  h1 span { color: #ff3b52; }
  p.lead { font-size: 19px; line-height: 1.55; color: #a1a8b8; max-width: 560px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-top: 6px; }
  .card {
    background: rgba(255,255,255,0.035); border: 1px solid rgba(255,255,255,0.09);
    border-radius: 14px; padding: 16px 18px;
  }
  .card h3 { font-size: 15px; font-weight: 700; color: #f9fafb; margin-bottom: 5px; }
  .card p { font-size: 13px; line-height: 1.45; color: #9ca3af; }

  .popup-wrap {
    width: 370px; flex: none;
    background: #14151b; border: 1px solid rgba(255,255,255,0.12);
    border-radius: 20px; padding: 24px;
    box-shadow: 0 30px 90px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,59,82,0.14);
    display: flex; flex-direction: column; gap: 16px;
  }
  .p-head { display: flex; align-items: center; justify-content: space-between; }
  .p-status { display: flex; align-items: center; gap: 10px; font-size: 16px; font-weight: 700; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 12px #22c55e; }
  .p-ver { font-size: 12px; font-family: ui-monospace, Consolas, monospace; color: #9ca3af; background: rgba(255,255,255,0.06); padding: 3px 8px; border-radius: 6px; }
  .p-btn {
    width: 100%; border-radius: 10px; padding: 11px 14px; font-size: 14px; font-weight: 600; text-align: center;
  }
  .p-btn.primary { background: #e0112b; color: #fff; }
  .p-btn.sec { background: #1e2029; color: #e5e7eb; border: 1px solid rgba(255,255,255,0.1); }
  .p-note { font-size: 12.5px; color: #9ca3af; line-height: 1.45; }
  .p-div { height: 1px; background: rgba(255,255,255,0.09); }
  .p-row { display: flex; align-items: center; gap: 10px; font-size: 13px; color: #d1d5db; }
  .chk {
    width: 16px; height: 16px; border-radius: 4px; background: #e0112b; color: #fff;
    display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 800; flex: none;
  }
  .p-mem {
    background: rgba(224,17,43,0.09); border: 1px solid rgba(255,71,87,0.24);
    border-radius: 10px; padding: 12px; font-size: 12.5px; color: #e5e7eb; line-height: 1.45;
  }
  .p-mem strong { color: #ff6b7a; }
  .p-foot {
    display: flex; align-items: center; justify-content: space-between;
    font-size: 12px; color: #8b93a6; font-family: ui-monospace, Consolas, monospace;
  }
</style>
</head>
<body>
  <div class="left">
    <div class="brand">
      ${logoSvg}
      <div class="brand-name">Remora</div>
    </div>
    <div class="badge">100% Local · 127.0.0.1 Bridge · Zero Cloud Telemetry</div>
    <h1>Let your AI drive <span>your real browser.</span></h1>
    <p class="lead">Connect your local AI assistant directly to your logged-in tabs over a private localhost bridge, with instant human takeover whenever you need it.</p>
    <div class="grid">
      <div class="card">
        <h3>Private Localhost Only</h3>
        <p>Talks strictly to 127.0.0.1 with paired keys. Passwords, OTPs &amp; card fields are redacted.</p>
      </div>
      <div class="card">
        <h3>Site Memory &amp; Fast Refs</h3>
        <p>Compact interactive refs, page-change diffs, parallel multi-tab reads, and value-free Site Memory.</p>
      </div>
      <div class="card">
        <h3>Instant Pause &amp; Shield</h3>
        <p>Freeze the AI anytime with Alt+Shift+P, confirm sensitive actions, and guard against prompt injection.</p>
      </div>
      <div class="card">
        <h3>1-Tab Share &amp; Blocklist</h3>
        <p>Lock the AI to one read-only tab for 5-60 minutes, or block private domains permanently.</p>
      </div>
    </div>
  </div>

  <div class="popup-wrap">
    <div class="p-head">
      <div class="p-status"><span class="dot"></span>Connected</div>
      <span class="p-ver">v${version}</span>
    </div>
    <div class="p-btn sec">Pause: I'll do this part</div>
    <div class="p-note">Press <b>Alt+Shift+P</b> anytime to freeze the AI while you sign in or verify.</div>
    <div class="p-div"></div>
    <div class="p-btn sec">Share only this tab (15 min · Read-only)</div>
    <div class="p-btn primary">Disconnect</div>
    <div class="p-div"></div>
    <div class="p-row"><span class="chk">✓</span>Connect automatically when browser opens</div>
    <div class="p-row"><span class="chk">✓</span>Put AI tabs in a "Remora" tab group</div>
    <div class="p-mem">
      <strong>Site Memory:</strong> 12 sites learned · value-free UI selectors only (never text or passwords).
    </div>
    <div class="p-foot">
      <span>ws://127.0.0.1:17345</span>
      <span>Paired ✓</span>
    </div>
  </div>
</body>
</html>`;

const PROMO_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0b0c10; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(320px 240px at 22% 28%, rgba(224,17,43,0.28), transparent 68%), #0b0c10;
    color: #f3f4f6;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 14px; text-align: center; padding: 24px;
  }
  svg { width: 84px; height: 84px; flex: none; filter: drop-shadow(0 10px 26px rgba(224,17,43,0.42)); }
  h1 { font-size: 34px; font-weight: 800; letter-spacing: -0.03em; line-height: 1; }
  p { font-size: 14px; color: #a1a8b8; line-height: 1.4; max-width: 320px; }
  .pill {
    font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase;
    color: #ff6b7a; background: rgba(224,17,43,0.16); border: 1px solid rgba(255,71,87,0.34);
    padding: 4px 10px; border-radius: 999px;
  }
</style>
</head>
<body>
  ${logoSvg}
  <h1>Remora</h1>
  <p>Private localhost AI bridge for your real browser tabs.</p>
  <span class="pill">127.0.0.1 · MCP · Local Only</span>
</body>
</html>`;

const MARQUEE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0a0b0f; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(760px 520px at 18% 50%, rgba(224,17,43,0.26), transparent 66%),
                radial-gradient(640px 440px at 86% 20%, rgba(255,59,82,0.14), transparent 62%),
                #0a0b0f;
    color: #f3f4f6;
    display: flex; align-items: center; justify-content: space-between;
    padding: 52px 84px; gap: 56px;
  }
  .hero { display: flex; align-items: center; gap: 42px; max-width: 820px; }
  .hero svg { width: 156px; height: 156px; flex: none; filter: drop-shadow(0 18px 42px rgba(224,17,43,0.45)); }
  .copy { display: flex; flex-direction: column; gap: 16px; }
  .kicker {
    font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase;
    color: #ff6b7a;
  }
  h1 { font-size: 62px; font-weight: 850; letter-spacing: -0.04em; line-height: 1.02; }
  h1 span { color: #ff3b52; }
  p { font-size: 21px; line-height: 1.45; color: #a1a8b8; }
  .pills { display: flex; flex-direction: column; gap: 14px; width: 340px; flex: none; }
  .pill {
    background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1);
    border-left: 3px solid #e0112b; border-radius: 12px; padding: 15px 18px;
  }
  .pill strong { display: block; font-size: 15px; color: #f9fafb; margin-bottom: 3px; }
  .pill span { font-size: 13px; color: #9ca3af; }
</style>
</head>
<body>
  <div class="hero">
    ${logoSvg}
    <div class="copy">
      <div class="kicker">Local MCP Browser Bridge · 127.0.0.1</div>
      <h1>Remora <span>v${version}</span></h1>
      <p>Let your AI drive the browser you already use, with your real logins, zero cloud servers, and instant human takeover.</p>
    </div>
  </div>
  <div class="pills">
    <div class="pill"><strong>Your Real Browser &amp; Logins</strong><span>Works inside your open tabs, bookmarks, and local files.</span></div>
    <div class="pill"><strong>Site Memory &amp; Parallel Tabs</strong><span>Compact refs, page diffs, and multi-tab extraction.</span></div>
    <div class="pill"><strong>100% Local &amp; Pausable</strong><span>Alt+Shift+P instant pause · paired keys on 127.0.0.1.</span></div>
  </div>
</body>
</html>`;

const SCREENSHOT2_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0b0c10; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(840px 560px at 80% 18%, rgba(224,17,43,0.18), transparent 64%),
                #0b0c10;
    color: #f3f4f6;
    display: flex; flex-direction: column; justify-content: space-between;
    padding: 46px 72px;
  }
  .top { display: flex; align-items: center; justify-content: space-between; }
  .brand { display: flex; align-items: center; gap: 14px; }
  .brand svg { width: 44px; height: 44px; }
  .brand span { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }
  .tag {
    font-size: 13px; font-weight: 600; color: #ff6b7a;
    background: rgba(224,17,43,0.14); border: 1px solid rgba(255,71,87,0.32);
    padding: 6px 14px; border-radius: 999px;
  }
  h1 { font-size: 44px; font-weight: 800; letter-spacing: -0.035em; margin-top: 14px; }
  h1 span { color: #ff3b52; }
  .cols { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 36px; margin-top: 26px; flex: 1; align-items: stretch; }
  .panel {
    background: #13141a; border: 1px solid rgba(255,255,255,0.1);
    border-radius: 18px; padding: 28px 30px; display: flex; flex-direction: column; justify-content: space-between;
  }
  .panel h2 { font-size: 20px; font-weight: 700; margin-bottom: 18px; color: #f9fafb; }
  table { width: 100%; border-collapse: collapse; font-size: 14.5px; }
  th { text-align: left; padding: 0 0 12px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: #8b93a6; border-bottom: 1px solid rgba(255,255,255,0.1); }
  td { padding: 11px 10px 11px 0; border-bottom: 1px solid rgba(255,255,255,0.06); vertical-align: top; line-height: 1.4; }
  tr:last-child td { border-bottom: 0; }
  .k { font-weight: 700; color: #e5e7eb; width: 145px; }
  .good { color: #f3f4f6; }
  .good b { color: #4ade80; }
  .bad { color: #9ca3af; }

  .steps { display: flex; flex-direction: column; gap: 16px; }
  .step { display: flex; gap: 14px; align-items: flex-start; }
  .num {
    width: 28px; height: 28px; border-radius: 999px; background: #e0112b; color: #fff;
    font-size: 14px; font-weight: 800; display: flex; align-items: center; justify-content: center; flex: none; margin-top: 2px;
  }
  .step strong { display: block; font-size: 15px; color: #f9fafb; margin-bottom: 3px; }
  .step p { font-size: 13.5px; color: #9ca3af; line-height: 1.45; }
  .prompt {
    margin-top: 10px; background: #0a0b0f; border: 1px solid rgba(255,71,87,0.34);
    border-radius: 10px; padding: 12px 14px;
    font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; color: #fca5a5; line-height: 1.5;
  }
  .foot { font-size: 13px; color: #8b93a6; display: flex; justify-content: space-between; margin-top: 18px; }
</style>
</head>
<body>
  <div>
    <div class="top">
      <div class="brand">${logoSvg}<span>Remora</span></div>
      <div class="tag">Built for real daily browser work</div>
    </div>
    <h1>Built for your <span>real daily browser</span> work.</h1>
  </div>

  <div class="cols">
    <div class="panel">
      <div>
        <h2>Why people use Remora</h2>
        <table>
          <tbody>
            <tr><td class="k">Your Session</td><td class="good"><b>✓</b> Runs inside your existing tabs, logins, bookmarks, and local files</td></tr>
            <tr><td class="k">Token Light</td><td class="good"><b>✓</b> Compact interactive refs, automatic page diffs, and value-free Site Memory</td></tr>
            <tr><td class="k">Multi-Tab &amp; QA</td><td class="good"><b>✓</b> Parallel tab extraction, Core Web Vitals, accessibility audits, and emulation</td></tr>
            <tr><td class="k">Human Control</td><td class="good"><b>✓</b> Alt+Shift+P live pause, Action Shield, Domain Blocklist, and injection guard</td></tr>
            <tr><td class="k">Workflows &amp; Media</td><td class="good"><b>✓</b> 0-token recorded workflows, PDF reading, screenshots, and opt-in tab audio</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div>
        <h2>30-Second Setup</h2>
        <div class="steps">
          <div class="step"><div class="num">1</div><div><strong>Install Remora &amp; pin it</strong><p>Add the extension from the Chrome Web Store.</p></div></div>
          <div class="step"><div class="num">2</div><div><strong>Connect your local AI (1 command)</strong><p>Auto-configures your local MCP client with zero cloning:</p><div class="prompt">npx -y remora-mcp init</div></div></div>
          <div class="step"><div class="num">3</div><div><strong>Click Get token &amp; confirm</strong><p>Approve the 6-digit pairing code once. Everything stays on 127.0.0.1.</p></div></div>
        </div>
      </div>
    </div>
  </div>

  <div class="foot">
    <span>github.com/XoreDev/Remora</span>
    <span>Open source · Localhost 127.0.0.1 only · Zero telemetry</span>
  </div>
</body>
</html>`;

const ASSETS = [
  { file: "screenshot-1-1280x800.png", width: 1280, height: 800, html: SCREENSHOT_HTML },
  { file: "promo-small-440x280.png", width: 440, height: 280, html: PROMO_HTML },
  { file: "marquee-1400x560.png", width: 1400, height: 560, html: MARQUEE_HTML },
  { file: "screenshot-2-1280x800.png", width: 1280, height: 800, html: SCREENSHOT2_HTML },
];

function findChromiumBin() {
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

// Strip alpha channel from 32-bit RGBA PNG -> 24-bit opaque RGB PNG (required by Chrome Web Store).
function toRgb24Png(buf) {
  if (buf[25] === 2) return buf; // already 24-bit RGB
  if (buf[25] !== 6 || buf[24] !== 8) return buf;
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  const idat = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    if (type === "IDAT") idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const srcStride = 1 + w * 4;
  const dstStride = 1 + w * 3;
  // Unfilter RGBA scanlines first, then drop alpha byte per pixel
  const unfilt = Buffer.alloc(h * w * 4);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[y * srcStride];
    const rowOff = y * w * 4;
    for (let i = 0; i < w * 4; i++) {
      const x = raw[y * srcStride + 1 + i];
      const a = i >= 4 ? unfilt[rowOff + i - 4] : 0;
      const b = y > 0 ? unfilt[rowOff - w * 4 + i] : 0;
      const c = y > 0 && i >= 4 ? unfilt[rowOff - w * 4 + i - 4] : 0;
      unfilt[rowOff + i] = (f === 0 ? x : f === 1 ? x + a : f === 2 ? x + b : f === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c)) & 0xff;
    }
  }
  const outRaw = Buffer.alloc(h * dstStride);
  for (let y = 0; y < h; y++) {
    outRaw[y * dstStride] = 0; // filter None
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const d = y * dstStride + 1 + x * 3;
      outRaw[d] = unfilt[s];
      outRaw[d + 1] = unfilt[s + 1];
      outRaw[d + 2] = unfilt[s + 2];
    }
  }
  const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crc32 = (b) => { let c = -1; for (const v of b) c = CRC[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB (24-bit opaque)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(outRaw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PW = process.env.PLAYWRIGHT_CORE;
if (PW && fs.existsSync(path.join(PW, "index.mjs"))) {
  const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);
  const browser = await webkit.launch();
  try {
    for (const a of ASSETS) {
      const p = await browser.newPage({ viewport: { width: a.width, height: a.height }, deviceScaleFactor: 1 });
      await p.setContent(a.html);
      const buf = await p.screenshot({ omitBackground: false });
      fs.writeFileSync(path.join(outDir, a.file), toRgb24Png(buf));
      await p.close();
      console.log(`docs/store/${a.file}`);
    }
  } finally {
    await browser.close();
  }
} else {
  const bin = findChromiumBin();
  if (!bin) {
    console.error("No Chromium/Edge binary found and PLAYWRIGHT_CORE is unset.");
    process.exit(2);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remora-store-assets-"));
  const port = 19222 + Math.floor(Math.random() * 500);
  const proc = spawn(bin, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${tmp}`,
    `--remote-debugging-port=${port}`,
    "about:blank",
  ], { stdio: "ignore" });
  try {
    let pageWs = null;
    for (let i = 0; i < 40; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) { pageWs = page.webSocketDebuggerUrl; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageWs) throw new Error("Timed out connecting to headless Chromium CDP.");
    const ws = new WebSocket(pageWs);
    await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
    let seq = 1;
    const pending = new Map();
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
    const cdp = (method, params = {}) => new Promise((res, rej) => {
      const id = seq++;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await cdp("Page.enable");
    const { frameTree } = await cdp("Page.getFrameTree");
    const frameId = frameTree.frame.id;
    for (const a of ASSETS) {
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: a.width, height: a.height, deviceScaleFactor: 1, mobile: false,
      });
      await cdp("Page.setDocumentContent", { frameId, html: a.html });
      await new Promise((r) => setTimeout(r, 120));
      const { data } = await cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(outDir, a.file), toRgb24Png(Buffer.from(data, "base64")));
      console.log(`docs/store/${a.file}`);
    }
    ws.close();
  } finally {
    try { proc.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
