// Speed scenario: "go to Mayusi and reply to him" in a messenger that behaves like Snapchat's web app:
// its chat list reuses the same elements for different people every 1.5 s (so a ref can point at the
// wrong person by click time), relative times tick every second, and the other side shows "typing…"
// before answering. Runs the agent's fast path through the real MCP server + extension (throwaway
// Opera GX) and reports calls, seconds and tokens per step, for both input drivers.
// Usage (from opera-bridge/server):  node test/scenario.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, SERVER, TOKEN, sleep, results, check, cleanupKeys } from "./shared.mjs";

const EXT = path.join(ROOT, "extension");
const PORT = 17389, CDP_PORT = 9337, WEB_PORT = 17388;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA, "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "gx-bridge-scenario-"));

const NAMES = ["Ibrahim", "M", "Emir Ali", "Haitham", "Mayusi", "perla", "omar", "Obai Haji", "Lyam", "vickyy", "Abood", "Rastin",
  "Yousef Fahmy", "Asim", "Tage", "hyunji", "Saeed", "MUSA", "edoalae", "Adam", "aser", "jad", "Maazin", "olivia", "Muhammed Thaha"];
const MESSENGER = `<!doctype html><title>Messenger</title><meta charset="utf-8">
<style>body{margin:0;font:14px system-ui;display:flex;height:100vh}#list{width:320px;overflow:auto;border-right:1px solid #ccc}
.contact{display:block;width:100%;text-align:left;padding:10px;border:0;border-bottom:1px solid #eee;background:#fff}
#chat{flex:1;display:flex;flex-direction:column}#head{padding:10px;font-weight:600;border-bottom:1px solid #ccc}
#msgs{flex:1;overflow:auto;padding:10px}#msgs li{list-style:none;margin:4px 0}#typing{color:#888;height:20px;padding:0 10px}
input{margin:10px;padding:8px}</style>
<div id="list">${NAMES.map(() => '<button class="contact"></button>').join("")}</div>
<div id="chat"><div id="head">Select a chat</div><ul id="msgs"></ul><div id="typing"></div>
<input id="box" placeholder="Send a chat" disabled></div>
<script>
const names = ${JSON.stringify(NAMES)};
const since = Object.fromEntries(names.map((n, i) => [n, 5 + i * 7]));
let offset = 0, open = null, sentCount = 0;
// Called from outside, like a server push.
window.botTyping = (on) => (document.getElementById("typing").textContent = on ? open + " is typing..." : "");
window.botSay = (t) => { const r = document.createElement("li"); r.textContent = open + ": " + t; document.getElementById("msgs").append(r); };
// Like a virtualized list: rows show different people as the list moves, and every reshuffle
// rebuilds the list from clones of the old rows (attributes included).
function render(rebuild) {
  const list = document.getElementById("list");
  if (rebuild) list.replaceChildren(...[...list.children].map((b) => b.cloneNode(true)));
  const buttons = document.querySelectorAll(".contact");
  buttons.forEach((b, i) => {
    const n = names[(i + offset) % names.length];
    b.dataset.name = n;
    b.textContent = n + " · New Chat · " + since[n] + "s";
  });
}
setInterval(() => { for (const n of names) since[n]++; render(); }, 1000);      // ticking clocks
setInterval(() => { offset = (offset + 1) % names.length; render(true); }, 3000); // list reshuffles
render();
document.getElementById("list").onclick = (e) => {
  const b = e.target.closest(".contact"); if (!b) return;
  open = b.dataset.name;
  document.getElementById("head").textContent = open;
  document.getElementById("msgs").innerHTML = "<li>" + open + ": Hi</li>";
  const box = document.getElementById("box"); box.disabled = false; box.focus();
};
document.getElementById("box").onkeydown = (e) => {
  if (e.key !== "Enter" || !e.target.value) return;
  const li = document.createElement("li"); li.textContent = "Me: " + e.target.value;
  const st = document.createElement("li"); st.textContent = "Sending...";
  document.getElementById("msgs").append(li, st); e.target.value = "";
  setTimeout(() => (st.textContent = "Delivered"), 400);
  ++sentCount;
};
</script>`;
const web = http.createServer((_, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(MESSENGER); }).listen(WEB_PORT, "127.0.0.1");

const textOf = (r) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const tokensOf = (r) => Math.round(r.content.reduce((n, c) => n + (c.type === "text" ? c.text.length : 0), 0) / 4);

