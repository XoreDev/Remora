// Shared pieces of the browser e2e tests: test page, MCP client, checks, and the page-driving suite
// that every browser and driver must pass.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import http from "node:http";
import { WebSocket } from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..", "..");
export const SERVER = path.join(ROOT, "server", "index.mjs");
// Tests use their own key folder, so they never touch (or pair against) the real ~/.remora.
// Servers spawned by the tests inherit REMORA_DIR through process.env.
export const BRIDGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "remora-keys-"));
process.env.REMORA_DIR = BRIDGE_DIR;
export const TOKEN = (await import("node:crypto")).randomBytes(24).toString("hex");
fs.writeFileSync(path.join(BRIDGE_DIR, "token"), TOKEN);
export const extToken = () => fs.readFileSync(path.join(BRIDGE_DIR, "extension-token"), "utf8").trim();
export const cleanupKeys = () => fs.rmSync(BRIDGE_DIR, { recursive: true, force: true });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The bridge's pairing requests, and approving one (what setup/pair.mjs does), over a client connection.
export function pairingCall(port, params) {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}`);
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.type === "welcome") return s.send(JSON.stringify({ id: 1, method: "__pairing", params }));
      if (m.id === 1) { s.close(); resolve(m); }
    });
    s.on("error", reject);
  });
}
// Waits for the extension at `origin` to ask, checks its code is the one `shownCode()` reads from its popup,
// and approves it. Returns { code, shown }.
export async function approveWhenAsked(port, origin, shownCode) {
  let req;
  for (let i = 0; i < 60 && !req; i++) {
    req = (await pairingCall(port, { action: "list" })).result?.requests.find((q) => q.origin === origin);
    if (!req) await sleep(200);
  }
  if (!req) return { code: null, shown: null };
  const shown = await shownCode();
  if (shown && shown.includes(req.code)) await pairingCall(port, { action: "approve", code: req.code });
  return { code: req.code, shown };
}

export const results = { failures: 0 };
export function check(name, ok, info = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`);
  if (!ok) results.failures++;
}

const PAGE = `<!doctype html><title>Remora test</title>
<h1>Bridge test page</h1>
<button id="b" onclick="this.textContent='clicked!'; console.log('button-clicked')">Press me</button>
<input id="name" placeholder="Your name">
<select id="pick"><option>alpha</option><option>beta</option></select>
<a href="/two">Go to page two</a>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted:' + this.q.value"><input name="q" id="q" placeholder="Search box"><button>Go</button></form>
<label><input type="checkbox" id="cb"> Agree</label>
<div id="hov" onmouseenter="this.textContent='hovered'" style="padding:10px">Hover target</div>
<p id="out"></p>
<button id="later" onclick="setTimeout(() => document.getElementById('out').textContent = 'Loaded later', 600)">Load later</button>
<div style="height:3000px">tall spacer</div>
<a href="/bottom">Bottom link</a>
<script>console.warn('page-loaded'); setTimeout(() => { throw new Error('boom-test') }, 50);</script>`;

// Edge cases: native dialogs, an iframe, a file input.
const EDGE = `<!doctype html><title>Edge cases</title>
<button id="ask" onclick="document.getElementById('ans').textContent = 'answer:' + confirm('Delete it?')">Ask me</button>
<p id="ans"></p>
<input type="file" id="file" onchange="document.getElementById('ans').textContent = 'file:' + this.files[0]?.name">
<button id="pick" onclick="document.getElementById('hf').click()">Choose photo</button>
<input type="file" id="hf" style="display:none" onchange="document.getElementById('ans').textContent = 'hidden:' + this.files[0].name + ':' + this.files[0].size">
<div id="dz" tabindex="0" style="padding:6px;border:1px dashed" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.getElementById('ans').textContent = 'dropped:' + event.dataTransfer.files[0].name">Drop files here</div>
<div id="card" draggable="true" tabindex="0" style="padding:6px;width:120px;background:#eee" ondragstart="event.dataTransfer.setData('text/plain', 'card-1')">Card one</div>
<div id="bin" tabindex="0" style="padding:6px;margin-left:300px;width:150px;border:1px solid" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.getElementById('ans').textContent = 'binned:' + event.dataTransfer.getData('text/plain')">Done column</div>
<div style="position:relative;width:300px;height:20px;background:#ddd;margin:6px 0"><div id="knob" role="slider" tabindex="0" aria-label="Volume" style="position:absolute;left:0;width:20px;height:20px;background:#333;touch-action:none"></div></div>
<script>
{ const k = document.getElementById('knob'); let sx = null, left = 0;
  k.addEventListener('pointerdown', (e) => { sx = e.clientX - left; });
  addEventListener('pointermove', (e) => { if (sx == null) return; left = Math.max(0, Math.min(280, e.clientX - sx)); k.style.left = left + 'px'; });
  addEventListener('pointerup', () => { if (sx != null) document.getElementById('ans').textContent = 'slid:' + Math.round(left); sx = null; }); }
</script>
<iframe id="fr" src="/frame" style="width:400px;height:120px"></iframe>
<iframe id="xfr" src="http://localhost:PORT/frame?x" style="width:400px;height:120px"></iframe>`;
const FRAME = `<!doctype html><title>Frame</title><button id="inner" onclick="this.textContent='inner clicked'">Inner button</button>
<input id="fi" placeholder="Frame field">`;

// Sensitive fields (synthetic values only): password, one-time code, card fields, a field that turns into a
// password after it was read, and a password inside an iframe. A plain text field is the positive control.
const SECRET = `<!doctype html><title>Sign in</title>
<label>Nickname <input id="nick"></label>
<label>Password <input id="pw" type="password"></label>
<label>Code <input id="otp" inputmode="numeric" autocomplete="one-time-code"></label>
<label>Card number <input id="cc" autocomplete="section-pay billing cc-number"></label>
<label>Expiry month <select id="exp" autocomplete="billing cc-exp-month"><option value="">--</option><option>07</option><option>11</option></select></label>
<label>Flip <input id="flip"></label>
<button id="ask" onclick="document.getElementById('ans').textContent = 'got ' + (prompt('Enter the code') ? 'an answer' : 'nothing')">Ask code</button>
<p id="ans"></p>
<iframe src="/secretframe" style="width:400px;height:80px"></iframe>`;
const SECRET_FRAME = `<!doctype html><title>Frame</title><label>Frame password <input id="fpw" type="password"></label>`;

// Native dialogs: buttons the "user" presses with the browser's own automation, and the agent's actions.
const DIALOGS = `<!doctype html><title>Dialogs</title>
<button id="c" onclick="document.getElementById('ans').textContent = 'answer:' + confirm('Really?')">Confirm</button>
<button id="slow" onclick="const t = Date.now(); while (Date.now() - t < 2500) {} this.textContent = 'Slow done'">Slow</button>
<button id="wrap" onclick="const prev = window.confirm; window.confirm = function (m) { window.__wrapped = (window.__wrapped || 0) + 1; return prev.call(window, m); }; this.textContent = 'Wrapped'">Wrap</button>
<form onsubmit="event.preventDefault(); document.getElementById('ans').textContent = 'submit:' + confirm('Send it?')"><label>Message <input id="msg"></label></form>
<p id="ans"></p>
<iframe src="/frame" style="width:300px;height:80px"></iframe>`;
// Tab ownership: a page that opens a popup, and one whose button keeps the page busy for a moment.
const OPENER = `<!doctype html><title>Opener</title>
<button id="o" onclick="window.open('/two?popup')">Open popup</button>
<button id="s" onclick="const t = Date.now(); while (Date.now() - t < 1500) {} this.textContent = 'Busy done'">Busy</button>`;
// Recording: a page that logs while it loads and fetches on a click.
const NET = `<!doctype html><title>Net</title><script>console.log('net-page-loaded')</script>
<button id="f" onclick="fetch('/api/data?n=' + Date.now()).then((r) => r.text()).then((t) => document.getElementById('out').textContent = t)">Fetch</button>
<p id="out"></p>`;

