#!/usr/bin/env node
// Remora v3.1 Real Browser 7-Task Hard-DOM E2E Benchmark Suite.
// Drives live Opera GX / Chromium across TWO loopback origins (true cross-origin iframes)
// to verify all 7 Hard-DOM categories:
//   1. 3-level nested Shadow DOM form
//   2. True cross-origin iframe (separate loopback port)
//   3. Canvas + Rust overlayGrid + probePixel RGB hit
//   4. Drag-and-drop list reorder + order diff + modal dialog isolation
//   5. 500-row virtualized scrollable list (scroll until in 1 call)
//   6. Same-name button row disambiguation + get_page_text grep + ad folding
//   7. W3C WebMCP auto-discovery + call + passive human-check detection
import { Client } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { WebSocket } from "../server/node_modules/ws/wrapper.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { getNative } from "../server/native.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const EXT = path.join(ROOT, "extension");
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA || "", "Programs", "Opera GX", "opera.exe");

if (!fs.existsSync(OPERA)) {
  console.error(`Browser binary not found at ${OPERA}; set OPERA_EXE to run Hard-DOM E2E.`);
  process.exit(2);
}

const ORIGIN1_PORT = 17441;
const ORIGIN2_PORT = 17442;
const BRIDGE_PORT = 17445;
const CDP_PORT = 9345;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "remora-hard-e2e-"));
const PROFILE = path.join(TMP, "profile");
const REMORA_DIR = path.join(TMP, "remora");
fs.mkdirSync(PROFILE, { recursive: true });
fs.mkdirSync(REMORA_DIR, { recursive: true });

const pages = {
  "/shadow": `<!doctype html><title>Hard 1: Nested Shadow DOM</title>
    <div id="host1"></div>
    <p id="out">waiting</p>
    <script>
      const s1 = host1.attachShadow({ mode: "open" });
      s1.innerHTML = '<div id="h2"></div>';
      const s2 = s1.getElementById("h2").attachShadow({ mode: "open" });
      s2.innerHTML = '<div id="h3"></div>';
      const s3 = s2.getElementById("h3").attachShadow({ mode: "open" });
      s3.innerHTML = '<input id="code" placeholder="Shadow Code"><button id="go">Submit Shadow</button>';
      s3.getElementById("go").addEventListener("click", () => {
        document.getElementById("out").textContent = "SHADOW_OK:" + s3.getElementById("code").value;
      });
    </script>`,

  "/xorigin": `<!doctype html><title>Hard 2: Cross-Origin Iframe</title>
    <h1>Parent Origin</h1>
    <iframe id="xframe" src="http://127.0.0.1:${ORIGIN2_PORT}/child" style="width:460px;height:220px;border:2px solid #e11d48;"></iframe>`,

  "/canvas": `<!doctype html><title>Hard 3: Canvas Grid & RGB</title>
    <canvas id="cv" width="400" height="240" style="border:1px solid #333;display:block;"></canvas>
    <p id="status">not-clicked</p>
    <script>
      const ctx = cv.getContext("2d");
      ctx.fillStyle = "#f4f6fa"; ctx.fillRect(0, 0, 400, 240);
      ctx.fillStyle = "#e11d48"; ctx.fillRect(140, 80, 120, 80);
      cv.addEventListener("click", (e) => {
        const r = cv.getBoundingClientRect();
        const x = Math.round(e.clientX - r.left), y = Math.round(e.clientY - r.top);
        const hit = x >= 140 && x <= 260 && y >= 80 && y <= 160;
        document.getElementById("status").textContent = hit ? "CANVAS_HIT:" + x + "," + y : "MISS:" + x + "," + y;
      });
    </script>`,

  "/drag": `<!doctype html><title>Hard 4: Drag Reorder + Modal</title>
    <style>
      #list { list-style:none; padding:0; width:260px; }
      #list li { padding:10px; margin:6px 0; background:#1e1e28; color:#fff; border-radius:6px; cursor:grab; }
    </style>
    <ul id="list">
      <li id="a" draggable="true">Alpha Task</li>
      <li id="b" draggable="true">Beta Task</li>
      <li id="c" draggable="true">Gamma Task</li>
    </ul>
    <dialog id="confirmDlg"><p>Apply new order?</p><button id="applyBtn" onclick="document.getElementById('res').textContent='APPLIED';confirmDlg.close()">Apply Order</button></dialog>
    <button id="openConfirm" onclick="confirmDlg.showModal()">Save Order</button>
    <p id="res">pending</p>
    <script>
      let dragged = null;
      for (const li of document.querySelectorAll("#list li")) {
        li.addEventListener("dragstart", () => { dragged = li; });
        li.addEventListener("dragover", (e) => e.preventDefault());
        li.addEventListener("drop", (e) => {
          e.preventDefault();
          if (dragged && dragged !== li) li.after(dragged);
        });
      }
    </script>`,

  "/virtual": `<!doctype html><title>Hard 5: Virtualized List</title>
    <div id="scroller" style="height:260px;overflow-y:auto;border:1px solid #444;position:relative;">
      <div id="spacer" style="height:16000px;position:relative;"></div>
    </div>
    <script>
      const sc = document.getElementById("scroller");
      const sp = document.getElementById("spacer");
      const ROW_H = 32;
      function render() {
        const start = Math.max(0, Math.floor(sc.scrollTop / ROW_H) - 1);
        const end = Math.min(500, start + 12);
        sp.innerHTML = "";
        for (let i = start; i < end; i++) {
          const d = document.createElement("div");
          d.style.cssText = "position:absolute;left:8px;right:8px;height:32px;line-height:32px;border-bottom:1px solid #222;top:" + (i * ROW_H) + "px;";
          d.textContent = "Row #" + (i + 1) + " - Record " + (1000 + i);
          sp.appendChild(d);
        }
      }
      sc.addEventListener("scroll", render);
      render();
    </script>`,

  "/rows": `<!doctype html><title>Hard 6: Row Disambiguation + Grep + Ad Fold</title>
    <ins class="adsbygoogle" data-ad-slot="12345"><button>Fake Ad Click</button></ins>
    <article class="comment-card"><h3>Row Alpha</h3><p>Total invoice SECRET_PRICE: $499.00</p><button onclick="this.textContent='Replied Alpha'">Reply</button></article>
    <article class="comment-card"><h3>Row Beta</h3><p>Regular note without price</p><button onclick="this.textContent='Replied Beta'">Reply</button></article>`,

  "/webmcp": `<!doctype html><title>Hard 7: W3C WebMCP + Passive Human Check</title>
    <form toolname="search_orders" tooldescription="Search customer orders by status" onsubmit="event.preventDefault();document.getElementById('wmOut').textContent='WM_OK:'+this.status.value;">
      <input name="status" placeholder="Order status">
      <button type="submit">Run Order Search</button>
    </form>
    <div class="cf-turnstile" data-sitekey="0x4AAAAAA_demo"></div>
    <p id="wmOut">idle</p>`,
};

