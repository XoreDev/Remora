// Renders the real extension popup in every theme, light and dark, in a throwaway Opera GX profile,
// checks that the browser is detected, and writes a single gallery image.
// Usage (from opera-bridge/server):  node test/theme-shots.mjs <output folder>
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, sleep, results, check, cleanupKeys } from "./shared.mjs";

const OUT = path.resolve(process.argv[2] || "theme-shots");
fs.mkdirSync(OUT, { recursive: true });
const EXT = path.join(ROOT, "extension");
const CDP_PORT = 9335, WEB_PORT = 17393;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA, "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "gx-bridge-themes-"));
const THEMES = ["operagx", "opera", "chrome", "edge", "brave", "vivaldi", "firefox", "safari", "neutral"];

// Minimal CDP session on one target.
function cdpSession(wsUrl) {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(wsUrl, { maxPayload: 256 * 1024 * 1024 });
    let id = 0;
    const pending = new Map();
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    s.on("open", () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => {
        const n = ++id;
        pending.set(n, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
        s.send(JSON.stringify({ id: n, method, params }));
      }),
      close: () => s.close(),
    }));
    s.on("error", reject);
  });
}
const newTarget = async (url) => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${url}`, { method: "PUT" })).json();
const closeTarget = (id) => fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${id}`).catch(() => {});

let opera, web;
try {
  opera = spawn(OPERA, [
    `--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore" });
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await sleep(500);
    try {
      sw = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json())
        .find((t) => t.type === "service_worker" && t.url.endsWith("/background.js"));
    } catch {}
  }
  if (!sw) throw new Error("extension did not load");
  const popupUrl = sw.url.replace(/background\.js$/, "popup.html");

  // Detection: no ?theme=, no saved choice -> this is Opera GX.
  {
    const t = await newTarget(popupUrl);
    const c = await cdpSession(t.webSocketDebuggerUrl);
    await sleep(800);
    const r = await c.send("Runtime.evaluate", { expression: "document.documentElement.dataset.theme + '|' + document.getElementById('theme').options[0].text", returnByValue: true });
    const [detected, label] = r.result.value.split("|");
    check("Opera GX is detected and gets the Opera GX theme", detected === "operagx", `${detected}, picker says "${label}"`);
    c.close();
    await closeTarget(t.id);
  }

  const shots = [];
  for (const theme of THEMES) {
    for (const mode of theme === "operagx" ? ["dark"] : ["light", "dark"]) {
      const t = await newTarget(`${popupUrl}?theme=${theme}`);
      const c = await cdpSession(t.webSocketDebuggerUrl);
      await c.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: mode }] });
      await c.send("Emulation.setDeviceMetricsOverride", { width: 300, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(600);
      await c.send("Runtime.evaluate", { expression: "document.getElementById('settingsBox').open = true" });
      await sleep(200);
      const { result } = await c.send("Runtime.evaluate", {
        expression: "JSON.stringify({ h: document.body.scrollHeight, theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor })",
        returnByValue: true,
      });
      const info = JSON.parse(result.value);
      const shot = await c.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 300, height: Math.min(info.h, 900), scale: 1 } });
      const file = `${theme}-${mode}.png`;
      fs.writeFileSync(path.join(OUT, file), Buffer.from(shot.data, "base64"));
      shots.push({ file, theme, mode, applied: info.theme, bg: info.bg });
      check(`${theme} ${mode} renders with its own theme`, info.theme === theme, info.bg);
      c.close();
      await closeTarget(t.id);
    }
  }
  const bgs = new Set(shots.filter((s) => s.mode === "dark").map((s) => s.bg));
  check("dark themes don't all share one background", bgs.size >= 6, `${bgs.size} distinct dark backgrounds`);

  // Gallery: every shot side by side, captured as one image.
  const gallery = `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:20px;background:#808389;font:13px system-ui;color:#fff;display:flex;flex-wrap:wrap;gap:18px;width:1700px}
    figure{margin:0} figcaption{margin:0 0 6px;font-weight:600} img{display:block;width:300px;border-radius:8px;box-shadow:0 2px 10px #0006}
  </style>${shots.map((s) => `<figure><figcaption>${s.theme} · ${s.mode}</figcaption><img src="/${s.file}"></figure>`).join("")}`;
  web = http.createServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(gallery); }
    const f = path.join(OUT, path.basename(req.url));
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "image/png" });
    res.end(fs.readFileSync(f));
  }).listen(WEB_PORT, "127.0.0.1");
  const g = await newTarget(`http://127.0.0.1:${WEB_PORT}/`);
  const gc = await cdpSession(g.webSocketDebuggerUrl);
  await gc.send("Emulation.setDeviceMetricsOverride", { width: 1740, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(1500);
  const { result: gh } = await gc.send("Runtime.evaluate", { expression: "document.documentElement.scrollHeight", returnByValue: true });
  const gshot = await gc.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1740, height: gh.value, scale: 1 } });
  fs.writeFileSync(path.join(OUT, "gallery.png"), Buffer.from(gshot.data, "base64"));
  gc.close();
  console.log(`wrote ${shots.length} screenshots and gallery.png to ${OUT}`);
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  web?.close();
  try {
    execSync(`powershell -NoProfile -Command "for ($i = 0; $i -lt 20; $i++) { $p = Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' }; if (-not $p) { break }; $p | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 }"`, { stdio: "ignore" });
  } catch {}
  try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch {}
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
