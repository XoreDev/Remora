#!/usr/bin/env node
// Interrupted calls without a browser: a fake extension that never answers, answers late, reconnects or
// disconnects mid-call; a relay client that leaves mid-call; a relay whose hub goes away; a batch whose second
// step times out. Checks that every pending call ends with its owner, connection or deadline, that an action
// cut off after it was sent says "outcome unknown" (a read says it's safe to call again), and that nothing is
// retried.   node test/interrupted.mjs
import { WebSocket } from "ws";
import { spawn } from "node:child_process";
import { SERVER, TOKEN, cleanupKeys, sleep, results, check } from "./shared.mjs";

const PORT = 17391;
const LIMIT_MS = 1500; // the bridge's call limit for this run (REMORA_CALL_TIMEOUT_MS)
const procs = [];
const until = async (fn, ms = 4000) => { for (let t = 0; t < ms && !fn(); t += 25) await sleep(25); return fn(); };

// A bridge copy speaking MCP on stdio, like an AI app starts it.
function bridge() {
  const p = spawn(process.execPath, [SERVER], {
    env: { ...process.env, REMORA_PORT: String(PORT), REMORA_CALL_TIMEOUT_MS: String(LIMIT_MS) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  p.log = "";
  p.stderr.on("data", (d) => (p.log += d));
  let buf = "", next = 1;
  const waiting = new Map();
  p.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch {}
    }
  });
  p.rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  // One tool call: { text, isError, ms }.
  p.tool = async (name, args = {}) => {
    const t0 = Date.now();
    const r = await p.rpc("tools/call", { name, arguments: args });
    const res = r.result || {};
    return { text: (res.content || []).map((c) => c.text || "").join("\n"), isError: !!res.isError, ms: Date.now() - t0 };
  };
  p.init = () => p.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } })
    .then(() => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"));
  procs.push(p);
  return p;
}

// The extension's side of the socket. behave(msg) decides per call: "answer", "silent" or a delay in ms.
function fakeExtension(behave = () => "answer") {
  const ext = { calls: [], sock: null, ready: false, behave };
  const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ext.sock = s;
  s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "extension", token: TOKEN, browser: "test", version: "fake" })));
  s.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "welcome") return (ext.ready = true);
    if (m.id == null) return;
    ext.calls.push(m);
    const how = ext.behave(m);
    const answer = () => s.readyState === WebSocket.OPEN && s.send(JSON.stringify({ id: m.id, result: `${m.method} done` }));
    if (how === "answer") answer();
    else if (how === "unknown") s.send(JSON.stringify({ id: m.id, error: `${m.method}: outcome unknown. Paused by the user while it was running.`, unknown: true }));
    else if (typeof how === "number") setTimeout(answer, how);
  });
  s.on("error", () => {});
  return ext;
}

// A raw relay client, as another bridge copy connects to the hub.
function rawClient() {
  const c = { sock: new WebSocket(`ws://127.0.0.1:${PORT}`), ready: false, got: [] };
  c.sock.on("open", () => c.sock.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
  c.sock.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "welcome") c.ready = true; else c.got.push(m); });
  c.sock.on("error", () => {});
  return c;
}

const status = async (b) => JSON.parse((await b.tool("status")).text);
const count = (ext, method) => ext.calls.filter((m) => m.method === method).length;