const COUNTER = `<title>Counter</title><button id="c" onclick="document.getElementById('n').textContent = +document.getElementById('n').textContent + 1">Count</button>
<p>count <span id="n">0</span></p><input id="f" aria-label="Field">`;
// A chat box built like Slate (Discord) or Lexical: its own model changes only through beforeinput, which it
// cancels and renders itself. Text the browser inserts on its own (no beforeinput) shows on screen but isn't in
// the model, so Enter sends nothing. Enter with text "sends" it into #sent.
const EDITOR = `<!doctype html><title>Editor</title>
<div id="ed" role="textbox" aria-label="Message box" contenteditable="true" style="border:1px solid;min-height:2em"></div>
<ul id="sent"></ul><p id="model"></p>
<script>
const ed = document.getElementById("ed"); let model = "";
const render = () => {
  ed.innerHTML = model ? "<p><span data-leaf></span></p>" : '<p><span data-zero-width>\\uFEFF<br></span></p>';
  if (model) ed.querySelector("[data-leaf]").textContent = model;
  document.getElementById("model").textContent = "model:" + model;
  const s = getSelection(), n = ed.querySelector("p").lastChild; s.collapse(n, n.childNodes.length || n.length || 0);
};
ed.addEventListener("beforeinput", (e) => {
  e.preventDefault();
  if (e.inputType === "insertText" || e.inputType === "insertReplacementText") model += e.data ?? e.dataTransfer?.getData("text/plain") ?? "";
  else if (e.inputType === "deleteContentBackward") model = model.slice(0, -1);
  else if (e.inputType === "deleteContent" || e.inputType === "deleteByCut") model = "";
  render();
});
ed.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey) return;
  e.preventDefault();
  if (!model) return;
  const li = document.createElement("li"); li.textContent = model; document.getElementById("sent").append(li);
  model = ""; render();
});
render();
</script>`;
// Two iframes: one from this site, one from another (localhost is another origin than 127.0.0.1).
const MIXED = (port) => `<title>Mixed</title><p>Mixed page</p>
<iframe src="/frame" style="width:300px;height:80px"></iframe>
<iframe src="http://localhost:${port}/frame" style="width:300px;height:80px"></iframe>`;
// Wave 1 fixture: open Shadow DOM web component + semantic ARIA state flags + DOM cleanliness check.
const WAVE1 = `<!doctype html><title>Wave 1</title>
<button id="acc" aria-expanded="false" onclick="this.setAttribute('aria-expanded', this.getAttribute('aria-expanded') === 'true' ? 'false' : 'true')">Details</button>
<button id="tab1" role="tab" aria-selected="true">Overview</button>
<button id="tog" aria-pressed="true">Bold</button>
<div id="chk" role="checkbox" tabindex="0" aria-checked="mixed">Select all</div>
<input id="email" aria-label="Email" required aria-invalid="true" aria-errormessage="email-err" aria-busy="true">
<span id="email-err">Email is required</span>
<div id="host"></div>
<script>
const root = document.getElementById("host").attachShadow({ mode: "open" });
root.innerHTML = \`
  <button id="sb">Shadow Ping</button>
  <input id="si" aria-label="Shadow Note" placeholder="Shadow note">
  <p id="so">shadow-idle</p>
\`;
root.getElementById("sb").onclick = () => { root.getElementById("so").textContent = "shadow-pong"; };
</script>`;
// Speed Pack fixture: mini chat SPA with delayed search results, icon-only Reply button (SVG title + data-testid),
// and an inner scrollable message pane (window itself does not scroll).
const SPEED = `<!doctype html><title>SpeedChat</title><style>
html,body{margin:0;height:100vh;overflow:hidden;display:flex;flex-direction:column;font:14px system-ui}
#pane{flex:1;overflow-y:auto;padding:8px} .msg{height:80px;border-bottom:1px solid #eee}
</style>
<input id="q" type="search" placeholder="Search">
<div id="results"></div>
<div id="pane">${Array.from({ length: 15 }, (_, i) => `<div class="msg">Old message ${i}</div>`).join("")}<div id="latest" class="msg">Latest photo</div></div>
<button id="iconReply" data-testid="reply-button"><svg width="16" height="16"><title>Reply</title></svg></button>
<input id="pw" type="password" aria-label="Secret Pass" placeholder="Secret Pass">
<div id="composer"></div>
<ul id="sent"></ul>
<script>
document.getElementById("q").addEventListener("input", (e) => {
  const v = e.target.value.trim();
  const res = document.getElementById("results");
  res.innerHTML = "";
  if (v.toLowerCase().includes("mayusi")) {
    setTimeout(() => {
      const b = document.createElement("button");
      b.textContent = "Mayusi";
      b.onclick = () => {
        setTimeout(() => {
          document.getElementById("composer").innerHTML = '<input id="chatbox" placeholder="Send a chat">';
          const cb = document.getElementById("chatbox");
          cb.addEventListener("keydown", (ke) => {
            if (ke.key !== "Enter" || !cb.value) return;
            const li = document.createElement("li"); li.textContent = cb.value;
            document.getElementById("sent").append(li); cb.value = "";
          });
        }, 150);
      };
      res.append(b);
    }, 150);
  }
});
</script>`;
export function startWeb(port) {
  return http.createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/api/data") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"hello":"remora"}'); }
    if (path === "/api/big") {
      // 3 MB of text with no Content-Length (chunked): a recorder must not read all of it.
      res.writeHead(200, { "content-type": "text/plain" });
      const chunk = "x".repeat(100_000);
      for (let i = 0; i < 30; i++) res.write(chunk);
      return res.end();
    }
    if (path === "/api/broken") { res.writeHead(500, { "content-type": "text/plain" }); return res.end("server fell over"); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(path === "/two" ? "<title>Two</title><p>second page</p>" : path === "/edge" ? EDGE.replace("PORT", port)
      : path === "/frame" ? FRAME : path === "/opener" ? OPENER : path === "/dialogs" ? DIALOGS : path === "/net" ? NET : path === "/secret" ? SECRET : path === "/secretframe" ? SECRET_FRAME : path === "/counter" ? COUNTER : path === "/editor" ? EDITOR : path === "/mixed" ? MIXED(port) : path === "/wave1" ? WAVE1 : path === "/speed" ? SPEED : PAGE);
  }).listen(port, "127.0.0.1");
}

export async function mcpClient(port) {
  const c = new Client({ name: "e2e", version: "0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER],
    env: { ...process.env, REMORA_PORT: String(port) }, stderr: "inherit",
  }));
  return c;
}

