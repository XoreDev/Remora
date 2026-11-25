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
<div id="list">${Array.from({ length: 12 }, () => '<button class="contact"></button>').join("")}</div>
<div id="chat"><div id="head">Select a chat</div><ul id="msgs"></ul><div id="typing"></div>
<input id="box" placeholder="Send a chat" disabled></div>
<script>
const names = ${JSON.stringify(NAMES)};
const since = Object.fromEntries(names.map((n, i) => [n, 5 + i * 7]));
let offset = 0, open = null;
// Like a virtualized list: the same 12 buttons show different people as the list moves.
function render() {
  const buttons = document.querySelectorAll(".contact");
  buttons.forEach((b, i) => {
    const n = names[(i + offset) % names.length];
    b.dataset.name = n;
    b.textContent = n + " · New Chat · " + since[n] + "s";
  });
}
setInterval(() => { for (const n of names) since[n]++; render(); }, 1000);      // ticking clocks
setInterval(() => { offset = (offset + 3) % names.length; render(); }, 1500);   // list reshuffles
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
  document.getElementById("msgs").append(li); e.target.value = "";
  const who = open;
  setTimeout(() => (document.getElementById("typing").textContent = who + " is typing..."), 700);
  setTimeout(() => {
    document.getElementById("typing").textContent = "";
    const r = document.createElement("li"); r.textContent = who + ": nice, the bridge works";
    document.getElementById("msgs").append(r);
  }, 2000);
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

    const steps = [];
    const run = async (label, name, args) => {
      const t0 = Date.now();
      const r = await client.callTool({ name, arguments: args });
      steps.push({ step: label, ms: Date.now() - t0, tokens: tokensOf(r), ok: !r.isError });
      if (r.isError) throw new Error(`${label}: ${textOf(r)}`);
      return textOf(r);
    };
    const t0 = Date.now();
    const list = await run("find the messenger tab", "tabs", { action: "list", query: "Messenger" });
    const tabId = Number(list.match(/^[* ](\d+) Messenger/m)?.[1]);
    await run("bring it to front", "tabs", { action: "select", tabId });
    // Like a real agent: search, and if he isn't in the visible part of the list, search again.
    let ref, clicked;
    for (let attempt = 1; attempt <= 6 && !clicked; attempt++) {
      const found = await run(`find Mayusi${attempt > 1 ? ` (try ${attempt})` : ""}`, "find", { tabId, query: "Mayusi" });
      ref = found.match(/\[(\d+)\] button "Mayusi/)?.[1];
      if (!ref) { if (process.env.SCENARIO_DEBUG) console.log("find returned:", found); await sleep(700); continue; }
      await sleep(1600); // the agent thinking: the list reshuffles at least once before the click
      const r = await client.callTool({ name: "click", arguments: { tabId, ref } });
      steps.push({ step: "click Mayusi", ms: 0, tokens: tokensOf(r), ok: !r.isError });
      if (r.isError) { check(`[${driver}] a click on a ref that moved away is refused, not misdirected`, /changed/.test(textOf(r)), textOf(r)); continue; }
      clicked = textOf(r);
    }
    if (!clicked) throw new Error("never managed to click Mayusi");
    const head = await (await client.callTool({ name: "javascript", arguments: { tabId, code: "document.getElementById('head').textContent" } })).content[0].text;
    check(`[${driver}] the click opens Mayusi even though the list reshuffled`, head === "Mayusi", `opened "${head}"; ${clicked.split("\n")[0]}`);
    const box = (await run("find the message box", "find", { tabId, query: "Send a chat" })).match(/\[(\d+)\] textbox/)?.[1];
    const sent = await run("type + send in one call", "type", { tabId, ref: box, text: "hey, testing the bridge", submit: true });
    check(`[${driver}] sending reports the sent message`, sent.includes("Me: hey, testing the bridge"), sent);
    const reply = await run("wait for his reply", "wait", { tabId, change: true, timeout: 10 });
    check(`[${driver}] wait returns his reply, not the typing indicator`, reply.includes("nice, the bridge works") && !/typing/.test(reply), reply);
    const sent2 = await run("reply again", "type", { tabId, ref: box, text: "glad it works!", submit: true });
    check(`[${driver}] second reply sent`, sent2.includes("Me: glad it works!"), sent2);
    const total = Date.now() - t0 - 1600;

    const agentMs = steps.reduce((n, s) => n + s.ms, 0);
    const waitMs = steps.find((s) => s.step === "wait for his reply").ms;
    const tokens = steps.reduce((n, s) => n + s.tokens, 0);
    console.table(steps);
    console.log(`[${driver}] ${steps.length} calls, ${(agentMs / 1000).toFixed(1)}s in tools (${((agentMs - waitMs) / 1000).toFixed(1)}s excluding the 2s the other side takes to answer), ${tokens} tokens of results`);
    check(`[${driver}] the whole flow takes under 5 s of tool time besides waiting for the answer`, agentMs - waitMs < 5000, `${agentMs - waitMs} ms`);
    check(`[${driver}] results stay under 600 tokens in total`, tokens < 600, `${tokens} tokens`);
    void total;
    // Each driver gets a fresh messenger: close this run's tabs.
    const mine = textOf(await client.callTool({ name: "tabs", arguments: { action: "list" } }));
    for (const m of mine.matchAll(/^[* ](\d+) (Messenger|Example Domain|\(untitled\)|about:blank)/gm)) {
      await client.callTool({ name: "tabs", arguments: { action: "close", tabId: Number(m[1]) } }).catch(() => {});
    }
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
