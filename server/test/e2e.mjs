// End-to-end test: throwaway Opera GX profile + unpacked extension + real MCP server over stdio.
// Usage (from opera-bridge/server):  node test/e2e.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const EXT = path.join(root, "extension");
const SERVER = path.join(root, "server", "index.mjs");
const PORT = 17399, CDP_PORT = 9333, WEB_PORT = 17398;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA, "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "gx-bridge-e2e-"));
const TOKEN = fs.readFileSync(path.join(os.homedir(), ".opera-bridge", "token"), "utf8").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, ok, info = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`);
  if (!ok) failures++;
}

// --- test page
const PAGE = `<!doctype html><title>GX bridge test</title>
<h1>Bridge test page</h1>
<button id="b" onclick="this.textContent='clicked!'; console.log('button-clicked')">Press me</button>
<input id="name" placeholder="Your name">
<select id="pick"><option>alpha</option><option>beta</option></select>
<a href="/two">Go to page two</a>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted:' + this.q.value"><input name="q" id="q" placeholder="Search box"><button>Go</button></form>
<label><input type="checkbox" id="cb"> Agree</label>
<div id="hov" onmouseenter="this.textContent='hovered'" style="padding:10px">Hover target</div>
<p id="out"></p>
<script>console.warn('page-loaded'); setTimeout(() => { throw new Error('boom-test') }, 50);</script>`;
const web = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/two" ? "<title>Two</title><p>second page</p>" : PAGE);
}).listen(WEB_PORT, "127.0.0.1");

// --- MCP client(s)
async function mcpClient() {
  const c = new Client({ name: "e2e", version: "0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER],
    env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) }, stderr: "inherit",
  }));
  return c;
}
const textOf = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${textOf(r)}`);
  return r;
};

