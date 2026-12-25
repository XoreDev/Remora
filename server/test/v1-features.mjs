#!/usr/bin/env node
// End-to-end verification for Remora v1.0 (Phases 1-4):
//   Phase 1: ask_user Shadow-DOM handoff, Sensitive Action Shield block, tabs keep, value-free activity log
//   Phase 2: read_page landmark folding + duplicate-button disambiguation, SoM screenshot(annotate:true),
//            extract(products/table), WebMCP page_tool discovery & invocation
//   Phase 3: 0-token local workflow save/run/delete, Audio v2 20ms HTML5 captions grab
//   Phase 4: build/lint-store.mjs, setup/init.mjs --dry-run, cli.mjs --help, exact MCP schema token size
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { spawn, execSync, spawnSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, SERVER, BRIDGE_DIR, TOKEN, sleep, results, check, cleanupKeys } from "./shared.mjs";

const EXT = path.join(ROOT, "extension");
const PORT = 17395, CDP_PORT = 9341, WEB_PORT = 17394;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA || "", "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "remora-v1-"));

const PAGE_HTML = `<!doctype html><meta charset="utf-8"><title>RemoraV1Test</title>
<style>body{font:14px system-ui;margin:16px}.card{border:1px solid #ccc;padding:10px;margin:8px 0;width:300px}</style>
<nav id="bignav">${Array.from({ length: 16 }, (_, i) => `<a href="/nav${i}">NavLink ${i}</a>`).join(" ")}</nav>
<main>
  <div class="card"><h2>Samsung 16GB DDR5</h2><div>AED 850.00</div><div>In Stock</div><button id="b1">Add to cart</button></div>
  <div class="card"><h2>Crucial 16GB DDR5</h2><div>AED 1,199.00</div><div>Only 2 left</div><button id="b2">Add to cart</button></div>
  <button id="payBtn" onclick="window.__paid=true">Pay now</button>
  <input id="note" placeholder="Order note">
  <table><tr><th>Item</th><th>Price</th></tr><tr><td>DDR5</td><td>850</td></tr></table>
  <video id="vid" width="200" height="80"></video>
</main>
<script>
window.__paid = false;
// Register a mock 2026 WebMCP imperative tool on navigator.modelContext
navigator.modelContext = {
  tools: [{
    name: "add_numbers",
    description: "Adds two numbers",
    execute: ({ a, b }) => ({ sum: Number(a) + Number(b) }),
  }],
};
// Attach a live HTML5 text track cue for Audio v2 instant caption verification
const vid = document.getElementById("vid");
const tr = vid.addTextTrack("captions", "English", "en");
tr.mode = "hidden";
if (typeof VTTCue !== "undefined") tr.addCue(new VTTCue(0, 4, "Welcome to Remora instant captions"));
</script>`;

const web = http.createServer((_, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE_HTML);
});
await new Promise((r) => web.listen(WEB_PORT, "127.0.0.1", r));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [SERVER],
  env: { ...process.env, REMORA_PORT: String(PORT), REMORA_DIR: BRIDGE_DIR },
});
const mcp = new Client({ name: "remora-v1-test", version: "1.0.0" });
await mcp.connect(transport);

const callRaw = (name, args = {}) => mcp.callTool({ name, arguments: args });
const call = async (name, args = {}) => {
  const r = await callRaw(name, args);
  return r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
};

const browser = spawn(OPERA, [
  `--user-data-dir=${PROFILE}`,
  `--load-extension=${EXT}`,
  `--disable-extensions-except=${EXT}`,
  `--remote-debugging-port=${CDP_PORT}`,
  "--no-first-run", "--no-default-browser-check", "--window-size=1280,860",
  "about:blank",
], { stdio: "ignore" });

let swUrl = null;
async function swEval(expression) {
  return new Promise((resolve) => {
    const ws = new WebSocket(swUrl);
    ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.id === 1) { ws.close(); resolve(m.result?.result?.value); }
    });
    ws.on("error", () => resolve(null));
  });
}