export const textOf = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
export const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${textOf(r)}`);
  return r;
};

function jpegSize(jpg) {
  for (let i = 2; i < jpg.length - 9;) {
    const marker = jpg[i + 1], len = jpg.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { h: jpg.readUInt16BE(i + 5), w: jpg.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

// Parses a tab line ("*123 Title | host/path").
export const tabOf = (r) => {
  const m = textOf(r).match(/^[* ](\d+) (.*?) \| (.*)$/m);
  return m ? { tabId: Number(m[1]), title: m[2], url: m[3] } : {};
};

// Drives the test page through every tool. `d` is the driver expected to be in use; `label` tags the output.
export async function driveSuite(hub, d, webPort, label = d) {
  const D = `[${label}]`;
  const created = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/` }));
  const tabId = created.tabId;
  check(`tabs create + wait for load ${D}`, created.title === "Remora test", created.title);
  const js = async (code) => textOf(await call(hub, "javascript", { tabId, code }));

  const list = textOf(await call(hub, "tabs", { action: "list" }));
  check(`tabs list includes new tab ${D}`, new RegExp(`^[* ]${tabId} `, "m").test(list));
  const filtered = textOf(await call(hub, "tabs", { action: "list", query: "Remora test" }));
  check(`tabs list query filters ${D}`, /^\d+ tabs matching/.test(filtered) && filtered.includes(String(tabId)), filtered.split("\n")[0]);

  const snap = textOf(await call(hub, "read_page", { tabId }));
  const refOf = (re) => snap.match(re)?.[1];
  const btnRef = refOf(/\[(\d+)\] button "Press me"/), inRef = refOf(/\[(\d+)\] textbox "Your name"/),
    selRef = refOf(/\[(\d+)\] combobox "alpha beta"/), qRef = refOf(/\[(\d+)\] textbox "Search box"/),
    cbRef = refOf(/\[(\d+)\] checkbox "Agree"/), laterRef = refOf(/\[(\d+)\] button "Load later"/),
    twoRef = refOf(/\[(\d+)\] link "Go to page two"/);
  check(`read_page lists refs ${D}`, btnRef && inRef && selRef && qRef && cbRef && laterRef && twoRef,
    `${btnRef} ${inRef} ${selRef} ${qRef} ${cbRef} ${laterRef} ${twoRef}`);
  check(`read_page leaves out-of-view elements to scope "page" ${D}`,
    /more interactive elements outside the viewport/.test(snap) && !snap.includes("Bottom link"), snap.split("\n").pop());
  check(`read_page scope "page" includes them ${D}`, textOf(await call(hub, "read_page", { tabId, scope: "page" })).includes("Bottom link"));

  const found = textOf(await call(hub, "find", { tabId, query: "page two" }));
  check(`find ${D}`, /link "Go to page two" \/two/.test(found), found);

  const clickMsg = textOf(await call(hub, "click", { tabId, ref: btnRef }));
  check(`click reports driver ${D}`, clickMsg.includes(`via ${d}`), clickMsg.split("\n")[0]);
  check(`click by ref ${D}`, (await js("document.getElementById('b').textContent")).includes("clicked!"));
  check(`click reports the changed element ${D}`, clickMsg.includes(`~ [${btnRef}] button "clicked!"`), clickMsg);

  await call(hub, "click", { tabId, ref: inRef });
  const typed = textOf(await call(hub, "type", { tabId, text: "Xore" }));
  check(`type reports the new value ${D}`, typed.includes(`~ [${inRef}] textbox "Your name" ="Xore"`), typed);
  await call(hub, "key", { tabId, keys: "End shift+Home" });
  await call(hub, "type", { tabId, text: "GX", changes: false });
  const val = await js("document.getElementById('name').value");
  check(`type + key combos (shift+Home selection replaced by typing) ${D}`, val.includes("GX") && !val.includes("Xore"), val);

  await call(hub, "form_input", { tabId, ref: selRef, value: "beta" });
  check(`form_input select ${D}`, (await js("document.getElementById('pick').value")).includes("beta"));

  // Screenshots: 1024 px wide by default, coordinates map back, identical images aren't resent.
  // (A blinking text cursor changes the pixels between shots, so take focus off the field first.)
  await js("document.activeElement.blur(); 0");
  await new Promise((r) => setTimeout(r, 300));
  const shot = await call(hub, "screenshot", { tabId });
  const jpg = Buffer.from(shot.content.find((c) => c.type === "image").data, "base64");
  check(`screenshot returns JPEG ${D}`, jpg.subarray(0, 2).toString("hex") === "ffd8", textOf(shot));
  const dims = jpegSize(jpg);
  const reported = textOf(shot).match(/ (\d+)x(\d+)/);
  check(`screenshot is at most 1024 px wide and matches what it reports ${D}`,
    dims && reported && dims.w <= 1024 && Math.abs(dims.w - +reported[1]) <= 2 && Math.abs(dims.h - +reported[2]) <= 2,
    `image ${dims?.w}x${dims?.h}, ${textOf(shot)}`);
  const again = await call(hub, "screenshot", { tabId });
  check(`an identical screenshot isn't resent ${D}`, !again.content.some((c) => c.type === "image") && /unchanged/.test(textOf(again)), textOf(again));
  const el = await call(hub, "screenshot", { tabId, ref: btnRef });
  const elDims = jpegSize(Buffer.from(el.content.find((c) => c.type === "image").data, "base64"));
  check(`element screenshot crops to the element ${D}`, elDims && elDims.w < 300 && elDims.h < 100, `${elDims?.w}x${elDims?.h}`);

  // Coordinate click in screenshot pixels: the button's CSS center times the screenshot scale.
  const full = await call(hub, "screenshot", { tabId, force: true });
  const fullDims = jpegSize(Buffer.from(full.content.find((c) => c.type === "image").data, "base64"));
  const cssW = Number(textOf(full).match(/viewport (\d+)x/)?.[1]) || fullDims.w;
  const scale = fullDims.w / cssW;
  await js("document.getElementById('b').textContent='Press me'");
  const rect = JSON.parse(await js("(() => { const r = document.getElementById('b').getBoundingClientRect(); return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()"));
  await call(hub, "click", { tabId, x: rect.x * scale, y: rect.y * scale });
  check(`click at screenshot coordinates ${D}`, (await js("document.getElementById('b').textContent")).includes("clicked!"), `scale ${scale.toFixed(3)}`);
  await js("document.getElementById('b').textContent='Press me'");
  await call(hub, "click", { tabId, x: rect.x, y: rect.y, coords: "css" });
  check(`click at CSS coordinates ${D}`, (await js("document.getElementById('b').textContent")).includes("clicked!"));

  await call(hub, "click", { tabId, ref: qRef });
  await call(hub, "type", { tabId, text: "cats" });
  const enter = textOf(await call(hub, "key", { tabId, keys: "Enter" }));
  check(`Enter submits the form ${D}`, (await js("document.getElementById('out').textContent")).includes("submitted:cats"));
  check(`key reports new text on the page ${D}`, enter.includes('+ "submitted:cats"'), enter);
  await call(hub, "key", { tabId, keys: "Tab" });
  check(`Tab moves focus to the next control ${D}`, (await js("document.activeElement.tagName")).includes("BUTTON"),
    await js("document.activeElement.outerHTML"));
  await call(hub, "click", { tabId, ref: cbRef });
  check(`click toggles a checkbox ${D}`, (await js("String(document.getElementById('cb').checked)")).includes("true"));
  const hr = JSON.parse(await js("(() => { const r = document.getElementById('hov').getBoundingClientRect(); return JSON.stringify({x: r.x + 20, y: r.y + r.height/2}); })()"));
  await call(hub, "hover", { tabId, x: hr.x, y: hr.y, coords: "css" });
  check(`hover fires mouseenter ${D}`, (await js("document.getElementById('hov').textContent")).includes("hovered"));
  await call(hub, "click", { tabId, ref: inRef, clickCount: 3 });
  await call(hub, "key", { tabId, keys: "Backspace" });
  check(`triple-click + Backspace clears a field ${D}`, (await js("JSON.stringify(document.getElementById('name').value)")) === '""',
    await js("document.getElementById('name').value"));

  // wait: for text that appears later, and a timeout that reports itself.
  await call(hub, "click", { tabId, ref: laterRef, changes: false });
  const waited = textOf(await call(hub, "wait", { tabId, text: "Loaded later", timeout: 5 }));
  check(`wait for text that appears later ${D}`, /^ok: found/.test(waited), waited);
  const timedOut = textOf(await call(hub, "wait", { tabId, text: "never appears", timeout: 1 }));
  check(`wait reports a timeout ${D}`, /^timed out/.test(timedOut), timedOut);

  // batch: several steps in one call; only the last reports changes.
  await js("document.getElementById('name').value = ''");
  const batch = textOf(await call(hub, "batch", { steps: [
    { tool: "click", args: { tabId, ref: inRef } },
    { tool: "type", args: { tabId, text: "batched" } },
    { tool: "key", args: { tabId, keys: "Tab" } },
  ] }));
  check(`batch runs every step ${D}`, (await js("document.getElementById('name').value")) === "batched" && /^3\. pressed Tab/m.test(batch), batch);
  check(`batch reports changes only for the last step ${D}`, !/^[12]\. [^\n]*\n[+~-] /m.test(batch) && /focus: /.test(batch), batch);

  const diff = textOf(await call(hub, "read_page", { tabId, diff: true }));
  check(`read_page diff shows only what changed ${D}`, /since the last read_page|no change since/.test(diff) && !diff.includes('"Go to page two"'), diff);

  // Console capture needs the user's recording (diagSuite tests its rules): turned on here as the popup does.
  await harness.grant(tabId, { minutes: 5 });
  await js("console.log('button-clicked'); setTimeout(() => { throw new Error('boom-test'); }, 0); 1");
  await sleep(500);
  const logs = textOf(await call(hub, "console_messages", { tabId }));
  check(`console_messages captures console.log while recording ${D}`, logs.includes("button-clicked"), logs.includes("button-clicked") ? "" : logs.slice(0, 200));
  check(`console_messages captures uncaught errors with message ${D}`, logs.includes("boom-test"), logs.slice(0, 300));
  await harness.stop(tabId);

  check(`get_page_text ${D}`, textOf(await call(hub, "get_page_text", { tabId })).includes("Bridge test page"));
  const page1 = textOf(await call(hub, "get_page_text", { tabId, maxChars: 20 }));
  const nextAt = Number(page1.match(/offset (\d+)/)?.[1]);
  const page2 = textOf(await call(hub, "get_page_text", { tabId, maxChars: 20, offset: nextAt }));
  check(`get_page_text pages with offset ${D}`, nextAt === 20 && page2 !== page1, page1.split("\n").pop());

  await js("scrollTo(0, 0)");
  const scrolled = textOf(await call(hub, "scroll", { tabId, direction: "down" }));
  const y = Number(await js("String(Math.round(scrollY))"));
  check(`scroll moves the page and reports where ${D}`, y > 0 && scrolled.includes(`→ ${y}/`), `${scrolled} (scrollY ${y})`);

  await js("scrollTo(0, 0)");
  const nav = textOf(await call(hub, "click", { tabId, ref: twoRef }));
  check(`a click that navigates reports the new page ${D}`, /now at: Two \|/.test(nav), nav);
  const back = tabOf(await call(hub, "navigate", { tabId, url: "back" }));
  check(`navigate + back ${D}`, back.title === "Remora test", back.title);
  return tabId;
}

// Page dialogs (alert/confirm/prompt) on the /edge page. `d` is the driver in use.
export async function dialogSuite(hub, webPort, d, label = d) {
  const D = `[${label}]`;
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/edge` })).tabId;
  const ans = async () => textOf(await call(hub, "javascript", { tabId, code: "document.getElementById('ans').textContent" }));
  const ask = textOf(await call(hub, "find", { tabId, query: "Ask me" })).match(/\[(\d+)\] button "Ask me"/)?.[1];
  const t0 = Date.now();
  const r1 = textOf(await call(hub, "click", { tabId, ref: ask }));
  const lastLine = (s) => s.split("\n").slice(-1)[0];
  check(`a click that opens confirm() returns at once and names it ${D}`, Date.now() - t0 < 8000 && /confirm.*"Delete it\?"/.test(r1), `${Date.now() - t0} ms: ${lastLine(r1)}`);
  if (d === "cdp") {
    const blocked = await hub.callTool({ name: "get_page_text", arguments: { tabId } });
    check(`other calls say a dialog is open instead of hanging ${D}`, blocked.isError && /dialog is open/.test(textOf(blocked)), textOf(blocked));
    const esc = textOf(await call(hub, "key", { tabId, keys: "Escape" }));
    check(`key Escape answers Cancel ${D}`, /answered confirm .* with Cancel/.test(esc), esc.split("\n")[0]);
  }
  check(`confirm was answered Cancel ${D}`, (await ans()) === "answer:false", await ans());
  const r2 = textOf(await call(hub, "click", { tabId, ref: ask, dialog: "accept" }));
  check(`dialog:"accept" answers OK ${D}`, (await ans()) === "answer:true" && /answered OK/.test(r2), lastLine(r2));
  await call(hub, "tabs", { action: "close", tabId });
}

// Iframes on the /edge page: one same-origin, one cross-origin (localhost vs 127.0.0.1).
export async function frameSuite(hub, webPort, label) {
  const D = `[${label}]`;
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/edge` })).tabId;
  await sleep(800);
  const page = textOf(await call(hub, "read_page", { tabId }));
  const inner = [...page.matchAll(/\[(\d+\.\d+)\] button "Inner button"/g)].map((m) => m[1]);
  check(`read_page lists elements inside both iframes with frame refs ${D}`, inner.length === 2, page);
  const found = textOf(await call(hub, "find", { tabId, query: "Frame field" }));
  const fields = [...found.matchAll(/\[(\d+\.\d+)\] textbox "Frame field"/g)].map((m) => m[1]);
  check(`find searches inside iframes ${D}`, fields.length === 2, found);
  const xRef = inner.find((r) => page.indexOf(`[${r}]`) > page.indexOf("localhost"));
  const clicked = textOf(await call(hub, "click", { tabId, ref: xRef }));
  check(`click a ref inside a cross-origin iframe ${D}`, clicked.includes(`[${xRef}]`) && clicked.includes(`"inner clicked"`), clicked);
  const xField = fields.find((r) => r.split(".")[0] === xRef.split(".")[0]);
  const typed = textOf(await call(hub, "type", { tabId, ref: xField, text: "in frame" }));
  check(`type into a field inside an iframe ${D}`, typed.includes(`="in frame"`), typed);
  await call(hub, "tabs", { action: "close", tabId });
}

