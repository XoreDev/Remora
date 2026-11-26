// Shared pieces of the browser e2e tests: test page, MCP client, checks, and the page-driving suite
// that every browser and driver must pass.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import http from "node:http";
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

export function startWeb(port) {
  return http.createServer((req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/api/data") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"hello":"remora"}'); }
    if (path === "/api/broken") { res.writeHead(500, { "content-type": "text/plain" }); return res.end("server fell over"); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(path === "/two" ? "<title>Two</title><p>second page</p>" : path === "/edge" ? EDGE.replace("PORT", port)
      : path === "/frame" ? FRAME : path === "/secret" ? SECRET : path === "/secretframe" ? SECRET_FRAME : PAGE);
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

  const logs = textOf(await call(hub, "console_messages", { tabId }));
  check(`console_messages captures console.log ${D}`, logs.includes("button-clicked"), logs.includes("button-clicked") ? "" : logs.slice(0, 200));
  check(`console_messages captures uncaught errors with message ${D}`, logs.includes("boom-test"));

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
  check(`close_mine closes them ${D}`, !new RegExp(`^[* ](${a}|${b}) `, "m").test(after) && /closed \d+ tab/.test(closed), closed);
}

// network: requests the page made, errors, a response body.
export async function networkSuite(hub, webPort, label) {
  const D = `[${label}]`;
  const tabId = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${webPort}/edge` })).tabId;
  await call(hub, "network", { tabId, clear: true }); // starts capture where it starts on first use
  await call(hub, "javascript", { tabId, code: "Promise.all([fetch('/api/data?x=1').then((r) => r.text()), fetch('/api/broken').then((r) => r.status)]).then(() => 'done')" });
  await sleep(700);
  const all = textOf(await call(hub, "network", { tabId, filter: "/api/" }));
  check(`network lists the page's requests with status ${D}`, /GET 200 fetch .*\/api\/data/.test(all) && /GET 500 fetch .*\/api\/broken/.test(all), all);
  const errs = textOf(await call(hub, "network", { tabId, onlyErrors: true, filter: "/api/" }));
  check(`network onlyErrors keeps the failures ${D}`, /api\/broken/.test(errs) && !/api\/data/.test(errs), errs);
  const id = all.match(/^\[([^\]]+)\] GET 200 fetch .*\/api\/data/m)?.[1];
  const body = textOf(await call(hub, "network", { tabId, id }));
  check(`network id returns the response body ${D}`, body.includes('{"hello":"remora"}'), body);
  await call(hub, "tabs", { action: "close", tabId });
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
