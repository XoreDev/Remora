#!/usr/bin/env node
// Renders Chrome Web Store listing assets (1280x800 screenshot + 440x280 small promo tile)
// as opaque 24-bit PNGs in docs/store/ using Remora's real extension/icons/remora.svg.
// Usage: $env:PLAYWRIGHT_CORE = "<playwright-core folder>"; node build/store-assets.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "docs", "store");
fs.mkdirSync(outDir, { recursive: true });

const PW = process.env.PLAYWRIGHT_CORE;
if (!PW || !fs.existsSync(path.join(PW, "index.mjs"))) {
  console.error("Set PLAYWRIGHT_CORE to the playwright-core folder");
  process.exit(2);
}
const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);
const logoSvg = fs.readFileSync(path.join(root, "extension", "icons", "remora.svg"), "utf8");

const SCREENSHOT_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px; height: 800px; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(900px 600px at 18% 20%, rgba(224,17,43,0.18), transparent 65%),
                radial-gradient(700px 500px at 85% 85%, rgba(255,59,82,0.12), transparent 60%),
                #0b0c10;
    color: #f3f4f6;
    display: flex; align-items: center; justify-content: space-between;
    padding: 72px 84px; gap: 64px;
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
    <p class="lead">Connect Claude, Codex, Cursor, or any MCP-compatible AI directly to your logged-in tabs over a private localhost bridge — with instant human takeover whenever you need it.</p>
    <div class="grid">
      <div class="card">
        <h3>Private Localhost Only</h3>
        <p>Talks strictly to 127.0.0.1 with paired keys. Passwords, OTPs &amp; card fields are redacted.</p>
      </div>
      <div class="card">
        <h3>Site Memory Speed</h3>
        <p>Learns value-free UI selectors per site for sub-millisecond lookups and 1-turn batched actions.</p>
      </div>
      <div class="card">
        <h3>Instant Pause (Alt+Shift+P)</h3>
        <p>Stop your AI immediately for logins, captchas or payments. Resume only from the popup.</p>
      </div>
      <div class="card">
        <h3>Read-Only 1-Tab Share</h3>
        <p>Restrict your AI to reading a single tab for 5–60 minutes with zero clicks or typing allowed.</p>
      </div>
    </div>
  </div>

  <div class="popup-wrap">
    <div class="p-head">
      <div class="p-status"><span class="dot"></span>Connected</div>
      <span class="p-ver">v0.5.0</span>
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
  body {
    width: 440px; height: 280px; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(320px 240px at 22% 28%, rgba(224,17,43,0.28), transparent 68%), #0b0c10;
    color: #f3f4f6;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 16px; text-align: center; padding: 28px;
  }
  svg { width: 88px; height: 88px; filter: drop-shadow(0 10px 26px rgba(224,17,43,0.42)); }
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

const browser = await webkit.launch();
try {
  const p1 = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  await p1.setContent(SCREENSHOT_HTML);
  await p1.screenshot({ path: path.join(outDir, "screenshot-1-1280x800.png"), omitBackground: false });
  await p1.close();
  console.log("docs/store/screenshot-1-1280x800.png");

  const p2 = await browser.newPage({ viewport: { width: 440, height: 280 }, deviceScaleFactor: 1 });
  await p2.setContent(PROMO_HTML);
  await p2.screenshot({ path: path.join(outDir, "promo-small-440x280.png"), omitBackground: false });
  await p2.close();
  console.log("docs/store/promo-small-440x280.png");
} finally {
  await browser.close();
}