// upload and drag on the /edge page.
export async function uploadDragSuite(hub, webPort, label) {
  const D = `[${label}]`;
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/edge` })).tabId;
  const ans = async () => textOf(await call(hub, "javascript", { tabId, code: "document.getElementById('ans').textContent" }));
  const refOf = async (q, re) => textOf(await call(hub, "find", { tabId, query: q })).match(re)?.[1];
  const file = path.join(os.tmpdir(), `remora-upload-${process.pid}.txt`);
  fs.writeFileSync(file, "hello from remora");
  try {
    const fileRef = await refOf("file", /\[(\d+)\] file ""/);
    const up1 = textOf(await call(hub, "upload", { tabId, ref: fileRef, paths: [file] }));
    check(`upload into a file input ${D}`, (await ans()) === `file:${path.basename(file)}`, up1.split("\n")[0]);
    const pick = await refOf("Choose photo", /\[(\d+)\] button "Choose photo"/);
    const up2 = textOf(await call(hub, "upload", { tabId, ref: pick, paths: [file] }));
    check(`upload through the button in front of a hidden input ${D}`, (await ans()) === `hidden:${path.basename(file)}:17`, `${await ans()} | ${up2.split("\n")[0]}`);
    const dz = await refOf("Drop files here", /\[(\d+)\] div "Drop files here"/);
    const up3 = textOf(await call(hub, "upload", { tabId, ref: dz, paths: [file] }));
    check(`upload drops files on a drop zone ${D}`, (await ans()) === `dropped:${path.basename(file)}`, `${await ans()} | ${up3.split("\n")[0]}`);
    const bad = await hub.callTool({ name: "upload", arguments: { tabId, ref: fileRef, paths: [file + ".missing"] } });
    check(`upload of a missing file says so ${D}`, bad.isError && /not found/.test(textOf(bad)), textOf(bad));
    const card = await refOf("Card one", /\[(\d+)\] div "Card one"/), bin = await refOf("Done column", /\[(\d+)\] div "Done column"/);
    const dr = textOf(await call(hub, "drag", { tabId, ref: card, to: bin }));
    check(`drag a draggable card onto a drop target ${D}`, (await ans()) === "binned:card-1", `${await ans()} | ${dr.split("\n")[0]}`);
    const knob = await refOf("Volume", /\[(\d+)\] slider "Volume"/);
    const kx = JSON.parse(await js(hub, tabId, "JSON.stringify((({left, top, width, height}) => ({ x: left + width / 2, y: top + height / 2 }))(document.getElementById('knob').getBoundingClientRect()))"));
    const sl = textOf(await call(hub, "drag", { tabId, ref: knob, x: kx.x + 150, y: kx.y, coords: "css" }));
    const slid = Number((await ans()).split(":")[1]);
    check(`drag a slider knob by pointer ${D}`, Math.abs(slid - 150) <= 3, `${await ans()} | ${sl.split("\n")[0]}`);
  } finally {
    fs.rmSync(file, { force: true });
    await call(hub, "tabs", { action: "close", tabId }).catch(() => {});
  }
}
const js = async (hub, tabId, code) => textOf(await call(hub, "javascript", { tabId, code }));

// The agent's own tabs: marked in the list, closed together by close_mine. Returns the tab id it made.
export async function agentTabsSuite(hub, webPort, label, groupCheck) {
  const D = `[${label}]`;
  const a = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/two` })).tabId;
  const b = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/two` })).tabId;
  const list = textOf(await call(hub, "tabs", { action: "list" }));
  check(`tabs list marks the tabs the agent opened ${D}`, new RegExp(`^[* ]${a} .*\\(yours\\)$`, "m").test(list) && new RegExp(`^[* ]${b} .*\\(yours\\)$`, "m").test(list), list);
  if (groupCheck) {
    const g = await groupCheck(a, b);
    check(`the agent's tabs share a "Remora" tab group ${D}`, g.ok, g.info);
  }
  const closed = textOf(await call(hub, "tabs", { action: "close_mine" }));
  const after = textOf(await call(hub, "tabs", { action: "list" }));
  check(`close_mine closes them ${D}`, !new RegExp(`^[* ](${a}|${b}) `, "m").test(after) && /closed 2 tab/.test(closed), closed);
}

// Values of password, one-time-code and card fields never come back in reads, searches, diffs, change
// reports or receipts (top page and iframe), while an ordinary field still shows its value.
// opts.frames: the browser runs the iframe part; opts.prompt: answering prompt() by typing (cdp);
// opts.sameWorld: page code and the javascript tool share a world (the WebKit harness), so the diff cache
// an older Remora left behind can be planted directly.
export async function sensitiveSuite(hub, webPort, label, { frames = true, prompt = false, sameWorld = false } = {}) {
  const D = `[${label}]`;
  const SECRETS = ["Hunter2-pw-77", "424242", "4111111111111111", "Flip-secret-9", "Frame-pw-31", "Prompt-code-55"];
  const seen = [];
  const run = async (name, args) => { const t = textOf(await call(hub, name, args)); seen.push(`${name}: ${t}`); return t; };
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/secret` })).tabId;
  await sleep(500);
  const page0 = await run("read_page", { tabId, scope: "page" });
  const ref = (re, txt = page0) => txt.match(re)?.[1];
  const nick = ref(/\[(\d+)\] textbox "Nickname"/), pw = ref(/\[(\d+)\] textbox "Password"/), otp = ref(/\[(\d+)\] textbox "Code"/),
    cc = ref(/\[(\d+)\] textbox "Card number"/), exp = ref(/\[(\d+)\] combobox "Expiry month/), flip = ref(/\[(\d+)\] textbox "Flip"/);
  check(`sensitive fields keep their label, role and ref ${D}`, nick && pw && otp && cc && exp && flip, `${nick} ${pw} ${otp} ${cc} ${exp} ${flip}`);

  await run("form_input", { tabId, ref: nick, value: "Plainname" });
  const f1 = await run("form_input", { tabId, ref: pw, value: SECRETS[0] });
  check(`form_input into a password: the receipt and report don't repeat the value ${D}`, !f1.includes(SECRETS[0]) && f1.includes("value hidden"), f1);
  await run("click", { tabId, ref: otp });
  const t1 = await run("type", { tabId, text: SECRETS[1] });
  check(`type into a one-time-code field: no value and no length in the receipt ${D}`, !t1.includes(SECRETS[1]) && /hidden-value field/.test(t1) && !/\b6 chars/.test(t1), t1);
  await run("click", { tabId, ref: cc });
  await run("type", { tabId, text: SECRETS[2] });
  await run("form_input", { tabId, ref: exp, value: "11" });

  const page1 = await run("read_page", { tabId, scope: "page" });
  check(`read_page shows the ordinary field's value (control) ${D}`, page1.includes(`textbox "Nickname" ="Plainname"`), page1);
  check(`read_page marks filled sensitive fields without their values ${D}`,
    page1.includes(`[${pw}] textbox "Password" (filled; value hidden)`) && page1.includes(`[${cc}] textbox "Card number" (filled; value hidden)`) &&
    !/combobox "Expiry month[^\n]*="/.test(page1), page1);
  const all = await run("read_page", { tabId, scope: "page", filter: "all" });
  check(`read_page filter "all" has no sensitive value ${D}`, !SECRETS.some((x) => all.includes(x)), all);
  // (Not in the leak scan: "No elements match" repeats the agent's own query, not anything from the page.)
  const searched = textOf(await call(hub, "find", { tabId, query: SECRETS[0] }));
  check(`find can't match on a sensitive value ${D}`, /No elements match/.test(searched), searched);
  const ordinary = await run("find", { tabId, query: "Plainname" });
  check(`find still matches an ordinary field's value (control) ${D}`, ordinary.includes(`[${nick}]`), ordinary);

  // A field read in clear, then turned into a password: neither later reads nor the diff's "-" line show it.
  // (While it's still a plain field its value is shown by design: those outputs aren't checked for leaks.)
  const plainFrom = seen.length;
  await run("form_input", { tabId, ref: flip, value: SECRETS[3] });
  const before = await run("read_page", { tabId, scope: "page" });
  check(`a plain field shows its value before it turns sensitive (control) ${D}`, before.includes(SECRETS[3]), before);
  seen.splice(plainFrom);
  await call(hub, "javascript", { tabId, code: "document.getElementById('flip').type = 'password'; 1" });
  const diff = await run("read_page", { tabId, scope: "page", diff: true });
  check(`diff after the type change doesn't bring back the cached value ${D}`, !diff.includes(SECRETS[3]) && diff.includes(`[${flip}]`), diff);
  const after = await run("read_page", { tabId, scope: "page" });
  check(`read_page after the type change hides it ${D}`, after.includes(`[${flip}] textbox "Flip" (filled; value hidden)`), after);
  if (sameWorld) {
    // Remora before 0.3.1 cached read_page lines as a plain array, values included.
    await call(hub, "javascript", { tabId, code: `window.__remoraLastSnap = ['[${flip}] textbox "Flip" ="${SECRETS[3]}"']; 1` });
    const legacy = await run("read_page", { tabId, scope: "page", diff: true });
    check(`a diff against an older Remora's cache doesn't show the value ${D}`, !legacy.includes(SECRETS[3]) && legacy.includes(`- [${flip}] textbox "Flip"`), legacy);
  }
  await run("click", { tabId, ref: flip });
  await run("key", { tabId, keys: "End" });
  await run("type", { tabId, text: "x" });

  if (prompt) {
    const ask = ref(/\[(\d+)\] button "Ask code"/);
    await run("click", { tabId, ref: ask });
    const answered = await run("type", { tabId, text: SECRETS[5] });
    check(`answering a prompt doesn't repeat the answer ${D}`, !answered.includes(SECRETS[5]) && /OK and the text given/.test(answered), answered);
  }
  if (frames) {
    const fp = ref(/\[(\d+\.\d+)\] textbox "Frame password"/, await run("read_page", { tabId }));
    check(`the iframe's password field is listed ${D}`, !!fp);
    const ft = await run("type", { tabId, ref: fp, text: SECRETS[4] });
    check(`type into an iframe password: the receipt doesn't repeat it ${D}`, !ft.includes(SECRETS[4]) && /hidden-value field/.test(ft), ft);
    const fr = await run("read_page", { tabId });
    check(`read_page of the iframe hides its value ${D}`, fr.includes(`[${fp}] textbox "Frame password" (filled; value hidden)`), fr);
    await run("find", { tabId, query: "Frame password" });
  }
  const leaks = seen.filter((t) => SECRETS.some((x) => t.includes(x)));
  check(`no output of the whole run contains a sensitive value ${D}`, !leaks.length, leaks.join("\n---\n").slice(0, 600));
  await call(hub, "tabs", { action: "close", tabId });
}