try {
  const hub = bridge();
  await hub.init();
  await until(() => hub.log.includes("hub listening"));

  // ---------------------------------------------------------------- not sent at all
  let r = await hub.tool("click", { ref: 1 });
  check("no extension: the call isn't sent, and the error doesn't claim an unknown outcome", r.isError && /not connected/.test(r.text) && !/outcome unknown/.test(r.text), r.text);

  // ---------------------------------------------------------------- never answers
  let ext = fakeExtension(() => "silent");
  await until(() => ext.ready);
  r = await hub.tool("click", { ref: 1 });
  check("never answers: an action ends at its deadline as 'outcome unknown' and says to check the page",
    r.isError && /click: outcome unknown/.test(r.text) && /Timed out after 1.5 s/.test(r.text) && /Check the page/.test(r.text) && r.ms >= LIMIT_MS - 100 && r.ms < LIMIT_MS + 1500, `${r.ms} ms: ${r.text}`);
  r = await hub.tool("read_page");
  check("never answers: a read ends at its deadline and says it's safe to call again, not 'unknown'",
    r.isError && /read_page timed out/.test(r.text) && /safe to call again/.test(r.text) && !/outcome unknown/.test(r.text), r.text);
  r = await hub.tool("tabs", { action: "create", url: "https://example.com" });
  check("tabs create counts as an action; tabs list as a read",
    /tabs: outcome unknown/.test(r.text) && /safe to call again/.test((await hub.tool("tabs", { action: "list" })).text), r.text);
  check("nothing was retried: the extension got each call once", count(ext, "click") === 1 && count(ext, "read_page") === 1 && count(ext, "tabs") === 2);
  check("the timed-out calls are gone from the bridge", (await status(hub)).pendingCalls.length === 0);

  // ---------------------------------------------------------------- answers late
  ext.behave = (m) => (m.method === "click" ? LIMIT_MS + 600 : "answer");
  r = await hub.tool("click", { ref: 2 });
  check("answers late: the caller already got 'outcome unknown'", /click: outcome unknown/.test(r.text), r.text);
  await until(() => hub.log.includes("late answer to click"), 2000);
  check("answers late: the late answer is logged and dropped, not given to a later call", hub.log.includes("late answer to click"));
  r = await hub.tool("find", { query: "x" });
  check("answers late: the next call gets its own answer", !r.isError && r.text === "find done", r.text);

  // ---------------------------------------------------------------- reconnects mid-call
  ext.behave = () => "silent";
  const slow = hub.tool("click", { ref: 3 });
  await until(() => count(ext, "click") === 3);
  const ext2 = fakeExtension(() => "answer");
  r = await slow;
  check("reconnects mid-call: the old connection's call ends right away as 'outcome unknown', naming the reconnect",
    /click: outcome unknown/.test(r.text) && /reconnected/.test(r.text) && r.ms < LIMIT_MS, `${r.ms} ms: ${r.text}`);
  await until(() => ext2.ready);
  r = await hub.tool("click", { ref: 4 });
  check("reconnects mid-call: the new connection answers new calls", r.text === "click done" && count(ext2, "click") === 1, r.text);
  check("reconnects mid-call: the click wasn't resent on the new connection", count(ext2, "click") === 1 && count(ext, "click") === 3);

  // ---------------------------------------------------------------- disconnects mid-call
  ext2.behave = () => "silent";
  const cut = hub.tool("type", { text: "hi" });
  await until(() => count(ext2, "type") === 1);
  ext2.sock.close();
  r = await cut;
  check("disconnects mid-call: ends right away as 'outcome unknown', naming the disconnect",
    /type: outcome unknown/.test(r.text) && /disconnected/.test(r.text) && r.ms < LIMIT_MS, `${r.ms} ms: ${r.text}`);
  check("disconnects mid-call: nothing left pending", (await status(hub)).pendingCalls.length === 0);

  // ---------------------------------------------------------------- batch with a step that times out
  const ext3 = fakeExtension((m) => (m.params?.ref === 2 ? "silent" : "answer"));
  await until(() => ext3.ready);
  r = await hub.tool("batch", { steps: [{ tool: "click", args: { ref: 1 } }, { tool: "click", args: { ref: 2 } }, { tool: "type", args: { text: "x" } }] });
  check("batch: step 1 ran, step 2 is 'outcome unknown', step 3 is not run and the reason says to check the page",
    r.isError && /^1\. click done/.test(r.text) && /2\. click failed: click: outcome unknown/.test(r.text) && /step 3 not run: step 2 may or may not have happened/.test(r.text), r.text);
  check("batch: step 3 never reached the extension, and step 2 wasn't retried", count(ext3, "type") === 0 && count(ext3, "click") === 2);

  // The extension stops a step itself (the user paused while it ran) and marks it unknown.
  ext3.behave = (m) => (m.params?.ref === 2 ? "unknown" : "answer");
  r = await hub.tool("batch", { steps: [{ tool: "click", args: { ref: 1 } }, { tool: "click", args: { ref: 2 } }, { tool: "key", args: { keys: "a" } }] });
  check("batch: a step the extension reports as unknown stops the batch the same way",
    /2\. click failed: click: outcome unknown\. Paused/.test(r.text) && /step 3 not run: step 2 may or may not have happened/.test(r.text) && count(ext3, "key") === 0, r.text);

  // ---------------------------------------------------------------- a relay client mid-call
  ext3.behave = () => "silent";
  let c = rawClient();
  await until(() => c.ready);
  c.sock.send(JSON.stringify({ id: 7, method: "click", params: { ref: 9, __owner: "relay1" } }));
  await until(() => count(ext3, "click") === 5);
  let st = await status(hub);
  check("relay call: pending on the hub with its owner", st.pendingCalls.some((p) => p.method === "click" && p.owner === "relay1"), JSON.stringify(st.pendingCalls));
  c.sock.close();
  await until(() => hub.log.includes("relay client left while click"));
  st = await status(hub);
  check("relay leaves mid-call: its call is cleared from the hub at once", st.pendingCalls.length === 0 && hub.log.includes("relay client left while click"), JSON.stringify(st.pendingCalls));

  c = rawClient();
  await until(() => c.ready);
  const t0 = Date.now();
  c.sock.send(JSON.stringify({ id: 8, method: "drag", params: { ref: 1, to: 2, __owner: "relay2" } }));
  await until(() => c.got.length, LIMIT_MS + 4000);
  const g = c.got[0] || {};
  check("relay call, extension silent: the hub ends it at its own deadline (a little after the relay's) as 'outcome unknown'",
    g.id === 8 && g.unknown === true && /drag: outcome unknown/.test(g.error || "") && Date.now() - t0 >= LIMIT_MS + 1500, JSON.stringify(g));
  c.sock.close();

  // ---------------------------------------------------------------- a relay bridge whose hub goes away
  const relay = bridge();
  await relay.init();
  await until(() => relay.log.includes("relaying through existing hub"));
  await sleep(300);
  const viaRelay = relay.tool("click", { ref: 5 });
  await until(() => count(ext3, "click") === 6);
  hub.kill();
  r = await viaRelay;
  check("relay bridge, hub goes away mid-call: 'outcome unknown', naming the lost hub connection",
    /click: outcome unknown/.test(r.text) && /connection to the bridge hub was lost/.test(r.text), r.text);
  check("relay bridge: the click wasn't retried through the next hub", count(ext3, "click") === 6);
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.stack || e.message);
} finally {
  for (const p of procs) p.kill();
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
