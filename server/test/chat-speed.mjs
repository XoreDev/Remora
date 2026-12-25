#!/usr/bin/env node
// Chromium E2E verification for Remora v0.6.0:
//   - Hot-focus fast path & sticky chat watcher speed
//   - Zero-latency Think-Time Masking typing pulse (real keydown fired while composer stays empty)
//   - Hybrid burst typing (real keydown before Enter when no prior pulse ran)
//   - Engine A instant voice-note capture (<audio> blob grab + ffmpeg WAV normalization)
// Usage (from remora/server): node test/chat-speed.mjs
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
const PORT = 17393, CDP_PORT = 9339, WEB_PORT = 17392;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA || "", "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "remora-chatspeed-"));

// Generate a real 0.8s 440Hz WAV to serve as a voice note in the mock chat page.
const WAV_FILE = path.join(PROFILE, "voice.wav");
const ff = spawnSync("ffmpeg", [
  "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8", "-ac", "1", "-ar", "16000", WAV_FILE,
], { stdio: "pipe" });
if (ff.status !== 0) { console.error("ffmpeg required for chat-speed.mjs"); process.exit(1); }
const WAV_BUF = fs.readFileSync(WAV_FILE);

const CHAT_HTML = `<!doctype html><meta charset="utf-8"><title>FastChat</title>
<style>body{margin:0;font:14px system-ui;display:flex;flex-direction:column;height:100vh}
#msgs{flex:1;overflow:auto;padding:12px}#msgs li{list-style:none;margin:6px 0}
#box{margin:12px;padding:10px;font-size:15px}</style>
<ul id="msgs"><li>Friend: yo</li></ul>
<input id="box" placeholder="Send a chat" autofocus>
<script>
window.__typingEvents = [];
window.__submitted = [];
const box = document.getElementById("box");
box.addEventListener("keydown", (e) => {
  window.__typingEvents.push({ key: e.key, at: Date.now(), val: box.value });
  if (e.key === "Enter" && box.value.trim()) {
    const txt = box.value;
    window.__submitted.push({ text: txt, at: Date.now() });
    const li = document.createElement("li");
    li.textContent = "Me: " + txt;
    document.getElementById("msgs").append(li);
    box.value = "";
    // Simulate a friend replying 250ms later.
    if (window.__submitted.length === 1) {
      setTimeout(() => {
        const r = document.createElement("li");
        r.textContent = "Friend: got it bro";
        document.getElementById("msgs").append(r);
      }, 250);
    }
  }
});
window.addVoiceNote = async () => {
  const res = await fetch("/voice.wav");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const li = document.createElement("li");
  const audio = document.createElement("audio");
  audio.controls = true;
  audio.src = url;
  li.append(audio);
  document.getElementById("msgs").append(li);
  return true;
};
</script>`;

const web = http.createServer((req, res) => {
  if (req.url === "/voice.wav") {
    res.writeHead(200, { "content-type": "audio/wav" });
    return res.end(WAV_BUF);
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(CHAT_HTML);
});
await new Promise((r) => web.listen(WEB_PORT, "127.0.0.1", r));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [SERVER],
  env: { ...process.env, REMORA_PORT: String(PORT), REMORA_DIR: BRIDGE_DIR },
});
const mcp = new Client({ name: "remora-chat-speed-test", version: "1.0.0" });
await mcp.connect(transport);

const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args });
  return r.content.map((c) => c.text || "").join("\n");
};

const browser = spawn(OPERA, [
  `--user-data-dir=${PROFILE}`,
  `--load-extension=${EXT}`,
  `--disable-extensions-except=${EXT}`,
  `--remote-debugging-port=${CDP_PORT}`,
  "--no-first-run", "--no-default-browser-check", "--window-size=1280,820",
  "about:blank",
], { stdio: "ignore" });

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
  for (let i = 0; i < 20; i++) {
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(sw.webSocketDebuggerUrl);
      ws.on("open", () => ws.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression: `chrome.storage.local.set(${JSON.stringify({ token: TOKEN, port: PORT, enabled: true, driver: "auto" })}).then(() => 1)`, awaitPromise: true },
      })));
      ws.on("message", (raw) => {
        const m = JSON.parse(raw);
        if (m.id === 1) { ws.close(); resolve(!m.result?.exceptionDetails); }
      });
      ws.on("error", () => resolve(false));
    });
    if (ok) break;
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
  await pairExtension();
  const created = await call("tabs", { action: "create", url: `http://127.0.0.1:${WEB_PORT}/`, active: true });
  const m = created.match(/^[* ]?(\d+)\s/m);
  if (!m) throw new Error("FastChat tab not created: " + created);
  const tabId = Number(m[1]);
  await sleep(300);
  // Ensure the composer is focused cleanly.
  await call("click", { tabId, target: "Send a chat", changes: false });

  // 1. Send message with autoTyping:true and waitReply:5
  const r1 = await call("type", {
    tabId, target: "Send a chat", text: "yo bro", submit: true, waitReply: 5, autoTyping: true,
  });
  check("first message received friend reply", r1.includes("got it bro"), r1);

  // Give the Think-Time Typing Pulse 450ms to fire while "AI thinks", then verify keydown & clean box!
  await sleep(450);
  const pulseState = JSON.parse(await call("javascript", {
    tabId,
    code: `({ events: window.__typingEvents.slice(-6), val: document.getElementById("box").value })`,
  }));
  const sawSpace = pulseState.events.some((e) => e.key === " ");
  const sawBs = pulseState.events.some((e) => e.key === "Backspace");
  check("autoTyping fired real Space + Backspace pulse while thinking", sawSpace && sawBs, JSON.stringify(pulseState));
  check("autoTyping left composer clean (no stray spaces)", pulseState.val === "", JSON.stringify(pulseState));

  // 2. Next turn should use Hot-Focus Fast Path + 0ms added typing delay (pulse already ran >=350ms)!
  const t2 = Date.now();
  const r2 = await call("type", {
    tabId, target: "Send a chat", text: "fast reply", submit: true, changes: false,
  });
  const ms2 = Date.now() - t2;
  check("hot-focus fast reply succeeded quickly", r2.includes("typed 10 chars") && ms2 < 1200, `${ms2}ms: ${r2}`);
  console.log(`  (hot-focus reply after think-time pulse: ${ms2} ms)`);

  // 3. Explicit typing tool start/stop check.
  const tStart = await call("typing", { tabId, action: "start" });
  const tStop = await call("typing", { tabId, action: "stop" });
  check("typing start/stop tool works", tStart.includes("started") && tStop.includes("stopped"), `${tStart} | ${tStop}`);

  // 4. Engine A instant voice-note capture (<audio> blob grab + ffmpeg stats + saveAudio).
  await call("javascript", { tabId, code: "window.addVoiceNote()" });
  await sleep(150);
  const tAud = Date.now();
  const lRes = await call("listen", { tabId, mode: "voice_note", transcribe: false, saveAudio: true });
  const msAud = Date.now() - tAud;
  check("Engine A voice_note grab captured <audio> blob fast", lRes.includes("Voice note") && lRes.includes("0.8s") && msAud < 3000, `${msAud}ms: ${lRes}`);
  console.log(`  (Engine A voice-note grab + ffmpeg normalize: ${msAud} ms)`);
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