// ---------------------------------------------------------------- Patch 2: native dialogs, opt-in recording
// The harness of each browser fills these in: grant/stop (the popup's Record this tab), debug (the
// background's buffers, where reachable), and `user`, which plays the person at the keyboard: it clicks a
// page button with the browser's own automation (not Remora) and answers the real dialog if one opens.
//   user.answer(tabId, selector, accept) -> { native, ans }   native: a real dialog opened
//   user.disconnect(), user.reconnect()                       the popup's Disconnect / Connect
//   user.plantOldHook(tabId), user.retireOldHook()            a page still running 0.3.0's hook, and the repair
export const harness = {};

// Ordinary input and reading while nothing is recorded records nothing; recording covers only the tab and
// time the user chose; metadata by default, bodies only when chosen; a large response is sampled, not read
// to the end; clearing keeps the site's own Resource Timing; it ends on Stop, on time, and on Disconnect.
export async function diagSuite(hub, webPort, label, { backend }) {
  const D = `[${label}]`;
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/net` })).tabId;
  const js = async (code) => textOf(await call(hub, "javascript", { tabId, code }));
  const recorder = () => js("String(window[Symbol.for('remora.diag')] ? window[Symbol.for('remora.diag')].status().on : 'none')");
  const fetchBtn = textOf(await call(hub, "find", { tabId, query: "Fetch" })).match(/\[(\d+)\] button "Fetch"/)?.[1];
  await call(hub, "click", { tabId, ref: fetchBtn });
  await call(hub, "wait", { tabId, text: "hello", timeout: 5 });
  const off = textOf(await call(hub, "network", { tabId }));
  check(`network while not recording says so, and how to turn it on ${D}`, /isn't recorded/.test(off) && /Only the user can turn it on/.test(off), off);
  const offC = textOf(await call(hub, "console_messages", { tabId }));
  check(`console_messages while not recording says so ${D}`, /isn't recorded/.test(offC), offC);
  check(`ordinary input and reads put no recorder in the page ${D}`, (await recorder()) === "none", await recorder());
  if (harness.debug) {
    const d = await harness.debug();
    const held = (d.net.find(([t]) => t === tabId)?.[1] || 0) + (d.console.find(([t]) => t === tabId)?.[1] || 0);
    check(`ordinary input records nothing in the background either ${D}`, !d.grants[tabId] && held === 0, JSON.stringify(d));
  }

  await harness.grant(tabId, { minutes: 15 });
  const tl = textOf(await call(hub, "tabs", { action: "list" }));
  check(`tabs list marks the recorded tab ${D}`, new RegExp(`^[* ]${tabId} .*\\(recording\\)`, "m").test(tl), tl);
  await js("Promise.all([fetch('/api/data?x=1').then((r) => r.text()), fetch('/api/broken').then((r) => r.status)]).then(() => { console.log('diag-log-1'); return 'done'; })");
  await sleep(700);
  const all = textOf(await call(hub, "network", { tabId, filter: "/api/" }));
  check(`recording lists the tab's requests with status ${D}`, /GET 200 fetch .*\/api\/data/.test(all) && /GET 500 fetch .*\/api\/broken/.test(all), all);
  const errs = textOf(await call(hub, "network", { tabId, onlyErrors: true, filter: "/api/" }));
  check(`network onlyErrors keeps the failures ${D}`, /api\/broken/.test(errs) && !/api\/data/.test(errs), errs);
  const logs = textOf(await call(hub, "console_messages", { tabId }));
  check(`recording keeps console messages ${D}`, logs.includes("diag-log-1"), logs);
  const id1 = all.match(/^\[([^\]]+)\] GET 200 fetch .*\/api\/data/m)?.[1];
  const nob = textOf(await call(hub, "network", { tabId, id: id1 }));
  check(`without "keep bodies" a body isn't given out ${D}`, /bodies aren't part of this recording/.test(nob) && !nob.includes("hello"), nob);

  await harness.grant(tabId, { minutes: 15, bodies: true });
  const got = await js("Promise.all([fetch('/api/data?x=2').then((r) => r.text()), fetch('/api/big').then((r) => r.text()).then((t) => t.length)]).then((a) => String(a[1]))");
  check(`the page still gets all of a large response ${D}`, got === "3000000", got);
  await sleep(700);
  const list2 = textOf(await call(hub, "network", { tabId, filter: "/api/" }));
  const id2 = list2.match(/^\[([^\]]+)\] GET 200 fetch .*\/api\/data\?x=2/m)?.[1], big = list2.match(/^\[([^\]]+)\] GET 200 fetch .*\/api\/big/m)?.[1];
  const body = textOf(await call(hub, "network", { tabId, id: id2 }));
  check(`with "keep bodies" network id returns the body ${D}`, body.includes('{"hello":"remora"}'), body);
  const bigBody = textOf(await call(hub, "network", { tabId, id: big }));
  check(`a large body of unknown length comes back bounded ${D}`, !!big && bigBody.length < 9000, `${big} ${bigBody.length} chars`);
  if (backend === "dom") {
    const stats = JSON.parse(await js("JSON.stringify(window[Symbol.for('remora.diag')].status())"));
    check(`the page keeps at most 20 kB of that body ${D}`, stats.bodyBytes <= 20_000 + 100 && /first 20 kB/.test(bigBody), JSON.stringify(stats));
  }
  const rt0 = Number(await js("String(performance.getEntriesByType('resource').length)"));
  await call(hub, "network", { tabId, clear: true });
  const rt1 = Number(await js("String(performance.getEntriesByType('resource').length)"));
  check(`clearing keeps the site's own Resource Timing ${D}`, rt0 > 0 && rt1 === rt0, `${rt0} -> ${rt1}`);
  check(`after clear: nothing listed ${D}`, /No requests since recording began/.test(textOf(await call(hub, "network", { tabId, filter: "/api/" }))));

  // A new page in the recorded tab is recorded too.
  await call(hub, "navigate", { tabId, url: `http://127.0.0.1:${webPort}/net?again` });
  await js("console.log('after-navigation'); 1");
  await sleep(300);
  const nav = textOf(await call(hub, "console_messages", { tabId }));
  check(`recording follows the tab to its next page ${D}`, nav.includes("after-navigation"), nav);
  console.log(`note  load-time console line ${nav.includes("net-page-loaded") ? "was" : "wasn't"} caught after navigating ${D}`);

  await harness.stop(tabId);
  const stopped = textOf(await call(hub, "network", { tabId }));
  check(`Stop ends it, and the tool says when and why ${D}`, /isn't recorded/.test(stopped) && /the user stopped it/.test(stopped), stopped);
  if (backend === "dom") check(`Stop takes the recorder out of the page ${D}`, (await recorder()) === "false", await recorder());

  await harness.grant(tabId, { minutes: 0.03 });
  await sleep(2600);
  const expired = textOf(await call(hub, "console_messages", { tabId }));
  check(`recording ends when its time is up ${D}`, /time ran out/.test(expired), expired);
  if (backend === "dom") check(`and the page stops recording by itself at that time ${D}`, (await recorder()) === "false", await recorder());

  await harness.grant(tabId, { minutes: 15 });
  await harness.user.disconnect();
  await harness.user.reconnect();
  const afterDisc = textOf(await call(hub, "network", { tabId }));
  check(`Disconnect ends recording in an open tab ${D}`, /isn't recorded/.test(afterDisc) && /Disconnect/.test(afterDisc), afterDisc);
  if (backend === "dom") check(`Disconnect takes the recorder out of the page ${D}`, (await recorder()) === "false", await recorder());
  if (harness.debug) {
    const d = await harness.debug();
    check(`nothing is kept in the background after Disconnect ${D}`, !Object.keys(d.grants).length && !d.net.length && !d.console.length, JSON.stringify(d));
  }
  await call(hub, "tabs", { action: "close", tabId });
}

// Real alert/confirm/prompt whenever no Remora action asked to answer them: before any action, while the
// agent does something else, after an action failed, after nested actions, when the page wraps the
// functions during an action, after a page-events action in an iframe, and after Disconnect mid-action.
export async function nativeDialogSuite(hub, webPort, label, { disconnect = true, oldHook = false } = {}) {
  const D = `[${label}]`;
  const user = harness.user;
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/dialogs?u=${encodeURIComponent(label)}` })).tabId;
  await sleep(500);
  const js = async (code) => textOf(await call(hub, "javascript", { tabId, code }));
  const page = textOf(await call(hub, "read_page", { tabId }));
  const ref = (re) => page.match(re)?.[1];
  const c = ref(/\[(\d+)\] button "Confirm"/), slow = ref(/\[(\d+)\] button "Slow"/), wrap = ref(/\[(\d+)\] button "Wrap"/), msg = ref(/\[(\d+)\] textbox "Message"/);
  const native = async (what, accept) => {
    const r = await user.answer(tabId, "#c", accept);
    check(`${what}: a real dialog opens and gets the user's answer ${D}`, r.native && r.ans === `answer:${accept}`, JSON.stringify(r));
  };
  await native("before any action", true);

  const acted = textOf(await call(hub, "click", { tabId, ref: c, dialog: "accept" }));
  check(`an action with dialog:"accept" still answers its own dialog ${D}`, (await js("document.getElementById('ans').textContent")) === "answer:true" && /answered OK/.test(acted), acted.split("\n").pop());
  await native("after that action", false);

  const bad = await hub.callTool({ name: "click", arguments: { tabId, ref: "99999", dialog: "accept" } });
  check(`a failing action with dialog:"accept" fails ${D}`, bad.isError, textOf(bad));
  await native("after the failed action", false);

  const other = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/two`, active: false })).tabId;
  const waiting = call(hub, "wait", { tabId: other, seconds: 3 });
  await call(hub, "read_page", { tabId });
  await native("while the agent works in another tab", true);
  await waiting;
  await call(hub, "tabs", { action: "close", tabId: other });

  const sent = textOf(await call(hub, "type", { tabId, ref: msg, text: "hi", submit: true, dialog: "accept" }));
  check(`type -> click -> key with dialog:"accept" answers the form's confirm ${D}`, (await js("document.getElementById('ans').textContent")) === "submit:true", sent.split("\n").slice(-2).join(" | "));
  await native("after the nested actions", false);

  await call(hub, "click", { tabId, ref: wrap, dialog: "accept" });
  const r = await user.answer(tabId, "#c", false);
  const wrapped = await js("String(window.__wrapped || 0)");
  check(`a wrapper the page added during an action keeps working, over the real dialog ${D}`, r.native && r.ans === "answer:false" && wrapped === "1", `${JSON.stringify(r)} wrapped=${wrapped}`);

  const inner = textOf(await call(hub, "find", { tabId, query: "Inner button" })).match(/\[(\d+\.\d+)\] button "Inner button"/)?.[1];
  if (inner) {
    await call(hub, "click", { tabId, ref: inner });
    await native("after a page-events action inside an iframe", true);
  } else check(`the iframe's button is found ${D}`, false);

  if (disconnect) {
    const slowClick = call(hub, "click", { tabId, ref: slow, dialog: "accept" }).catch((e) => e.message);
    await sleep(700);
    await user.disconnect();
    await slowClick;
    await user.reconnect();
    await native("after Disconnect in the middle of an action", false);
  }

  if (oldHook) {
    await user.plantOldHook(tabId);
    const before = await user.answer(tabId, "#c", true);
    check(`(precondition) a page running 0.3.0's hook answers confirm by itself ${D}`, !before.native && before.ans === "answer:false", JSON.stringify(before));
    const n = await user.retireOldHook();
    await native(`after the update repairs that page (${n} repaired)`, true);
  }
  await call(hub, "tabs", { action: "close", tabId });
}