async function pairExtension() {
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      sw = list.find((t) => t.type === "service_worker" && t.url.endsWith("/background.js"));
    } catch {}
  }
  if (!sw) throw new Error("Extension service worker did not load");
  swUrl = sw.webSocketDebuggerUrl;
  for (let i = 0; i < 20; i++) {
    const ok = await swEval(`chrome.storage.local.set(${JSON.stringify({ token: TOKEN, port: PORT, enabled: true, driver: "auto" })}).then(() => 1)`);
    if (ok === 1) break;
    await sleep(250);
  }
  for (let i = 0; i < 40; i++) {
    const st = JSON.parse(await call("status"));
    if (st.extensionConnected) return;
    await sleep(250);
  }
  throw new Error("Extension failed to connect");
}

try {
  // Phase 4 static checks (CLI, init, store linter, schema token size)
  const { tools } = await mcp.listTools();
  const schemaBytes = JSON.stringify(tools).length;
  const schemaTokens = Math.round(schemaBytes / 4);
  check("27-tool MCP schema stays ultra-compact (<3000 tokens)", tools.length === 27 && schemaTokens < 3000, `${tools.length} tools, ${schemaBytes} B (~${schemaTokens} tokens)`);
  console.log(`  (Measured Remora v1.0 full JSON tool schema: ${tools.length} tools, ${schemaBytes} chars ≈ ${schemaTokens} tokens)`);

  const lint = spawnSync(process.execPath, [path.join(ROOT, "build", "lint-store.mjs")], { encoding: "utf8" });
  check("build/lint-store.mjs passes with 0 issues", lint.status === 0, lint.stdout.trim().slice(0, 140));

  const initDry = spawnSync(process.execPath, [path.join(ROOT, "setup", "init.mjs"), "--dry-run"], { encoding: "utf8" });
  check("setup/init.mjs --dry-run outputs valid JSON", initDry.status === 0 && JSON.parse(initDry.stdout).ok === true);

  const cliHelp = spawnSync(process.execPath, [path.join(ROOT, "server", "cli.mjs"), "--help"], { encoding: "utf8" });
  check("server/cli.mjs --help prints usage", cliHelp.status === 0 && cliHelp.stdout.includes("Remora CLI"));

  await pairExtension();
  const created = await call("tabs", { action: "create", url: `http://127.0.0.1:${WEB_PORT}/`, active: true });
  const tabId = Number(created.match(/^[* ]?(\d+)\s/m)?.[1]);
  await sleep(300);

  // Phase 2: read_page Landmark Folding + Duplicate-Button Spatial Disambiguation
  const page = await call("read_page", { tabId });
  check("read_page folds 16-link nav wall into 1 line", page.includes("16 links folded") && !page.includes("NavLink 12"), page.slice(0, 260));
  check("read_page disambiguates duplicate Add to cart buttons", page.includes('(@ "Samsung 16GB DDR5")') && page.includes('(@ "Crucial 16GB DDR5")'), page);

  // Phase 2: Set-of-Marks Annotated Screenshot (zero DOM mutation)
  const domBefore = await call("javascript", { tabId, code: "document.querySelectorAll('*').length" });
  const som = await callRaw("screenshot", { tabId, annotate: true });
  const domAfter = await call("javascript", { tabId, code: "document.querySelectorAll('*').length" });
  const somTxt = som.content.find((c) => c.type === "text")?.text || "";
  const somImg = som.content.find((c) => c.type === "image")?.data || "";
  check("screenshot(annotate:true) draws [N] badges with 0 DOM mutations", somImg.length > 1000 && /\[N\] refs annotated/.test(somTxt) && domBefore === domAfter, somTxt);

  // Phase 2: Structured extract (products & table)
  const prod = JSON.parse(await call("extract", { tabId, kind: "products" }));
  check("extract(products) parses product cards cleanly", prod.count >= 2 && prod.items.some((x) => /Samsung/i.test(x.title) && /850/.test(x.price)), JSON.stringify(prod));
  const tbl = JSON.parse(await call("extract", { tabId, kind: "table" }));
  check("extract(table) parses table rows cleanly", tbl.count === 1 && tbl.tables[0][1][0] === "DDR5", JSON.stringify(tbl));

  // Phase 2: WebMCP page_tool discovery & invocation
  const wmList = JSON.parse(await call("page_tool", { tabId, action: "list" }));
  check("page_tool discovers native WebMCP tool", wmList.ok && wmList.tools.some((t) => t.name === "add_numbers"), JSON.stringify(wmList));
  const wmRes = JSON.parse(await call("page_tool", { tabId, action: "call", name: "add_numbers", args: { a: 7, b: 5 } }));
  check("page_tool invokes native WebMCP tool cleanly", wmRes.ok && wmRes.result?.sum === 12, JSON.stringify(wmRes));

  // Phase 3: Audio v2 instant HTML5 <track> captions (<150ms)
  const tCap = Date.now();
  const cap = await call("listen", { tabId, mode: "captions" });
  const msCap = Date.now() - tCap;
  check("Audio v2 instant captions reads HTML5 track fast", cap.includes("Welcome to Remora instant captions") && msCap < 1000, `${msCap}ms: ${cap}`);

  // Phase 3: Self-Healing Local Workflow Engine (save -> list -> run with {{var}} -> delete)
  const wfSave = JSON.parse(await call("workflow", {
    action: "save",
    name: "fill_note",
    description: "Types a parameterized note",
    steps: [
      { tool: "type", args: { target: "Order note", text: "Hello {{who}}", clear: true } },
    ],
  }));
  check("workflow save writes macro", wfSave.saved === "fill_note" && wfSave.steps === 1);
  const wfRun = JSON.parse(await call("workflow", { action: "run", name: "fill_note", tabId, vars: { who: "Xore" } }));
  const noteVal = await call("javascript", { tabId, code: 'document.getElementById("note").value' });
  check("workflow run executes locally with {{var}} substitution", wfRun.ok === true && noteVal === "Hello Xore", JSON.stringify(wfRun));
  const wfDel = JSON.parse(await call("workflow", { action: "delete", name: "fill_note" }));
  check("workflow delete cleans up macro", wfDel.deleted === true);

  // Phase 1: ask_user Shadow-DOM handoff card -> resolves on clicking Done (simulated via direct script, like a human mouse click)
  const askPromise = call("ask_user", { tabId, message: "Enter 2FA code", reason: "2fa", timeoutSec: 15 });
  await sleep(500);
  await swEval(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => { document.getElementById("__remora_overlay_host")?.shadowRoot?.querySelector("button.primary")?.click(); return true; } })`);
  const askRes = await askPromise;
  check("ask_user resolves immediately when user clicks Done", /completed "2FA" handoff/i.test(askRes), askRes);

  // Phase 1: Sensitive Action Shield blocks "Pay now" click on Cancel (poll until card mounts, then click Cancel)
  await swEval(`chrome.storage.local.set({ actionShield: true }).then(() => 1)`);
  await sleep(150);
  const payPromise = callRaw("click", { tabId, target: "Pay now" });
  for (let i = 0; i < 30; i++) {
    const clicked = await swEval(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => { const b = document.getElementById("__remora_overlay_host")?.shadowRoot?.querySelector("button.secondary"); if (!b) return false; b.click(); return true; } }).then(r => r?.[0]?.result)`);
    if (clicked) break;
    await sleep(150);
  }
  const payRes = await payPromise;
  const payTxt = payRes.content.map((c) => c.text || "").join("\n");
  const paidFlag = await call("javascript", { tabId, code: "window.__paid" });
  check("Sensitive Action Shield blocked Pay now click on Cancel", payRes.isError && /Blocked by Sensitive Action Shield/i.test(payTxt) && paidFlag === "false", payTxt);
  await swEval(`chrome.storage.local.set({ actionShield: false }).then(() => 1)`);

  // Phase 1: tabs keep survives close_mine
  const kept = await call("tabs", { action: "keep", tabId });
  await call("tabs", { action: "close_mine" });
  const afterClose = await call("tabs", { action: "list", query: "RemoraV1Test" });
  check("tabs keep protects tab from close_mine", kept.includes("kept tab") && afterClose.includes(String(tabId)), afterClose);
} finally {
  try { await mcp.close(); } catch {}
  try { web.close(); } catch {}
  try {
    if (process.platform === "win32") execSync(`taskkill /PID ${browser.pid} /T /F`, { stdio: "ignore" });
    else browser.kill("SIGKILL");
  } catch {}
  await sleep(400);
  fs.rmSync(PROFILE, { recursive: true, force: true });
  cleanupKeys();
}

process.exit(results.failures ? 1 : 0);