let opera, swEval, daemon;
try {
  // Always-on daemon owns the port; MCP clients relay through it (the real setup).
  daemon = spawn(process.execPath, [SERVER, "--daemon"], {
    env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) }, stdio: ["ignore", "ignore", "pipe"],
  });
  let daemonLog = "";
  daemon.stderr.on("data", (d) => (daemonLog += d));
  for (let i = 0; i < 20 && !daemonLog.includes("daemon hub listening"); i++) await sleep(250);
  check("daemon starts and owns the port", daemonLog.includes("daemon hub listening"));

  let hub = await mcpClient();

  // --- launch Opera GX with the unpacked extension in a temp profile
  opera = spawn(OPERA, [
    `--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore", detached: false });

  // --- find the extension service worker and seed its token/port
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      sw = list.find((t) => t.type === "service_worker" && t.url.endsWith("/background.js"));
    } catch {}
  }
  check("extension service worker loaded in Opera GX", !!sw, sw?.url);
  if (!sw) throw new Error("extension did not load");

  swEval = (expression) => new Promise((resolve, reject) => {
    const s = new WebSocket(sw.webSocketDebuggerUrl);
    s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })));
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.id !== 1) return;
      s.close();
      const r = m.result;
      if (r?.exceptionDetails) return reject(new Error("swEval: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)));
      resolve(r?.result?.value);
    });
    s.on("error", reject);
  });
  // The worker can show up in /json/list a moment before its extension APIs exist: retry.
  for (let i = 0; ; i++) {
    try { await swEval(`chrome.storage.local.set(${JSON.stringify({ token: TOKEN, port: PORT })})`); break; }
    catch (e) { if (i >= 20 || !/chrome is not defined/.test(e.message)) throw e; await sleep(250); }
  }

  let status;
  for (let i = 0; i < 30; i++) {
    status = JSON.parse(textOf(await call(hub, "status")));
    if (status.extensionConnected) break;
    await sleep(500);
  }
  check("extension connects to bridge", status.extensionConnected, status.extension?.userAgent?.match(/OPR\/[\d.]+/)?.[0]);

  const driveSuite = async (d) => {
    // --- drive a page
    const created = JSON.parse(textOf(await call(hub, "tabs_create", { url: `http://127.0.0.1:${WEB_PORT}/` })));
    const tabId = created.tabId;
    const D = `[${d}]`;
    check(`tabs_create + wait for load [${d}]`, created.title === "GX bridge test", created.title);

    const tabs = JSON.parse(textOf(await call(hub, "tabs_list")));
    check(`tabs_list includes new tab ${D}`, tabs.some((t) => t.tabId === tabId));

    const snap = textOf(await call(hub, "read_page", { tabId }));
    const btnRef = snap.match(/\[(ref_\d+)\] button "Press me"/)?.[1];
    const inRef = snap.match(/\[(ref_\d+)\] textbox "Your name"/)?.[1];
    const selRef = snap.match(/\[(ref_\d+)\] combobox/)?.[1];
    check(`read_page lists refs ${D}`, btnRef && inRef && selRef, `${btnRef} ${inRef} ${selRef}`);

    const found = textOf(await call(hub, "find", { tabId, query: "page two" }));
    check(`find ${D}`, /link "Go to page two"/.test(found));

    const clickMsg = textOf(await call(hub, "click", { tabId, ref: btnRef }));
    check(`click reports driver ${D}`, clickMsg.includes(`via ${d}`), clickMsg);
    const btnText = textOf(await call(hub, "javascript", { tabId, code: "document.getElementById('b').textContent" }));
    check(`click by ref ${D}`, btnText.includes("clicked!"), btnText);

    await call(hub, "click", { tabId, ref: inRef });
    await call(hub, "type", { tabId, text: "Xore" });
    await call(hub, "key", { tabId, keys: "End shift+Home" });
    await call(hub, "type", { tabId, text: "GX" });
    const val = textOf(await call(hub, "javascript", { tabId, code: "document.getElementById('name').value" }));
    check(`type + key combos (select-all via shift+Home replaced text) ${D}`, val.includes("GX") && !val.includes("Xore"), val);

    await call(hub, "form_input", { tabId, ref: selRef, value: "beta" });
    const sel = textOf(await call(hub, "javascript", { tabId, code: "document.getElementById('pick').value" }));
    check(`form_input select ${D}`, sel.includes("beta"), sel);

    const shot = await call(hub, "screenshot", { tabId });
    const img = shot.content.find((c) => c.type === "image");
    const jpg = Buffer.from(img.data, "base64");
    check(`screenshot returns JPEG ${D}`, jpg.subarray(0, 2).toString("hex") === "ffd8", textOf(shot));
    let dims = null;
    for (let i = 2; i < jpg.length - 9;) {
      const marker = jpg[i + 1], len = jpg.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) { dims = { h: jpg.readUInt16BE(i + 5), w: jpg.readUInt16BE(i + 7) }; break; }
      i += 2 + len;
    }
    const vp = JSON.parse(textOf(await call(hub, "javascript", { tabId, code: "JSON.stringify({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})" })));
    check(`screenshot pixels == CSS viewport px ${D}`, dims && Math.abs(dims.w - vp.w) <= 20 && Math.abs(dims.h - vp.h) <= 20,
      `image ${dims?.w}x${dims?.h}, viewport ${vp.w}x${vp.h} @dpr ${vp.dpr}`);

    // Coordinate click: locate the button via JS, click at its CSS center (same frame as the screenshot).
    await call(hub, "javascript", { tabId, code: "document.getElementById('b').textContent='Press me'" });
    const rect = JSON.parse(textOf(await call(hub, "javascript", { tabId, code: "(() => { const r = document.getElementById('b').getBoundingClientRect(); return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()" })));
    await call(hub, "click", { tabId, x: rect.x, y: rect.y });
    const btn2 = textOf(await call(hub, "javascript", { tabId, code: "document.getElementById('b').textContent" }));
    check(`click by coordinates ${D}`, btn2.includes("clicked!"), btn2);

    const js = async (code) => textOf(await call(hub, "javascript", { tabId, code }));
    const snap2 = textOf(await call(hub, "read_page", { tabId }));
    const qRef = snap2.match(/\[(ref_\d+)\] textbox "Search box"/)?.[1];
    const cbRef = snap2.match(/\[(ref_\d+)\] checkbox "Agree"/)?.[1];
    await call(hub, "click", { tabId, ref: qRef });
    await call(hub, "type", { tabId, text: "cats" });
    await call(hub, "key", { tabId, keys: "Enter" });
    check(`Enter submits the form ${D}`, (await js("document.getElementById('out').textContent")).includes("submitted:cats"));
    await call(hub, "key", { tabId, keys: "Tab" });
    check(`Tab moves focus to the next control ${D}`, (await js("document.activeElement.tagName")).includes("BUTTON"),
      await js("document.activeElement.outerHTML"));
    await call(hub, "click", { tabId, ref: cbRef });
    check(`click toggles a checkbox ${D}`, (await js("String(document.getElementById('cb').checked)")).includes("true"));
    const hr = JSON.parse(await js("(() => { const r = document.getElementById('hov').getBoundingClientRect(); return JSON.stringify({x: r.x + 20, y: r.y + r.height/2}); })()"));
    await call(hub, "hover", { tabId, x: hr.x, y: hr.y });
    check(`hover fires mouseenter ${D}`, (await js("document.getElementById('hov').textContent")).includes("hovered"));
    await call(hub, "click", { tabId, ref: inRef, clickCount: 3 });
    await call(hub, "key", { tabId, keys: "Backspace" });
    check(`triple-click + Backspace clears a field ${D}`, (await js("JSON.stringify(document.getElementById('name').value)")) === '""',
      await js("document.getElementById('name').value"));

    const logs = textOf(await call(hub, "console_messages", { tabId }));
    check(`console_messages captures console.log ${D}`, logs.includes("button-clicked"));

    const text = textOf(await call(hub, "get_page_text", { tabId }));
    check(`get_page_text ${D}`, text.includes("Bridge test page"));

    await call(hub, "navigate", { tabId, url: `http://127.0.0.1:${WEB_PORT}/two` });
    const back = JSON.parse(textOf(await call(hub, "navigate", { tabId, url: "back" })));
    check(`navigate + back ${D}`, back.title === "GX bridge test", back.title);

    await call(hub, "scroll", { tabId, direction: "down" });
    check(`scroll ${D}`, true);
    return tabId;
  };

  await driveSuite("cdp");
  // Same checks with page events only: what Firefox and Safari use.
  await swEval(`chrome.storage.local.set({ driver: "dom" })`);
  await sleep(500);
  const tabId = await driveSuite("dom");
  await swEval(`chrome.storage.local.set({ driver: "auto" })`);

  // --- second Claude session relays through the hub
  const relay = await mcpClient();
  const rs = JSON.parse(textOf(await call(relay, "status")));
  const rtabs = JSON.parse(textOf(await call(relay, "tabs_list")));
  check("second MCP instance relays through hub", rs.extensionConnected && rtabs.some((t) => t.tabId === tabId));
  await relay.close();

  // --- hammering Reconnect must end connected, with the popup state agreeing
  await swEval("for (let i = 0; i < 8; i++) gxReconnect(); true");
  await sleep(3000);
  const afterSpam = JSON.parse(textOf(await call(hub, "status")));
  const popupState = await swEval("gxState().status");
  const stillWorks = JSON.parse(textOf(await call(hub, "tabs_list"))).some((t) => t.tabId === tabId);
  check("reconnect spam: still connected, popup says connected, commands work",
    afterSpam.extensionConnected && popupState === "connected" && stillWorks, `popup=${popupState}`);

  // --- bad token is rejected
  const rejected = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: "nope" })));
    s.on("close", (code) => resolve(code));
    s.on("error", () => resolve(-1));
  });
  check("wrong token rejected", rejected === 4001, `close code ${rejected}`);

  const webOrigin = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: "https://evil.example" });
    s.on("open", () => resolve("opened"));
    s.on("error", () => resolve("refused"));
  });
  check("web-page origin refused", webOrigin === "refused");

  // --- Disconnect stays off until Connect
  const connectedAt = JSON.parse(textOf(await call(hub, "status"))).extension.connectedAt;
  await swEval("chrome.storage.local.set({ enabled: false })");
  await sleep(1500);
  const offNow = JSON.parse(textOf(await call(hub, "status")));
  await sleep(8000); // longer than several retry/alarm cycles
  const offLater = JSON.parse(textOf(await call(hub, "status")));
  const offState = await swEval("gxState().status");
  check("Disconnect drops the connection and it stays off", !offNow.extensionConnected && !offLater.extensionConnected && offState === "off", `popup=${offState}`);

  await swEval("chrome.storage.local.set({ enabled: true })");
  let reconn;
  for (let i = 0; i < 20; i++) { reconn = JSON.parse(textOf(await call(hub, "status"))); if (reconn.extensionConnected) break; await sleep(250); }
  check("Connect re-establishes it", reconn.extensionConnected && (await swEval("gxState().status")) === "connected");

  // --- Claude sessions coming and going don't drop Opera's connection (daemon holds it)
  const before = JSON.parse(textOf(await call(hub, "status"))).extension.connectedAt;
  await hub.close();
  await sleep(2000);
  hub = await mcpClient();
  const after = JSON.parse(textOf(await call(hub, "status")));
  check("connection survives MCP session restart", after.extensionConnected && after.extension.connectedAt === before && before !== connectedAt);

  await call(hub, "tabs_close", { tabId });
  await hub.close();
} catch (e) {
  failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  web.close();
  daemon?.kill();
  // Kill every Opera process using the temp profile (Opera spawns a process tree).
  try {
    execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`, { stdio: "ignore" });
  } catch {}
  await sleep(1000);
  fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  console.log(failures ? `\n${failures} failure(s)` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}