// Screenshots keep the user's focus: a background tab isn't captured or switched to unless focus:true,
// bad arguments change nothing, and a tab switch by the user during the capture discards the image without
// touching the "unchanged" cache. Harness: user.activate(tabId) (the browser's own automation),
// setShotDelay(ms) (a pause right before the capture), shotCache() (tabs with a cache entry).
export async function screenshotFocusSuite(hub, webPort, label, { driver } = {}) {
  const D = `[${label}]`;
  const open = async (q) => tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/two?${q}` })).tabId;
  const front = async () => textOf(await call(hub, "tabs", { action: "list" })).match(/^\*(\d+) /m)?.[1];
  const shot = (args) => hub.callTool({ name: "screenshot", arguments: { driver, ...args } });
  const a = await open("a"), b = await open("b");
  check(`(setup) the second tab is in front ${D}`, (await front()) === String(b));

  const bg = await shot({ tabId: a });
  check(`a background tab isn't captured, and says how ${D}`, bg.isError && /isn't on screen/.test(textOf(bg)) && /focus:true/.test(textOf(bg)) && !bg.content.some((c) => c.type === "image"), textOf(bg));
  check(`...and the user's tab stays in front ${D}`, (await front()) === String(b));
  const badRef = await shot({ tabId: a, ref: "1.2", focus: true });
  check(`bad arguments fail before anything changes ${D}`, badRef.isError && (await front()) === String(b), textOf(badRef));
  const badQ = await shot({ tabId: a, quality: 0, focus: true });
  check(`an invalid quality fails before anything changes ${D}`, badQ.isError && (await front()) === String(b), textOf(badQ));
  const fo = await shot({ tabId: a, focus: true });
  check(`focus:true brings it to the front and captures it ${D}`, !fo.isError && fo.content.some((c) => c.type === "image") && new RegExp(`brought tab ${a} to the front`).test(textOf(fo)) && (await front()) === String(a), textOf(fo));

  // The user switches tabs during the capture.
  const c = await open("c");
  await harness.setShotDelay(1500);
  const racing = shot({ tabId: c });
  await sleep(500);
  await harness.user.activate(b);
  const raced = await racing;
  await harness.setShotDelay(0);
  check(`a tab switch during the capture discards the image ${D}`, raced.isError && /switched tabs/.test(textOf(raced)) && !raced.content.some((c) => c.type === "image"), textOf(raced));
  if (harness.shotCache) check(`...and leaves no cache entry for that tab ${D}`, !(await harness.shotCache()).includes(c), JSON.stringify(await harness.shotCache()));
  await harness.user.activate(c);
  await sleep(300);
  const again = await shot({ tabId: c });
  check(`back in front, it captures normally ${D}`, !again.isError && again.content.some((c) => c.type === "image"), textOf(again));
  for (const t of [a, b, c]) await call(hub, "tabs", { action: "close", tabId: t }).catch(() => {});
}

// Each AI session owns the tabs it opened: close_mine closes only those, never another session's, the user's,
// or ones whose owner is unknown (recorded by 0.3.0); tabs list tells them apart; a tab the user opens during
// an action isn't reported as that action's. Harness: user.openTab(url) -> tabId (the browser, not Remora),
// plantLegacyOwners(ids) (storage as 0.3.0 left it, then re-read). popup: the browser lets a click open one.
export async function ownershipSuite(hub, webPort, port, label, { popup = false } = {}) {
  const D = `[${label}]`;
  const other = await mcpClient(port);
  try {
    const url = (q) => `http://127.0.0.1:${webPort}/two?${q}`;
    // As an update from 0.3.0 leaves it: one tab recorded without an owner. Then the sessions open theirs.
    const legacy = await harness.user.openTab(url("legacy"));
    await harness.plantLegacyOwners([legacy]);
    const mine = tabOf(await call(hub, "tabs", { action: "create", url: url("mine") })).tabId;
    const theirs = tabOf(await call(other, "tabs", { action: "create", url: url("theirs") })).tabId;
    const users = await harness.user.openTab(url("users"));
    const list = textOf(await call(hub, "tabs", { action: "list" }));
    const line = (id) => list.match(new RegExp(`^[* ]${id} .*$`, "m"))?.[0] || "";
    check(`tabs list: mine marked yours, the other session's marked as such ${D}`, /\(yours\)$/.test(line(mine)) && /\(another AI session's\)$/.test(line(theirs)), `${line(mine)} | ${line(theirs)}`);
    check(`tabs list: the user's tab unmarked, a 0.3.0 tab "owner unknown" ${D}`, !/yours|AI session|owner unknown/.test(line(users)) && /owner unknown/.test(line(legacy)), `${line(users)} | ${line(legacy)}`);
    const theirClose = textOf(await call(other, "tabs", { action: "close_mine" }));
    let now = textOf(await call(hub, "tabs", { action: "list" }));
    const has = (id) => new RegExp(`^[* ]${id} `, "m").test(now);
    check(`the other session's close_mine closes only its tab ${D}`, /closed 1 tab/.test(theirClose) && !has(theirs) && has(mine) && has(users) && has(legacy), theirClose);
    const myClose = textOf(await call(hub, "tabs", { action: "close_mine" }));
    now = textOf(await call(hub, "tabs", { action: "list" }));
    check(`my close_mine closes only mine: the user's and the unknown-owner tab stay ${D}`, /closed 1 tab/.test(myClose) && !has(mine) && has(users) && has(legacy), myClose);
    for (const t of [users, legacy]) await call(hub, "tabs", { action: "close", tabId: t }).catch(() => {});

    // A tab the user opens while an action runs isn't reported as the action's.
    const page = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/opener` })).tabId;
    const refs = textOf(await call(hub, "read_page", { tabId: page }));
    const busy = refs.match(/\[(\d+)\] button "Busy"/)?.[1], opener = refs.match(/\[(\d+)\] button "Open popup"/)?.[1];
    const acting = call(hub, "click", { tabId: page, ref: busy });
    await sleep(400);
    const usersMid = await harness.user.openTab(url("during"));
    const report = textOf(await acting);
    check(`a tab the user opens during an action isn't in its report ${D}`, !/opened new tab/.test(report), report);
    await call(hub, "tabs", { action: "close", tabId: usersMid }).catch(() => {});
    if (popup) {
      await call(hub, "tabs", { action: "select", tabId: page });
      const opened = textOf(await call(hub, "click", { tabId: page, ref: opener }));
      check(`a tab the action's page opens is in its report (control) ${D}`, /opened new tab \d+/.test(opened), opened);
      const pop = opened.match(/opened new tab (\d+)/)?.[1];
      if (pop) await call(hub, "tabs", { action: "close", tabId: Number(pop) }).catch(() => {});
    }
    await call(hub, "tabs", { action: "close", tabId: page }).catch(() => {});
  } finally {
    await other.close().catch(() => {});
  }
}

// setup/check.mjs against the real browser: every step passes, and the demo opens the bridge's own page in a
// background tab, clicks it, reads the result and closes the tab again.
export async function setupCheckSuite(hub, port, label, { drivers }) {
  const { spawn } = await import("node:child_process");
  const before = textOf(await call(hub, "tabs", { action: "list" })).split("\n").length;
  const r = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, "setup", "check.mjs")], { env: { ...process.env, REMORA_PORT: String(port) } });
    let s = "";
    p.stdout.on("data", (d) => (s += d));
    p.on("exit", (code) => { let out = null; try { out = JSON.parse(s); } catch {} resolve({ code, out, raw: s }); });
  });
  const step = (n) => r.out?.checks?.find((c) => c.check === n) || {};
  check(`setup check: every step passes, exit 0 [${label}]`, r.code === 0 && r.out?.ok && r.out.checks.every((c) => c.ok), r.raw.slice(0, 600));
  check(`setup check: site access granted and input drivers reported [${label}]`,
    step("siteAccess").detail === "all sites" && (drivers.includes("cdp") ? /trusted input/ : /page events only/).test(step("capabilities").detail?.input || ""),
    JSON.stringify(step("capabilities").detail));
  check(`setup check: the demo clicked and read the bridge's local page [${label}]`, step("demo").ok === true, JSON.stringify(step("demo")));
  await sleep(300);
  const after = textOf(await call(hub, "tabs", { action: "list" }));
  check(`setup check: the demo tab is closed again [${label}]`, after.split("\n").length === before && !after.includes("/demo?n="), after);
}