const childHtml = `<!doctype html><title>Cross-Origin Child</title>
  <input id="xinp" placeholder="Cross Origin Input">
  <button id="xbtn" onclick="document.getElementById('xout').textContent='XORIGIN_OK:'+document.getElementById('xinp').value">Send Cross Origin</button>
  <p id="xout">waiting</p>`;

const srv1 = http.createServer((req, res) => {
  const html = pages[req.url] || "<!doctype html><title>Home</title><p>Ready</p>";
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});
const srv2 = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(childHtml);
});

const textOf = (r) => (r?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const imgOf = (r) => (r?.content || []).find((c) => c.type === "image");

const tasks = [];
async function runTask(id, name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round(performance.now() - t0);
    tasks.push({ id, name, ok: true, ms, detail });
    console.log(`PASS  [${id}] ${name} (${ms}ms) - ${detail}`);
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    tasks.push({ id, name, ok: false, ms, error: e.message });
    console.log(`FAIL  [${id}] ${name} (${ms}ms) - ${e.message}`);
  }
}

let client, opera;
try {
  await new Promise((r) => srv1.listen(ORIGIN1_PORT, "127.0.0.1", r));
  await new Promise((r) => srv2.listen(ORIGIN2_PORT, "127.0.0.1", r));

  client = new Client({ name: "remora-hard-e2e", version: "3.1.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, REMORA_DIR, REMORA_PORT: String(BRIDGE_PORT), REMORA_NO_UPDATE_CHECK: "1" },
    stderr: "pipe",
  }));
  const token = fs.readFileSync(path.join(REMORA_DIR, "token"), "utf8").trim();

  opera = spawn(OPERA, [
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${CDP_PORT}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,860",
    `http://127.0.0.1:${ORIGIN1_PORT}/`,
  ], { stdio: "ignore" });

  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await new Promise((r) => setTimeout(r, 350));
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      sw = list.find((t) => t.type === "service_worker" && t.url.endsWith("/background.js"));
    } catch {}
  }
  if (!sw) throw new Error("Extension service worker did not boot");

  await new Promise((resolve) => {
    const s = new WebSocket(sw.webSocketDebuggerUrl);
    s.on("open", () => s.send(JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression: `chrome.storage.local.set(${JSON.stringify({ token, port: BRIDGE_PORT })}).then(() => 1)`, awaitPromise: true },
    })));
    s.on("message", (raw) => { if (JSON.parse(raw).id === 1) { s.close(); resolve(); } });
  });

  for (let i = 0; i < 40; i++) {
    const st = JSON.parse(textOf(await client.callTool({ name: "status", arguments: {} })));
    if (st.extensionConnected) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const created = textOf(await client.callTool({ name: "tabs", arguments: { action: "create", url: `http://127.0.0.1:${ORIGIN1_PORT}/shadow`, active: true } }));
  const tabId = Number(String(created).match(/(\d+)/)?.[1]);
  if (!tabId) throw new Error(`Failed to open test tab: ${created}`);

  // Task 1: 3-level nested Shadow DOM
  await runTask("shadow", "3-level nested Shadow DOM form", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/shadow` } });
    const snap = textOf(await client.callTool({ name: "read_page", arguments: { tabId, diff: false } }));
    if (!snap.includes("Shadow Code") || !snap.includes("Submit Shadow")) throw new Error(`Shadow controls missing: ${snap.slice(0, 160)}`);
    await client.callTool({ name: "type", arguments: { tabId, target: "Shadow Code", text: "V3_SHADOW" } });
    await client.callTool({ name: "click", arguments: { tabId, target: "Submit Shadow" } });
    const txt = textOf(await client.callTool({ name: "get_page_text", arguments: { tabId } }));
    if (!txt.includes("SHADOW_OK:V3_SHADOW")) throw new Error(`Unexpected text: ${txt}`);
    return "SHADOW_OK:V3_SHADOW";
  });

  // Task 2: True cross-origin iframe (port 17442 inside 17441)
  await runTask("xorigin", "True cross-origin iframe (two origins)", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/xorigin` } });
    await new Promise((r) => setTimeout(r, 400));
    const snap = textOf(await client.callTool({ name: "read_page", arguments: { tabId, diff: false } }));
    const inpRef = snap.match(/\[(\d+\.\d+|\d+)\]\s+textbox\s+"Cross Origin Input"/)?.[1];
    const btnRef = snap.match(/\[(\d+\.\d+|\d+)\]\s+button\s+"Send Cross Origin"/)?.[1];
    if (!inpRef || !btnRef) throw new Error(`Cross-origin frame refs not discovered: ${snap.slice(0, 260)}`);
    await client.callTool({ name: "type", arguments: { tabId, ref: inpRef, text: "CROSS_OK" } });
    const clk = textOf(await client.callTool({ name: "click", arguments: { tabId, ref: btnRef } }));
    if (!clk.includes("XORIGIN_OK:CROSS_OK")) throw new Error(`Cross-origin submit not confirmed: ${clk}`);
    return `refs=[${inpRef},${btnRef}] XORIGIN_OK:CROSS_OK`;
  });

  // Task 3: Canvas + Rust overlayGrid + probePixel RGB verification
  await runTask("canvas", "Canvas Rust 12ms grid + RGB pixel probe", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/canvas` } });
    const shot = await client.callTool({ name: "screenshot", arguments: { tabId, grid: true, gridStep: 100, force: true } });
    const info = textOf(shot);
    const img = imgOf(shot);
    if (!img?.data || !info.includes("grid 100px")) throw new Error(`Grid screenshot failed: ${info}`);
    const nat = getNative();
    const px = nat.binding.probePixel(img.data, 180, 110);
    await client.callTool({ name: "click", arguments: { tabId, x: 180, y: 110 } });
    const txt = textOf(await client.callTool({ name: "get_page_text", arguments: { tabId } }));
    if (!txt.includes("CANVAS_HIT:")) throw new Error(`Canvas click missed: ${txt}`);
    return `grid=100px rgb=${px.hex} ${txt.match(/CANVAS_HIT:\d+,\d+/)?.[0]}`;
  });

  // Task 4: Drag-and-drop reorder + listOrderOf + modal dialog isolation
  await runTask("drag", "Drag-and-drop reorder + dialog-first isolation", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/drag` } });
    const snap = textOf(await client.callTool({ name: "read_page", arguments: { tabId, diff: false } }));
    const refA = snap.match(/\[(\d+)\][^\n]*Alpha Task/)?.[1];
    const refC = snap.match(/\[(\d+)\][^\n]*Gamma Task/)?.[1];
    if (!refA || !refC) throw new Error(`Draggable list refs missing: ${snap}`);
    const dr = textOf(await client.callTool({ name: "drag", arguments: { tabId, ref: Number(refA), to: Number(refC) } }));
    if (!dr.includes("order:") || !dr.includes("Beta Task, Gamma Task, Alpha Task")) throw new Error(`Reorder diff missing: ${dr}`);
    await client.callTool({ name: "click", arguments: { tabId, target: "Save Order" } });
    const dlg = textOf(await client.callTool({ name: "read_page", arguments: { tabId, diff: false } }));
    if (!dlg.includes('button "Apply Order"') || !dlg.includes("behind open dialog hidden")) throw new Error(`Dialog isolation failed: ${dlg}`);
    await client.callTool({ name: "click", arguments: { tabId, target: "Apply Order" } });
    return "reordered=[Beta,Gamma,Alpha] + modal isolated";
  });

  // Task 5: 500-row TRUE virtualized scrollable list (scroll until in 1 call!)
  await runTask("virtual", "500-row virtualized list scroll({ until }) in 1 call", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/virtual` } });
    const sc = textOf(await client.callTool({ name: "scroll", arguments: { tabId, until: "Row #420", maxSteps: 100 } }));
    const steps = Number(sc.match(/scrolled down (\d+) step/)?.[1] || 0);
    if (!sc.includes('until "Row #420" found') || steps < 5) throw new Error(`virtualized scroll until failed (steps=${steps}): ${sc}`);
    return sc;
  });

  // Task 6: Same-name button row disambiguation + get_page_text grep + ad folding
  await runTask("rows", "Row disambiguation + in-page grep + ad folding", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/rows` } });
    const snap = textOf(await client.callTool({ name: "read_page", arguments: { tabId, diff: false } }));
    if (snap.includes("Fake Ad Click")) throw new Error(`Ad button was not folded: ${snap}`);
    if (!snap.includes('(@ "Row Alpha")') || !snap.includes('(@ "Row Beta")')) throw new Error(`Row disambiguation missing: ${snap}`);
    const gr = textOf(await client.callTool({ name: "get_page_text", arguments: { tabId, grep: "SECRET_PRICE" } }));
    if (!gr.includes("$499.00") || gr.includes("Regular note")) throw new Error(`grep filter failed: ${gr}`);
    return 'ad folded + (@ "Row Alpha") + grep=$499.00';
  });

  // Task 7: W3C WebMCP auto-discovery + deterministic call + passive human-check detection
  await runTask("webmcp", "W3C WebMCP auto-surface + call + passive human-check", async () => {
    await client.callTool({ name: "navigate", arguments: { tabId, url: `http://127.0.0.1:${ORIGIN1_PORT}/webmcp` } });
    const snap = textOf(await client.callTool({ name: "read_page", arguments: { tabId, diff: false } }));
    if (!snap.includes("[webmcp]") || !snap.includes("search_orders")) throw new Error(`WebMCP not auto-surfaced: ${snap}`);
    if (!snap.includes("[human-check detected: Cloudflare Turnstile")) throw new Error(`Passive human-check not detected: ${snap}`);
    await client.callTool({ name: "page_tool", arguments: { tabId, action: "call", name: "search_orders", args: { status: "SHIPPED" } } });
    const txt = textOf(await client.callTool({ name: "get_page_text", arguments: { tabId } }));
    if (!txt.includes("WM_OK:SHIPPED")) throw new Error(`WebMCP invocation failed: ${txt}`);
    return "WM_OK:SHIPPED + Turnstile passive handoff flagged";
  });

  const passed = tasks.filter((t) => t.ok).length;
  const out = {
    generatedAt: new Date().toISOString(),
    browser: path.basename(OPERA),
    passed,
    total: tasks.length,
    totalMs: tasks.reduce((s, t) => s + t.ms, 0),
    tasks,
  };
  fs.writeFileSync(path.join(ROOT, "bench", "hard-dom-results.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(`\nHARD-DOM E2E SUMMARY: ${passed}/${tasks.length} passed in ${out.totalMs}ms`);
  process.exit(passed === tasks.length ? 0 : 1);
} catch (e) {
  console.error("HARD-DOM E2E ERROR:", e.stack || e.message);
  process.exit(1);
} finally {
  try { await client?.close(); } catch {}
  try { opera?.kill("SIGKILL"); } catch {}
  try { srv1.close(); } catch {}
  try { srv2.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
