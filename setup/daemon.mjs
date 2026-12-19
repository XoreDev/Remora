#!/usr/bin/env node
// Manage the always-on Remora bridge daemon.
//   node setup/daemon.mjs status   show bridge/daemon state and log size (JSON)
//   node setup/daemon.mjs start    start detached daemon (takes over from a session hub if running)
//   node setup/daemon.mjs stop     stop the running always-on daemon cleanly
//   node setup/daemon.mjs restart  stop then start a fresh daemon
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const DIR = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
const PORT = Number(process.env.REMORA_PORT || 17345);
const WebSocket = createRequire(path.join(ROOT, "server", "package.json"))("ws");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const action = process.argv[2] || "status";
if (!["status", "start", "stop", "restart"].includes(action)) {
  console.error("Usage: node setup/daemon.mjs [status | start | stop | restart]");
  process.exit(2);
}

function readToken() {
  const f = path.join(DIR, "token");
  if (!fs.existsSync(f)) return null;
  return fs.readFileSync(f, "utf8").trim();
}

function callHub(method, params = {}, ms = 4000) {
  const token = readToken();
  if (!token) return Promise.resolve({ ok: false, reason: "no-token" });
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.close(); } catch {} resolve(v); };
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const timer = setTimeout(() => done({ ok: false, reason: "timeout" }), ms);
    sock.on("error", () => done({ ok: false, reason: "not-running" }));
    sock.on("close", (code) => done({ ok: false, reason: code === 4001 ? "bad-token" : "closed" }));
    sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token })));
    sock.on("message", (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.type === "welcome") return sock.send(JSON.stringify({ id: 1, method, params }));
      if (m.id === 1) done(m.error ? { ok: false, error: m.error } : { ok: true, result: m.result });
    });
  });
}

function logInfo() {
  const file = path.join(DIR, "daemon.log");
  const backup = file + ".1";
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  return { file, bytes: size, hasRotatedBackup: fs.existsSync(backup) };
}

async function getStatus() {
  const r = await callHub("__status");
  if (!r.ok) return { running: false, port: PORT, reason: r.reason || r.error, log: logInfo() };
  const s = r.result;
  return {
    running: true,
    port: PORT,
    pid: s.hub?.pid ?? null,
    alwaysOn: !!s.hub?.alwaysOn,
    extensionConnected: !!s.extensionConnected,
    extensionVersion: s.extension?.version ?? null,
    paused: !!s.paused,
    log: logInfo(),
  };
}

async function stopDaemon() {
  const st = await getStatus();
  if (!st.running) return { ok: true, stopped: false, detail: "bridge is not running" };
  if (!st.alwaysOn) return { ok: false, stopped: false, error: `port ${PORT} is held by an AI session (pid ${st.pid}), not the always-on daemon` };
  const r = await callHub("__stop");
  if (!r.ok) return { ok: false, stopped: false, error: r.error || r.reason };
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    const after = await callHub("__status", {}, 800);
    if (!after.ok || after.result?.hub?.pid !== st.pid) return { ok: true, stopped: true, pid: st.pid };
  }
  return { ok: false, stopped: false, error: `daemon pid ${st.pid} did not exit in time` };
}

async function startDaemon() {
  const st = await getStatus();
  if (st.running && st.alwaysOn) return { ok: true, started: false, alreadyRunning: true, pid: st.pid, port: PORT };
  // Ensure token exists before spawning so status polling succeeds right away.
  fs.mkdirSync(DIR, { recursive: true });
  const child = spawn(process.execPath, [SERVER, "--daemon"], {
    detached: true, stdio: "ignore", windowsHide: true,
    env: { ...process.env, REMORA_DIR: DIR, REMORA_PORT: String(PORT) },
  });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await sleep(150);
    const now = await getStatus();
    if (now.running && now.alwaysOn) return { ok: true, started: true, pid: now.pid, port: PORT };
  }
  return { ok: false, started: false, error: `daemon did not come up on 127.0.0.1:${PORT}; check ${path.join(DIR, "daemon.log")}` };
}

let out;
if (action === "status") out = await getStatus();
else if (action === "start") out = await startDaemon();
else if (action === "stop") out = await stopDaemon();
else if (action === "restart") {
  const stopped = await stopDaemon();
  if (!stopped.ok) out = stopped;
  else out = { stopped: stopped.stopped ? stopped.pid : null, ...(await startDaemon()) };
}
console.log(JSON.stringify(out, null, 2));
if (out.ok === false) process.exit(1);