// Pause (the popup's "Pause: I'll do this part"): stops a batch mid-way, refuses every call until Resume, can't be
// undone by the agent, and after Resume refuses refs, x/y and typing in a tab until that tab is read again.
// harness.pause(on) presses the popup's button; harness.badge() reads the toolbar badge; harness.popupUrl.
export async function pauseSuite(hub, webPort, label) {
  const D = `[${label}]`;
  const raw = async (name, args = {}) => { const r = await hub.callTool({ name, arguments: args }); return { text: textOf(r), isError: !!r.isError }; };
  const tab = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/counter` })).tabId;
  try {
    const refs = textOf(await call(hub, "read_page", { tabId: tab }));
    const count = refs.match(/\[(\d+)\] button "Count"/)?.[1];
    const count0 = () => call(hub, "find", { tabId: tab, query: "count" }).then(textOf);
    harness.grant && await harness.grant(tab, { minutes: 5 });

    // Pause mid-batch: step 1 (a wait) is running when the user presses Pause.
    const batch = raw("batch", { steps: [{ tool: "wait", args: { seconds: 8 } }, { tool: "click", args: { tabId: tab, ref: count } }, { tool: "click", args: { tabId: tab, ref: count } }] });
    await sleep(700);
    const note = await harness.pause(true);
    const t0 = Date.now();
    const b = await batch;
    check(`Pause mid-batch: the running step stops at once, the rest aren't run ${D}`,
      b.isError && /1\. wait failed: .*Paused by the user/.test(b.text) && /steps 2-3 not run/.test(b.text) && Date.now() - t0 < 1000, `${Date.now() - t0} ms after Pause: ${b.text}`);
    check(`the popup says it's paused until Resume ${D}`, /Paused.*until you press Resume/.test(note || ""), note);
    check(`the toolbar badge shows the pause ${D}`, (await harness.badge()) === "II");
    for (const [name, args] of [["read_page", { tabId: tab }], ["click", { tabId: tab, ref: count }], ["tabs", { action: "list" }], ["javascript", { tabId: tab, code: "1" }]]) {
      const r = await raw(name, args);
      check(`while paused, ${name} is refused and says to wait for Resume ${D}`, r.isError && /Paused by the user/.test(r.text) && /Resume/.test(r.text), r.text);
    }
    const st = JSON.parse(textOf(await call(hub, "status")));
    check(`status says paused, and what to do ${D}`, st.paused === true && /press Resume/.test(st.pausedHelp || ""), JSON.stringify({ paused: st.paused }));

    // A long wait running when the user pauses ends right away.
    await harness.pause(false);
    await call(hub, "read_page", { tabId: tab });
    const long = raw("wait", { tabId: tab, text: "never appears", timeout: 30 });
    await sleep(700);
    await harness.pause(true);
    const t1 = Date.now();
    const w = await long;
    check(`a 30 s wait running at Pause ends at once ${D}`, w.isError && /Paused by the user/.test(w.text) && Date.now() - t1 < 1000, `${Date.now() - t1} ms: ${w.text}`);

    const resumed = await harness.pause(false);
    check(`Resume: the popup is back to normal, the badge too ${D}`, /For a login/.test(resumed || "") && (await harness.badge()) !== "II", resumed);
    const st2 = JSON.parse(textOf(await call(hub, "status")));
    check(`status no longer says paused ${D}`, !st2.paused);

    // After Resume, nothing acts on what was seen before the pause until the tab is read again.
    for (const [name, args] of [["click", { tabId: tab, ref: count }], ["click", { tabId: tab, x: 10, y: 10 }], ["type", { tabId: tab, text: "hi" }], ["key", { tabId: tab, keys: "Enter" }]]) {
      const r = await raw(name, args);
      check(`after Resume, ${name} ${args.ref ? "with an old ref" : args.x != null ? "at x/y" : "into the focused field"} is refused until a fresh read ${D}`,
        r.isError && /Remora was paused/.test(r.text) && /Read it again first/.test(r.text), r.text);
    }
    const n = await count0();
    check(`nothing from the stopped batch ran: count is still 0 ${D}`, /count 0/.test(n), n);
    const fresh = textOf(await call(hub, "read_page", { tabId: tab }));
    const ref2 = fresh.match(/\[(\d+)\] button "Count"/)?.[1];
    const clicked = await raw("click", { tabId: tab, ref: ref2 });
    check(`after a fresh read, a click works again ${D}`, !clicked.isError && /count 1/.test(await count0()), clicked.text);

    // The pause ended the recording: the user starts it again if they want it.
    if (harness.grant) {
      const c = await raw("console_messages", { tabId: tab });
      check(`Pause ended the tab's recording ${D}`, /Record this tab|not recording|isn't recording|Off/i.test(c.text) && !/\(recording\)/.test(textOf(await call(hub, "tabs", { action: "list" }))), c.text);
    }

    // The agent can't press Resume: Remora's own pages are off limits to it.
    if (harness.popupUrl) {
      const r = await raw("tabs", { action: "create", url: harness.popupUrl });
      const pid = tabOf({ content: [{ type: "text", text: r.text }] })?.tabId;
      const j = pid != null ? await raw("javascript", { tabId: pid, code: "document.getElementById('pause').click()" }) : { isError: true, text: r.text };
      check(`the agent can't run code in Remora's popup to resume itself ${D}`, j.isError && /browser-internal|Cannot/.test(j.text), j.text);
      if (pid != null) await call(hub, "tabs", { action: "close", tabId: pid }).catch(() => {});
    }
  } finally {
    await harness.pause(false).catch(() => {});
    await call(hub, "tabs", { action: "close", tabId: tab }).catch(() => {});
  }
}

// A Slate/Lexical-style chat box (Discord): typed text must reach the editor's own model, or Enter sends nothing
// while the text still shows on screen.
export async function editorSuite(hub, webPort, label, { driver }) {
  const D = `[${label}]`;
  const tab = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/editor` })).tabId;
  try {
    const box = textOf(await call(hub, "find", { tabId: tab, query: "Message box" })).match(/\[(\d+)\] textbox/)?.[1];
    const state = async () => JSON.parse(textOf(await call(hub, "javascript", { tabId: tab,
      code: `JSON.stringify({ sent: [...document.querySelectorAll("#sent li")].map((l) => l.textContent), model: document.getElementById("model").textContent, shown: document.getElementById("ed").textContent.replace(/\uFEFF/g, "") })` })));
    const r1 = textOf(await call(hub, "type", { tabId: tab, ref: box, text: "hello there", submit: true, driver }));
    let s = await state();
    check(`type + submit into a Slate-style editor sends the message ${D}`, s.sent[0] === "hello there" && s.model === "model:" && s.shown === "", `${r1} | ${JSON.stringify(s)}`);
    await call(hub, "type", { tabId: tab, ref: box, text: "second one", driver });
    s = await state();
    check(`typed text reaches the editor's own model, not just the screen ${D}`, s.model === "model:second one" && s.shown === "second one", JSON.stringify(s));
    await call(hub, "key", { tabId: tab, keys: "Enter", driver });
    s = await state();
    check(`Enter then sends it ${D}`, s.sent.join("|") === "hello there|second one" && s.shown === "", JSON.stringify(s));
  } finally {
    await call(hub, "tabs", { action: "close", tabId: tab }).catch(() => {});
  }
}

