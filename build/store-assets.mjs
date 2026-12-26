#!/usr/bin/env node
// Renders Chrome Web Store listing assets (1280x800 screenshots + 440x280 small promo tile + 1400x560 marquee)
// as opaque 24-bit PNGs in docs/store/ using Remora's real extension/icons/remora.svg.
// Works out of the box with local Chrome/Edge headless, or PLAYWRIGHT_CORE if set.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "docs", "store");
fs.mkdirSync(outDir, { recursive: true });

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

const PW = process.env.PLAYWRIGHT_CORE;
if (PW && fs.existsSync(path.join(PW, "index.mjs"))) {
  const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);
  const browser = await webkit.launch();
  try {
    for (const a of ASSETS) {
      const p = await browser.newPage({ viewport: { width: a.width, height: a.height }, deviceScaleFactor: 1 });
      await p.setContent(a.html);
      await p.screenshot({ path: path.join(outDir, a.file), omitBackground: false });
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
  try {
    for (const a of ASSETS) {
      const htmlPath = path.join(tmp, a.file.replace(/\.png$/, ".html"));
      const outPath = path.join(outDir, a.file);
      fs.writeFileSync(htmlPath, a.html, "utf8");
      execFileSync(bin, [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        `--window-size=${a.width},${a.height}`,
        `--screenshot=${outPath}`,
        pathToFileURL(htmlPath).href,
      ], { stdio: "ignore" });
      console.log(`docs/store/${a.file}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