let opera, daemon, client;
async function seedAndConnect(sw, driver) {
  for (let i = 0; ; i++) {
    const ok = await new Promise((resolve) => {
      const s = new WebSocket(sw.webSocketDebuggerUrl);
      s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
        expression: `chrome.storage.local.set(${JSON.stringify({ token: TOKEN, port: PORT, driver })}).then(() => 1)`, awaitPromise: true } })));
      s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(!m.result?.exceptionDetails); } });
      s.on("error", () => resolve(false));
    });
    if (ok) break;
    if (i > 20) throw new Error("could not seed the extension");
    await sleep(250);
  }
}

try {
  daemon = spawn(process.execPath, [SERVER, "--daemon"], { env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) }, stdio: "ignore" });
  await sleep(1200);
  client = new Client({ name: "scenario", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) } }));
  opera = spawn(OPERA, [`--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await sleep(500);
    try { sw = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.endsWith("/background.js")); } catch {}
  }
  if (!sw) throw new Error("extension did not load");

  for (const driver of ["cdp", "dom"]) {
    await seedAndConnect(sw, driver);
    for (let i = 0; i < 40; i++) {
      const st = JSON.parse(textOf(await client.callTool({ name: "status", arguments: {} })));
      if (st.extensionConnected) break;
      await sleep(250);
    }
    // The messenger is already open somewhere among other tabs, as in real use.
    await client.callTool({ name: "tabs", arguments: { action: "create", url: "https://example.com/?other" } }).catch(() => {});
    await client.callTool({ name: "tabs", arguments: { action: "create", url: `http://127.0.0.1:${WEB_PORT}/` } });
    await client.callTool({ name: "tabs", arguments: { action: "create", url: "about:blank" } });

    const pageWs = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json())
      .filter((t) => t.type === "page" && t.url.startsWith(`http://127.0.0.1:${WEB_PORT}`)).pop()?.webSocketDebuggerUrl;
    const evalPage = (expression) => new Promise((resolve) => {
      const s = new WebSocket(pageWs);
      s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } })));
      s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(m.result?.result?.value); } });
      s.on("error", () => resolve(null));
    });
    let answered = 0, botOn = true;
    const bot = (async () => {
      while (botOn) {
        const n = await evalPage("sentCount");
        if (n > answered && answered < 2) {
          const k = ++answered;
          await sleep(700); await evalPage("botTyping(true)");
          await sleep(1300); await evalPage(`botSay(${JSON.stringify(k === 1 ? "nice, the bridge works" : "ok now be quiet")})`);
          if (k === 1) { await sleep(600); await evalPage(`botSay("how fast was that?")`); }
          await evalPage("botTyping(false)");
        } else if (n > answered) answered = n; // goes quiet after two answers
        await sleep(200);
      }
    })();
    const steps = [];
    const LONG = { timeout: 120_000 }; // waits can outlast the client's default 60 s
    const run = async (label, name, args) => {
      const t0 = Date.now();
      const r = await client.callTool({ name, arguments: args }, undefined, LONG);
      steps.push({ step: label, ms: Date.now() - t0, tokens: tokensOf(r), ok: !r.isError });
      if (r.isError) throw new Error(`${label}: ${textOf(r)}`);
      return textOf(r);
    };
    const list = await run("find the messenger tab", "tabs", { action: "list", query: "Messenger" });
    const tabId = Number(list.match(/^[* ](\d+) Messenger/m)?.[1]);
    // Like a real agent: search, and if he isn't in the visible part of the list, search again.
    let ref, clicked;
    for (let attempt = 1; attempt <= 6 && !clicked; attempt++) {
      const found = await run(`find Mayusi${attempt > 1 ? ` (try ${attempt})` : ""}`, "find", { tabId, query: "Mayusi" });
      ref = found.match(/\[(\d+)\] button "Mayusi/)?.[1];
      if (!ref) { await sleep(700); continue; }
      await sleep(1600); // the agent thinking: the list is rebuilt from clones at least once before the click
      const t0 = Date.now();
      const r = await client.callTool({ name: "click", arguments: { tabId, ref } }, undefined, LONG);
      steps.push({ step: "click Mayusi", ms: Date.now() - t0, tokens: tokensOf(r), ok: !r.isError });
      if (r.isError) { check(`[${driver}] a click on a ref that moved away is refused, not misdirected`, /changed|keeps moving|didn't finish/.test(textOf(r)), textOf(r).split("\n")[0]); continue; }
      clicked = textOf(r);
    }
    if (!clicked) throw new Error("never managed to click Mayusi");
    const js = async (code) => (await client.callTool({ name: "javascript", arguments: { tabId, code } })).content[0].text;
    const head = await js("document.getElementById('head').textContent");
    check(`[${driver}] the click opens Mayusi even though the list was rebuilt from clones`, head === "Mayusi", `opened "${head}"; ${clicked.split("\n")[0]}`);
    const box = (await run("find the message box", "find", { tabId, query: "Send a chat" })).match(/\[(\d+)\] textbox/)?.[1];

    // The user switches to another tab: from here on the chat is a background tab.
    // Activate another page in the same window through the browser's own debugger.
    const targets = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).filter((t) => t.type === "page");
    const chatTarget = targets.find((t) => t.webSocketDebuggerUrl === pageWs);
    void chatTarget;
    // A new tab opens on top in the window the user is in (the chat's window, after the clicks above).
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/activate/${chatTarget?.id}`);
    const otherTarget = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" })).json();
    await sleep(500);
    // Hiding a tab from outside isn't reliable in every window setup, so this is reported, not required.
    console.log(`note  [${driver}] chat tab visibility for the rest of the run: ${await js("document.visibilityState")} (${otherTarget?.url})`);

    const r1 = await run("send + get his reply (1 call)", "type", { tabId, ref: box, text: "hey, testing the bridge", submit: true, waitReply: 15 });
    check(`[${driver}] one call sends and returns his whole reply burst`, r1.includes("nice, the bridge works") && r1.includes("how fast was that?"), r1);
    check(`[${driver}] the reply leaves out typing, delivery status and my own message`,
      !/typing|Delivered|Sending/.test(r1.slice(r1.indexOf("reply after"))) && !/\+ "Me: hey/.test(r1.slice(r1.indexOf("reply after"))), r1);
    const r2 = await run("answer + get his reply (1 call)", "type", { tabId, ref: box, text: "about half a second", submit: true, waitReply: 15 });
    check(`[${driver}] second exchange in one call`, r2.includes("ok now be quiet"), r2);
    const r3 = await run("last message, he stays quiet (1 call)", "type", { tabId, ref: box, text: "fair enough", submit: true, waitReply: 4 });
    check(`[${driver}] silence is reported in one call, ready to stop`, /no reply in 4s/.test(r3), r3);

    botOn = false;
    await bot;
    const turns = steps.length;
    const toolMs = steps.reduce((n, s) => n + s.ms, 0);
    const tokens = steps.reduce((n, s) => n + s.tokens, 0);
    console.table(steps);
    console.log(`[${driver}] ${turns} agent turns for: find tab, find person, open chat, 3 messages with replies; ` +
      `${(toolMs / 1000).toFixed(1)}s in tools (incl. waiting for replies), ${tokens} tokens of results`);
    check(`[${driver}] at most 7 agent turns for the whole conversation`, turns <= 7, `${turns}`);
    check(`[${driver}] results stay under 600 tokens`, tokens < 600, `${tokens}`);
    if (process.env.SCENARIO_DEBUG) {
      const vis = await js("document.visibilityState + ' focus=' + document.hasFocus()");
      console.log(`[${driver}] chat tab now: ${vis}`);
    }
    // Each driver gets a fresh messenger: close this run's tabs.
    const mine = textOf(await client.callTool({ name: "tabs", arguments: { action: "list" } }));
    for (const m of mine.matchAll(/^[* ](\d+) (Messenger|Example Domain|\(untitled\)|about:blank)/gm)) {
      await client.callTool({ name: "tabs", arguments: { action: "close", tabId: Number(m[1]) } }).catch(() => {});
    }
  }
  if (process.env.SCENARIO_DEBUG) {
    const diag = await new Promise((resolve) => {
      const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
      s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
      s.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "welcome") s.send(JSON.stringify({ id: 1, method: "__diag" })); else if (m.id === 1) { s.close(); resolve(m.result || m.error); } });
      s.on("error", (e) => resolve(e.message));
    });
    console.log("slow debugger commands:", JSON.stringify(diag, null, 1));
  }
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  web.close();
  await client?.close().catch(() => {});
  daemon?.kill();
  try {
    execSync(`powershell -NoProfile -Command "for ($i = 0; $i -lt 20; $i++) { $p = Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' }; if (-not $p) { break }; $p | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 }"`, { stdio: "ignore" });
  } catch {}
  try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch {}
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
