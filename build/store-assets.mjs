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

const MARQUEE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1400px; height: 560px; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(760px 520px at 18% 50%, rgba(224,17,43,0.26), transparent 66%),
                radial-gradient(640px 440px at 86% 20%, rgba(255,59,82,0.14), transparent 62%),
                #0a0b0f;
    color: #f3f4f6;
    display: flex; align-items: center; justify-content: space-between;
    padding: 64px 96px; gap: 64px;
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
      <h1>Remora <span>v0.5</span></h1>
      <p>Let your AI drive the browser you already use — with your real logins, zero cloud servers, and instant human takeover.</p>
    </div>
  </div>
  <div class="pills">
    <div class="pill"><strong>Your Real Browser, Not Playwright</strong><span>No blank automation profiles or endless re-logins.</span></div>
    <div class="pill"><strong>Site Memory Speed</strong><span>Learns value-free UI selectors for &lt;1 ms lookups.</span></div>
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
  body {
    width: 1280px; height: 800px; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    background: radial-gradient(840px 560px at 80% 18%, rgba(224,17,43,0.18), transparent 64%),
                #0b0c10;
    color: #f3f4f6;
    display: flex; flex-direction: column; justify-content: space-between;
    padding: 58px 78px;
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
  td { padding: 14px 10px 14px 0; border-bottom: 1px solid rgba(255,255,255,0.06); vertical-align: top; line-height: 1.4; }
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
    <h1>Why Remora beats <span>Playwright</span> in your own browser.</h1>
  </div>

  <div class="cols">
    <div class="panel">
      <div>
        <h2>Remora vs. Playwright</h2>
        <table>
          <thead><tr><th></th><th>Remora</th><th>Playwright</th></tr></thead>
          <tbody>
            <tr><td class="k">Browser</td><td class="good"><b>✓</b> Your real browser &amp; tabs</td><td class="bad">Separate blank profile</td></tr>
            <tr><td class="k">Logins &amp; 2FA</td><td class="good"><b>✓</b> Already signed in</td><td class="bad">Re-login every session</td></tr>
            <tr><td class="k">Takeover</td><td class="good"><b>✓</b> Alt+Shift+P live pause</td><td class="bad">Headless / isolated</td></tr>
            <tr><td class="k">Speed</td><td class="good"><b>✓</b> Semantic refs + Site Memory</td><td class="bad">Heavy snapshots</td></tr>
            <tr><td class="k">Footprint</td><td class="good"><b>✓</b> Zero extra Chromium binary</td><td class="bad">Hundreds of MB download</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div>
        <h2>60-Second AI Setup</h2>
        <div class="steps">
          <div class="step"><div class="num">1</div><div><strong>Install Remora &amp; pin it</strong><p>Add the extension from Chrome Web Store.</p></div></div>
          <div class="step"><div class="num">2</div><div><strong>Paste 1 line to your AI</strong><p>Works with Claude, Antigravity, Cursor, Codex &amp; MCP apps:</p><div class="prompt">Set up Remora from github.com/XoreDev/Remora — I installed the Chrome Web Store extension, follow SETUP.md.</div></div></div>
          <div class="step"><div class="num">3</div><div><strong>Click Get token &amp; confirm</strong><p>Approve the 6-digit code once. Everything stays on 127.0.0.1.</p></div></div>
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

  const p3 = await browser.newPage({ viewport: { width: 1400, height: 560 }, deviceScaleFactor: 1 });
  await p3.setContent(MARQUEE_HTML);
  await p3.screenshot({ path: path.join(outDir, "marquee-1400x560.png"), omitBackground: false });
  await p3.close();
  console.log("docs/store/marquee-1400x560.png");

  const p4 = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  await p4.setContent(SCREENSHOT2_HTML);
  await p4.screenshot({ path: path.join(outDir, "screenshot-2-1280x800.png"), omitBackground: false });
  await p4.close();
  console.log("docs/store/screenshot-2-1280x800.png");
} finally {
  await browser.close();
}