// Wave 1 browser checks: WeakMap zero-DOM-mutation refs, open Shadow DOM traversal/interaction, semantic ARIA states.
export async function wave1Suite(hub, webPort, label, { driver } = {}) {
  const D = `[${label}]`;
  const tab = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/wave1` })).tabId;
  try {
    const snap = textOf(await call(hub, "read_page", { tabId: tab }));
    check(`ARIA state flags surface collapsed, selected, pressed, mixed, required, busy and invalid error ${D}`,
      /\(collapsed\)/.test(snap) && /\(selected\)/.test(snap) && /\(pressed\)/.test(snap) && /\[-\]/.test(snap) &&
      /\(required\)/.test(snap) && /\(busy\)/.test(snap) && /\(invalid: "Email is required"\)/.test(snap), snap);

    const accRef = snap.match(/\[(\d+)\] button "Details"/)?.[1];
    const clickAcc = textOf(await call(hub, "click", { tabId: tab, ref: accRef, ...(driver ? { driver } : {}) }));
    check(`clicking aria-expanded button updates state to (expanded) ${D}`, /\(expanded\)/.test(clickAcc), clickAcc);

    const sBtn = snap.match(/\[(\d+)\] button "Shadow Ping"/)?.[1];
    const sInp = snap.match(/\[(\d+)\] textbox "Shadow Note"/)?.[1];
    check(`read_page pierces open Shadow DOM and lists its controls ${D}`, !!(sBtn && sInp), snap);

    const found = textOf(await call(hub, "find", { tabId: tab, query: "Shadow Ping" }));
    check(`find locates elements inside open Shadow DOM ${D}`, /button "Shadow Ping"/.test(found), found);

    const clickedShadow = textOf(await call(hub, "click", { tabId: tab, ref: sBtn, ...(driver ? { driver } : {}) }));
    const txt = textOf(await call(hub, "get_page_text", { tabId: tab }));
    check(`clicking open Shadow DOM button runs its handler and get_page_text reads shadow text ${D}`,
      /shadow-pong/.test(txt), `${clickedShadow} | ${txt}`);

    const waitShadow = textOf(await call(hub, "wait", { tabId: tab, text: "shadow-pong", timeout: 2 }));
    check(`wait detects text inside open Shadow DOM ${D}`, /ok: found/.test(waitShadow), waitShadow);

    await call(hub, "type", { tabId: tab, ref: sInp, text: "inside shadow", ...(driver ? { driver } : {}) });
    const shadowVal = textOf(await call(hub, "javascript", { tabId: tab, code: `document.getElementById("host").shadowRoot.getElementById("si").value` }));
    check(`type enters text into open Shadow DOM input ${D}`, shadowVal === "inside shadow", shadowVal);

    const leaked = textOf(await call(hub, "javascript", { tabId: tab, code: `
      (() => {
        let n = 0;
        const v = (r) => {
          if (r.nodeType === 1) { if (r.hasAttribute("data-remora-ref") || r.hasAttribute("data-remora-tmp")) n++; if (r.shadowRoot) v(r.shadowRoot); }
          for (let c = r.firstElementChild; c; c = c.nextElementSibling) v(c);
        };
        v(document.documentElement);
        return n;
      })()
    ` }));
    check(`WeakMap refs leave zero data-remora-* attributes on host or shadow DOM ${D}`, leaked === "0", `leaked=${leaked}`);
  } finally {
    await call(hub, "tabs", { action: "close", tabId: tab }).catch(() => {});
  }
}

// Speed Pack checks: 1-call target+waitMs batch with sticky tab query, icon-button SVG/testid naming, SPA scroll bottom/top.
export async function speedSuite(hub, webPort, label, { driver } = {}) {
  const D = `[${label}]`;
  const tab = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/speed` })).tabId;
  try {
    const snap = textOf(await call(hub, "read_page", { tab: "SpeedChat" }));
    check(`tab query resolves tab by title and icon-only SVG button gets named "Reply" ${D}`,
      /button "Reply"/.test(snap), snap);

    const t0 = Date.now();
    const b = textOf(await call(hub, "batch", {
      steps: [
        { tool: "type", args: { tab: "SpeedChat", target: "Search", text: "Mayusi", clear: true, ...(driver ? { driver } : {}) } },
        { tool: "click", args: { target: "Mayusi", waitMs: 3000, ...(driver ? { driver } : {}) } },
        { tool: "type", args: { target: "Send a chat", text: "fast 1-call hello", submit: true, waitMs: 3000, ...(driver ? { driver } : {}) } },
      ],
    }));
    const ms = Date.now() - t0;
    const sent = textOf(await call(hub, "javascript", { tabId: tab, code: "document.querySelector('#sent li')?.textContent || ''" }));
    check(`1-call target+waitMs batch searches, opens delayed contact, and sends message cleanly ${D}`,
      sent === "fast 1-call hello" && ms < 8000, `${ms}ms | sent="${sent}" | ${b.slice(0, 140)}`);

    const sb = textOf(await call(hub, "scroll", { tabId: tab, direction: "bottom" }));
    const st = textOf(await call(hub, "scroll", { tabId: tab, direction: "top" }));
    check(`scroll bottom/top jumps inner SPA scrollable container and reports real scrollTop ${D}`,
      /scrolled to bottom → [1-9]\d*\/\d+/.test(sb) && /scrolled to top → 0\/\d+/.test(st), `${sb} | ${st}`);
  } finally {
    await call(hub, "tabs", { action: "close", tabId: tab }).catch(() => {});
  }
}

// Site Memory checks: learns structural selectors + SPA scroll container, gets fast cache hits after reload,
// auto-heals when the site changes attributes, never caches passwords or dynamic contact rows, and clears cleanly.
export async function siteMemorySuite(hub, webPort, label) {
  const D = `[${label}]`;
  if (!harness.siteMemory || !harness.clearSiteMemory) return;
  await harness.clearSiteMemory();
  const host = `127.0.0.1:${webPort}`;
  const tab = tabOf(await call(hub, "tabs", { action: "create", url: `http://${host}/speed` })).tabId;
  try {
    // Fresh read so running right after pauseSuite satisfies post-Pause safety checks.
    await call(hub, "read_page", { tabId: tab });
    // 1. First visit learns Search + Reply + SPA scroll pane (#pane), but NEVER caches dynamic "Mayusi" or password field.
    await call(hub, "batch", {
      steps: [
        { tool: "type", args: { tabId: tab, target: "Search", text: "Mayusi", clear: true, driver: "dom" } },
        { tool: "click", args: { tabId: tab, target: "Mayusi", waitMs: 3000, driver: "dom" } },
        { tool: "click", args: { tabId: tab, target: "Reply", driver: "dom" } },
        { tool: "type", args: { tabId: tab, target: "Secret Pass", text: "topsecret", driver: "dom" } },
        { tool: "scroll", args: { tabId: tab, direction: "bottom", driver: "dom" } },
      ],
    });
    const m1 = await harness.siteMemory();
    const s1 = m1.data?.[host];
    check(`Site Memory learns structural controls (Search, Reply) and SPA scroll pane (#pane) ${D}`,
      !!(s1?.targets?.search?.sel && s1?.targets?.reply?.sel === '[data-testid="reply-button"]' && s1?.scrollSel === "#pane"),
      JSON.stringify(s1));
    check(`Site Memory never caches password inputs or dynamic contact rows ${D}`,
      !s1?.targets?.["secret pass"] && !s1?.targets?.mayusi && !JSON.stringify(m1.data || {}).includes("topsecret"),
      JSON.stringify(Object.keys(s1?.targets || {})));

    // 2. Reload page (wipes WeakMap) -> repeat target calls hit Site Memory cache immediately.
    await call(hub, "navigate", { tabId: tab, url: `http://${host}/speed` });
    await call(hub, "click", { tabId: tab, target: "Reply", driver: "dom", changes: false });
    await call(hub, "type", { tabId: tab, target: "Search", text: "ok", driver: "dom", changes: false });
    const m2 = await harness.siteMemory();
    check(`after reload, repeat targets score fast Site Memory cache hits ${D}`,
      (m2.data?.[host]?.hits || 0) >= 2 && (m2.data?.[host]?.targets?.reply?.hits || 0) >= 1,
      JSON.stringify(m2.stats));

    // 3. Auto-heal: mutate Reply button's data-testid so cached selector breaks -> still finds it and updates cache.
    await call(hub, "javascript", { tabId: tab, code: `document.getElementById("iconReply").setAttribute("data-testid", "reply-v2")` });
    await call(hub, "click", { tabId: tab, target: "Reply", driver: "dom", changes: false });
    const m3 = await harness.siteMemory();
    check(`auto-heal recovers when site redesigns a control and updates cached selector ${D}`,
      m3.data?.[host]?.targets?.reply?.sel === '[data-testid="reply-v2"]' && (m3.data?.[host]?.misses || 0) >= 1,
      JSON.stringify({ sel: m3.data?.[host]?.targets?.reply?.sel, misses: m3.data?.[host]?.misses }));

    // 4. Clear wipes everything cleanly.
    const cleared = await harness.clearSiteMemory();
    const m4 = await harness.siteMemory();
    check(`Clear learned sites empties Site Memory completely ${D}`,
      cleared.sites === 0 && m4.stats.sites === 0 && Object.keys(m4.data || {}).length === 0,
      JSON.stringify(m4.stats));
  } finally {
    await harness.clearSiteMemory().catch(() => {});
    await call(hub, "tabs", { action: "close", tabId: tab }).catch(() => {});
  }
}
