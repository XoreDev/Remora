// Token benchmark: a fixed, realistic session through the real MCP server and extension (throwaway Opera GX),
// counting what the agent receives. Text ~ chars/4 tokens; images ~ width*height/750 tokens (after the
// model's own resize to at most 1568 px on the long edge), which is how Claude bills images.
//
// Usage (from opera-bridge/server):  node test/bench.mjs [out.json]
// BENCH_ROOT=<another checkout> measures that checkout instead (for before/after).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT as HERE_ROOT, TOKEN, sleep, cleanupKeys } from "./shared.mjs";

const ROOT = process.env.BENCH_ROOT ? path.resolve(process.env.BENCH_ROOT) : HERE_ROOT;
const SERVER = path.join(ROOT, "server", "index.mjs");
const EXT = path.join(ROOT, "extension");
const PORT = 17392, CDP_PORT = 9336, WEB_PORT = 17391;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA, "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "gx-bridge-bench-"));

// ---------------------------------------------------------------- fixture pages
const links = (n, label, base) => Array.from({ length: n }, (_, i) => `<a href="${base}/${label.toLowerCase()}-${i}?utm_source=nav&ref=${i}">${label} ${i}</a>`).join(" ");
const HEAVY = `<!doctype html><title>Heavy news site</title>
<header><nav>${links(40, "Section", "/s")}</nav><input placeholder="Search the site"><button>Search</button></header>
<aside>${links(60, "Related", "/r")}</aside>
<main><article><h1>Main story headline</h1>
${Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i}: ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore. ".repeat(3)}</p>`).join("")}
${Array.from({ length: 20 }, (_, i) => `<button>Action ${i}</button>`).join(" ")}
<form><input placeholder="Your email"><select><option>Daily</option><option>Weekly</option></select><textarea placeholder="Comment"></textarea><button>Subscribe</button></form>
</article></main>
<footer>${links(40, "Footer", "/f")}</footer>`;
const APP = `<!doctype html><title>Todo app</title>
<h1>Todos</h1><input id="new" placeholder="New todo"><button id="add" onclick="add()">Add</button>
<ul id="list"></ul><div id="toast" role="status"></div>
<div style="height:2000px"></div>
<script>function add(){const v=document.getElementById('new').value||'untitled';const li=document.createElement('li');
li.innerHTML='<label><input type=checkbox> '+v+'</label> <button>Delete</button>';document.getElementById('list').append(li);
document.getElementById('new').value='';document.getElementById('toast').textContent='Added "'+v+'"';}</script>`;
const web = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url.startsWith("/app") ? APP : HEAVY);
}).listen(WEB_PORT, "127.0.0.1");

// ---------------------------------------------------------------- measuring
const rows = [];
function imageTokens(b64) {
  const buf = Buffer.from(b64, "base64");
  let w = 0, h = 0;
  if (buf[0] === 0x89) { w = buf.readUInt32BE(16); h = buf.readUInt32BE(20); }
  else for (let i = 2; i < buf.length - 9;) {
    const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xc3) { h = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); break; }
    i += 2 + len;
  }
  const f = Math.min(1, 1568 / Math.max(w, h));
  return { tokens: Math.round((w * f) * (h * f) / 750), w, h };
}
function measure(label, r) {
  let text = 0, img = 0, dims = "";
  for (const c of r.content) {
    if (c.type === "text") text += c.text.length;
    if (c.type === "image") { const t = imageTokens(c.data); img += t.tokens; dims = `${t.w}x${t.h}`; }
  }
  const tokens = Math.round(text / 4) + img;
  rows.push({ label, tokens, textChars: text, imageTokens: img, dims });
  return r;
}
const textOf = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");

let opera, daemon;
const out = process.argv[2];
try {
  daemon = spawn(process.execPath, [SERVER, "--daemon"], { env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) }, stdio: "ignore" });
  await sleep(1500);
  const client = new Client({ name: "bench", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) } }));
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));
  const defsChars = JSON.stringify(tools).length + (client.getInstructions?.() || "").length; // instructions travel with them
  rows.push({ label: "tool definitions + instructions (every message)", tokens: Math.round(defsChars / 4), textChars: defsChars, tools: tools.length });
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error(`${name}: ${textOf(r)}`);
    return r;
  };
  // Old and new API names.
  const tabsList = (args = {}) => names.has("tabs_list") ? call("tabs_list", args) : call("tabs", { action: "list", ...args });
  const tabsCreate = (url) => names.has("tabs_create") ? call("tabs_create", { url }) : call("tabs", { action: "create", url });
  const tabIdOf = (r) => { const t = textOf(r); try { return JSON.parse(t).tabId; } catch { return Number(t.match(/^[* ](\d+) /m)?.[1]); } };

  opera = spawn(OPERA, [`--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "--window-size=1600,1000", "about:blank"], { stdio: "ignore" });
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await sleep(500);
    try { sw = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.endsWith("/background.js")); } catch {}
  }
  if (!sw) throw new Error("extension did not load");
  for (let i = 0; ; i++) {
    const ok = await new Promise((resolve) => {
      const s = new WebSocket(sw.webSocketDebuggerUrl);
      s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `chrome.storage.local.set(${JSON.stringify({ token: TOKEN, port: PORT })}).then(() => 1)`, awaitPromise: true } })));
      s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(!m.result?.exceptionDetails); } });
      s.on("error", () => resolve(false));
    });
    if (ok) break;
    if (i > 20) throw new Error("could not seed token");
    await sleep(250);
  }
  for (let i = 0; i < 40; i++) {
    if (JSON.parse(textOf(await call("status"))).extensionConnected) break;
    await sleep(250);
  }

  // 25 tabs with long, realistic URLs.
  for (let i = 0; i < 24; i++) await tabsCreate(`http://127.0.0.1:${WEB_PORT}/heavy/article-${i}?utm_source=newsletter&utm_medium=email&utm_campaign=autumn-sale-${i}&session=${"x".repeat(40)}`);
  const heavyTab = tabIdOf(await tabsCreate(`http://127.0.0.1:${WEB_PORT}/heavy`));
  measure("tabs list (25 tabs)", await tabsList());
  measure("read_page (busy page)", await call("read_page", { tabId: heavyTab }));
  measure("get_page_text (busy page)", await call("get_page_text", { tabId: heavyTab }));
  measure("find 'Subscribe'", await call("find", { tabId: heavyTab, query: "Subscribe" }));
  measure("screenshot (default)", await call("screenshot", { tabId: heavyTab }));
  measure("console_messages", await call("console_messages", { tabId: heavyTab }));

  // App loop: type, add, verify. Old API: verify by screenshot; new API: the action result reports it.
  const appTab = tabIdOf(await tabsCreate(`http://127.0.0.1:${WEB_PORT}/app`));
  const snap = textOf(measure("read_page (small app)", await call("read_page", { tabId: appTab })));
  const ref = (re) => snap.match(re)?.[1];
  const inputRef = ref(/\[((?:ref_)?\d+)\] textbox "New todo"/), addRef = ref(/\[((?:ref_)?\d+)\] button "Add"/);
  measure("click field", await call("click", { tabId: appTab, ref: inputRef }));
  measure("type text", await call("type", { tabId: appTab, text: "Buy milk" }));
  const clickAdd = measure("click Add", await call("click", { tabId: appTab, ref: addRef }));
  const reportsToast = /Added "Buy milk"/.test(textOf(clickAdd));
  rows.push({ label: "  -> click result shows what changed", tokens: 0, note: String(reportsToast) });
  if (!reportsToast) measure("verify with screenshot (needed without change reports)", await call("screenshot", { tabId: appTab }));
  measure("key Enter", await call("key", { tabId: appTab, keys: "Enter" }));
  measure("scroll", await call("scroll", { tabId: appTab, direction: "down" }));
  measure("navigate", await call("navigate", { tabId: appTab, url: `http://127.0.0.1:${WEB_PORT}/heavy?from=app` }));

  const perTurnDefs = rows[0].tokens;
  const session = rows.slice(1).reduce((s, r) => s + r.tokens, 0);
  const report = { root: ROOT, rows, outputsTotal: session, toolDefinitions: perTurnDefs,
    // A typical agent turn re-sends the tool definitions; assume one turn per tool call above.
    sessionTotal: session + perTurnDefs * rows.filter((r) => r.textChars || r.imageTokens).length };
  console.table(rows.map((r) => ({ step: r.label, tokens: r.tokens, ...(r.dims ? { image: r.dims } : {}), ...(r.note ? { note: r.note } : {}) })));
  console.log(`outputs total: ${report.outputsTotal} tokens; tool definitions: ${perTurnDefs}/turn; session total incl. definitions: ${report.sessionTotal}`);
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  await client.close();
} catch (e) {
  console.log("FAIL", e.message);
  process.exitCode = 1;
} finally {
  web.close();
  daemon?.kill();
  try {
    execSync(`powershell -NoProfile -Command "for ($i = 0; $i -lt 20; $i++) { $p = Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' }; if (-not $p) { break }; $p | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 }"`, { stdio: "ignore" });
  } catch {}
  try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch {}
  cleanupKeys();
  process.exit(process.exitCode || 0);
}
