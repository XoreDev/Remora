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
// Tests use their own key folder, so they never touch (or pair against) the real ~/.opera-bridge.
// Servers spawned by the tests inherit OPERA_BRIDGE_DIR through process.env.
export const BRIDGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-keys-"));
process.env.OPERA_BRIDGE_DIR = BRIDGE_DIR;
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
<div style="height:3000px">tall spacer</div>
<script>console.warn('page-loaded'); setTimeout(() => { throw new Error('boom-test') }, 50);</script>`;

export function startWeb(port) {
  return http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/two" ? "<title>Two</title><p>second page</p>" : PAGE);
  }).listen(port, "127.0.0.1");
}

export async function mcpClient(port) {
  const c = new Client({ name: "e2e", version: "0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER],
    env: { ...process.env, OPERA_BRIDGE_PORT: String(port) }, stderr: "inherit",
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

// Drives the test page through every tool. `d` is the driver expected to be in use; `label` tags the output.
export async function driveSuite(hub, d, webPort, label = d) {
  const D = `[${label}]`;
  const created = JSON.parse(textOf(await call(hub, "tabs_create", { url: `http://127.0.0.1:${webPort}/` })));
  const tabId = created.tabId;
  check(`tabs_create + wait for load ${D}`, created.title === "GX bridge test", created.title);
  const js = async (code) => textOf(await call(hub, "javascript", { tabId, code }));

  const tabs = JSON.parse(textOf(await call(hub, "tabs_list")));
  check(`tabs_list includes new tab ${D}`, tabs.some((t) => t.tabId === tabId));

  const snap = textOf(await call(hub, "read_page", { tabId }));
  const btnRef = snap.match(/\[(ref_\d+)\] button "Press me"/)?.[1];
  const inRef = snap.match(/\[(ref_\d+)\] textbox "Your name"/)?.[1];
  const selRef = snap.match(/\[(ref_\d+)\] combobox/)?.[1];
  const qRef = snap.match(/\[(ref_\d+)\] textbox "Search box"/)?.[1];
  const cbRef = snap.match(/\[(ref_\d+)\] checkbox "Agree"/)?.[1];
  check(`read_page lists refs ${D}`, btnRef && inRef && selRef && qRef && cbRef, `${btnRef} ${inRef} ${selRef} ${qRef} ${cbRef}`);

  const found = textOf(await call(hub, "find", { tabId, query: "page two" }));
  check(`find ${D}`, /link "Go to page two"/.test(found));

  const clickMsg = textOf(await call(hub, "click", { tabId, ref: btnRef }));
  check(`click reports driver ${D}`, clickMsg.includes(`via ${d}`), clickMsg);
  check(`click by ref ${D}`, (await js("document.getElementById('b').textContent")).includes("clicked!"));

  await call(hub, "click", { tabId, ref: inRef });
  await call(hub, "type", { tabId, text: "Xore" });
  await call(hub, "key", { tabId, keys: "End shift+Home" });
  await call(hub, "type", { tabId, text: "GX" });
  const val = await js("document.getElementById('name').value");
  check(`type + key combos (shift+Home selection replaced by typing) ${D}`, val.includes("GX") && !val.includes("Xore"), val);

  await call(hub, "form_input", { tabId, ref: selRef, value: "beta" });
  check(`form_input select ${D}`, (await js("document.getElementById('pick').value")).includes("beta"));

  const shot = await call(hub, "screenshot", { tabId });
  const jpg = Buffer.from(shot.content.find((c) => c.type === "image").data, "base64");
  check(`screenshot returns JPEG ${D}`, jpg.subarray(0, 2).toString("hex") === "ffd8", textOf(shot));
  const dims = jpegSize(jpg);
  // The image must match the CSS size the tool reports (what click coordinates rely on). The window can
  // change a little afterwards as browser bars appear, so the live viewport only has to be close.
  const reported = textOf(shot).match(/(\d+)x(\d+) CSS px/);
  const vp = JSON.parse(await js("JSON.stringify({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})"));
  check(`screenshot pixels == reported CSS px ${D}`,
    dims && reported && Math.abs(dims.w - +reported[1]) <= 10 && Math.abs(dims.h - +reported[2]) <= 10 &&
    Math.abs(dims.w - vp.w) <= 80 && Math.abs(dims.h - vp.h) <= 80,
    `image ${dims?.w}x${dims?.h}, reported ${reported?.[1]}x${reported?.[2]}, viewport now ${vp.w}x${vp.h} @dpr ${vp.dpr}`);

  // Coordinate click: locate the button via JS, click at its CSS center (same frame as the screenshot).
  await js("document.getElementById('b').textContent='Press me'");
  const rect = JSON.parse(await js("(() => { const r = document.getElementById('b').getBoundingClientRect(); return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()"));
  await call(hub, "click", { tabId, x: rect.x, y: rect.y });
  check(`click by coordinates ${D}`, (await js("document.getElementById('b').textContent")).includes("clicked!"));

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
  check(`console_messages captures uncaught errors with message ${D}`, logs.includes("boom-test"));

  check(`get_page_text ${D}`, textOf(await call(hub, "get_page_text", { tabId })).includes("Bridge test page"));

  await js("scrollTo(0, 0)");
  await call(hub, "scroll", { tabId, direction: "down" });
  const y = Number(await js("String(Math.round(scrollY))"));
  check(`scroll moves the page ${D}`, y > 0, `scrollY ${y}`);

  await call(hub, "navigate", { tabId, url: `http://127.0.0.1:${webPort}/two` });
  const back = JSON.parse(textOf(await call(hub, "navigate", { tabId, url: "back" })));
  check(`navigate + back ${D}`, back.title === "GX bridge test", back.title);
  return tabId;
}
