#!/usr/bin/env node
// setup/check.mjs against each state faked in turn, no browser: no keys, nothing listening, a bridge with another
// key, nothing paired, a code waiting for approval, a damaged approval list, paired but not connected, an extension
// too old to report, site access withheld, a driver the browser lacks, and the demo round trip (passing, failing,
// skipped) with a fake extension that loads the bridge's demo page itself.   node test/readiness.mjs
import { WebSocket } from "ws";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, SERVER, TOKEN, BRIDGE_DIR, cleanupKeys, sleep, results, check } from "./shared.mjs";

const PORT = 17389;
const CHECK = path.join(ROOT, "setup", "check.mjs");
const PAIRED = path.join(BRIDGE_DIR, "paired.json");
const until = async (fn, ms = 4000) => { for (let t = 0; t < ms && !fn(); t += 25) await sleep(25); return fn(); };

function runCheck(args = [], env = {}) {
  const r = spawnSync(process.execPath, [CHECK, ...args], { env: { ...process.env, REMORA_PORT: String(PORT), ...env }, encoding: "utf8", timeout: 60_000 });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch {}
  return { code: r.status, out, raw: r.stdout + r.stderr };
}
// The check's async version, for cases where this process must keep answering as the fake extension meanwhile.
function runCheckAsync(args = [], env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CHECK, ...args], { env: { ...process.env, REMORA_PORT: String(PORT), ...env } });
    let s = "";
    p.stdout.on("data", (d) => (s += d));
    p.on("exit", (code) => { let out = null; try { out = JSON.parse(s); } catch {} resolve({ code, out, raw: s }); });
  });
}
const step = (r, name) => r.out?.checks?.find((c) => c.check === name) || {};
const show = (r) => JSON.stringify(r.out ?? r.raw).slice(0, 400);

function daemon(env = {}) {
  const p = spawn(process.execPath, [SERVER, "--daemon"], { env: { ...process.env, REMORA_PORT: String(PORT), ...env }, stdio: ["ignore", "ignore", "pipe"] });
  p.log = "";
  p.stderr.on("data", (d) => (p.log += d));
  return p;
}

// A fake extension. readiness: what it reports (null: an old extension without the method). page: "works" or
// "deaf" (the click changes nothing). It loads the demo page over HTTP itself, like a browser tab would.
function fakeExtension({ readiness = {}, page = "works" } = {}) {
  const ext = { calls: [], ready: false, demoHtml: null, closed: [] };
  const tabs = new Map();
  let nextTab = 40;
  const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ext.sock = s;
  s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "extension", token: TOKEN, browser: readiness?.browser || "chromium", version: "fake" })));
  s.on("message", async (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "welcome") return (ext.ready = true);
    if (m.id == null) return;
    ext.calls.push(m);
    const p = m.params || {};
    const reply = (result) => s.send(JSON.stringify({ id: m.id, result }));
    const error = (e) => s.send(JSON.stringify({ id: m.id, error: e }));
    if (m.method === "readiness") {
      if (readiness === null) return error("Unknown method readiness");
      return reply({ browser: "chromium", version: "fake", siteAccess: true, input: { drivers: ["cdp", "dom"], chosen: "auto" }, tabGroups: true, dialogs: "debugger", scripting: true, ...readiness });
    }
    if (m.method === "tabs" && p.action === "create") {
      const res = await fetch(p.url);
      ext.demoHtml = { status: res.status, csp: res.headers.get("content-security-policy"), body: await res.text() };
      const id = nextTab++;
      tabs.set(id, { n: new URL(p.url).searchParams.get("n"), pressed: false, owner: p.__owner, active: p.active });
      return reply(` ${id} Remora check | 127.0.0.1:${PORT}/demo`);
    }
    if (m.method === "tabs" && p.action === "close") { ext.closed.push(p.tabId); return reply(`closed tab ${p.tabId}`); }
    const t = tabs.get(p.tabId);
    if (!t) return error(`No tab with id ${p.tabId}`);
    if (m.method === "find") return reply(`[3] button "Press me"\n[4] status "Not pressed yet"`);
    if (m.method === "click") { if (p.ref === "3" && page === "works") t.pressed = true; return reply("clicked"); }
    if (m.method === "get_page_text") return reply(`Remora check\nPress me\n${t.pressed ? `Pressed ${t.n}` : "Not pressed yet"}`);
    error(`unexpected ${m.method}`);
  });
  s.on("error", () => {});
  ext.tabs = tabs;
  return ext;
}

let d, other;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remora-check-"));
try {
  // ---------------------------------------------------------------- before the bridge
  let r = runCheck([], { REMORA_DIR: path.join(tmp, "empty") });
  check("no keys: bridge fails first, says to create the keys, and the later steps are 'not checked'",
    r.code === 1 && step(r, "bridge").ok === false && /step 3/.test(step(r, "bridge").fix) && step(r, "demo").ok === null && r.out.problem.startsWith("bridge:"), show(r));
  r = runCheck();
  check("nothing listening: bridge fails, says to start it", r.code === 1 && /nothing is listening/.test(step(r, "bridge").detail) && /step 5/.test(step(r, "bridge").fix), show(r));

  const otherDir = path.join(tmp, "other");
  fs.mkdirSync(otherDir);
  fs.writeFileSync(path.join(otherDir, "token"), "a-different-key");
  other = daemon({ REMORA_DIR: otherDir });
  await until(() => other.log.includes("daemon hub listening"), 5000);
  r = runCheck();
  check("a bridge with another key holds the port: bridge fails, says so", r.code === 1 && /refused the key/.test(step(r, "bridge").detail), show(r));
  other.kill();
  await sleep(300);

  // ---------------------------------------------------------------- the bridge, pairing, connection
  fs.rmSync(PAIRED, { force: true });
  d = daemon();
  await until(() => d.log.includes("daemon hub listening"), 5000);
  const demo = await fetch(`http://127.0.0.1:${PORT}/demo?n=abc`);
  const body = await demo.text();
  check("the bridge serves its demo page on 127.0.0.1 with a strict CSP; other paths are 404",
    demo.status === 200 && /Press me/.test(body) && /default-src 'none'/.test(demo.headers.get("content-security-policy") || "") && (await fetch(`http://127.0.0.1:${PORT}/x`)).status === 404);

  r = runCheck();
  check("nothing paired: bridge ok, paired fails, says to press Get token", r.code === 1 && step(r, "bridge").ok && step(r, "paired").ok === false && /Get token/.test(step(r, "paired").fix), show(r));

  const asking = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: "chrome-extension://abcd" });
  let code = null;
  asking.on("open", () => asking.send(JSON.stringify({ type: "pair", browser: "chromium" })));
  asking.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "pending") code = m.code; });
  await until(() => code);
  r = runCheck();
  check("a code waiting: paired fails with that code, and the fix says to confirm it with the user first",
    step(r, "paired").ok === false && step(r, "paired").detail.includes(code) && /only if it's/.test(step(r, "paired").fix), show(r));
  asking.close();
  await sleep(200);

  fs.writeFileSync(PAIRED, "{ broken");
  r = runCheck();
  check("damaged approval list: paired fails with what's wrong", step(r, "paired").ok === false && /damaged/.test(step(r, "paired").detail), show(r));
  fs.writeFileSync(PAIRED, JSON.stringify([{ origin: "chrome-extension://abcd", browser: "chromium", approved: true }]));
  r = runCheck();
  check("paired but not connected: paired ok, connected fails, says to press Connect",
    step(r, "paired").ok && step(r, "connected").ok === false && /Connect/.test(step(r, "connected").fix), show(r));

  // ---------------------------------------------------------------- what the extension reports
  let ext = fakeExtension({ readiness: null });
  await until(() => ext.ready);
  r = await runCheckAsync();
  check("an extension too old to report: siteAccess fails, says to reload it", step(r, "connected").detail === "chromium, extension fake" && step(r, "connected").ok && step(r, "siteAccess").ok === false && /too old/.test(step(r, "siteAccess").detail), show(r));
  ext.sock.close();

  ext = fakeExtension({ readiness: { browser: "firefox", siteAccess: false, input: { drivers: ["dom"], chosen: "auto" }, tabGroups: false, dialogs: "page hook" } });
  await until(() => ext.ready);
  r = await runCheckAsync();
  check("Firefox without site access: siteAccess fails with the Firefox fix", step(r, "siteAccess").ok === false && /Allow access to all sites/.test(step(r, "siteAccess").fix), show(r));
  check("...and no demo tab was opened", !ext.calls.some((c) => c.method === "tabs"));
  ext.sock.close();

  ext = fakeExtension({ readiness: { browser: "firefox", input: { drivers: ["dom"], chosen: "cdp" }, tabGroups: false, dialogs: "page hook" } });
  await until(() => ext.ready);
  r = await runCheckAsync();
  check("Input set to the debugger in a browser without one: capabilities fails, says to set Automatic",
    step(r, "siteAccess").ok && step(r, "capabilities").ok === false && /Automatic/.test(step(r, "capabilities").fix) && /Automatic/.test(r.out.problem), show(r));
  ext.sock.close();

  ext = fakeExtension({ readiness: { paused: true } });
  await until(() => ext.ready);
  ext.sock.send(JSON.stringify({ type: "state", paused: true }));
  await sleep(200);
  r = await runCheckAsync();
  check("paused by the user: notPaused fails, says Resume, nothing later is checked and no demo tab opens",
    step(r, "connected").ok && step(r, "notPaused").ok === false && /Resume/.test(step(r, "notPaused").fix) && step(r, "siteAccess").ok === null && !ext.calls.some((c) => c.method === "tabs"), show(r));
  const ps = await new Promise((resolve) => {
    const c = new WebSocket(`ws://127.0.0.1:${PORT}`);
    c.on("open", () => c.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    c.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "welcome") c.send(JSON.stringify({ id: 1, method: "__status" })); if (m.id === 1) { c.close(); resolve(m.result); } });
  });
  check("the bridge's status shows the pause the extension reported, and what to do", ps.paused === true && /press Resume/.test(ps.pausedHelp), JSON.stringify(ps.extension));
  ext.sock.send(JSON.stringify({ type: "state", paused: false }));
  ext.sock.close();

  const sharing = { tabId: 41, host: "example.com", until: Date.now() + 15 * 60_000 };
  ext = fakeExtension({ readiness: { share: sharing } });
  await until(() => ext.ready);
  ext.sock.send(JSON.stringify({ type: "state", paused: false, share: sharing }));
  await sleep(200);
  r = await runCheckAsync();
  check("one tab shared: notPaused says so, the demo isn't attempted (no tab opened) and says --no-demo",
    /shares only tab 41 \(example\.com\)/.test(step(r, "notPaused").detail) && step(r, "demo").ok === false && /--no-demo/.test(step(r, "demo").fix) &&
    !ext.calls.some((c) => c.method === "tabs"), show(r));
  r = await runCheckAsync(["--no-demo"]);
  check("one tab shared, --no-demo: everything else passes", r.code === 0, show(r));
  const ss = await new Promise((resolve) => {
    const c = new WebSocket(`ws://127.0.0.1:${PORT}`);
    c.on("open", () => c.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    c.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "welcome") c.send(JSON.stringify({ id: 1, method: "__status" })); if (m.id === 1) { c.close(); resolve(m.result); } });
  });
  check("the bridge's status shows the share and what the agent may do", ss.sharing?.tabId === 41 && /Only reads of that tab work/.test(ss.sharingHelp || ""), JSON.stringify(ss.sharing));
  ext.sock.close();

  // ---------------------------------------------------------------- the demo round trip
  ext = fakeExtension({ readiness: { browser: "firefox", input: { drivers: ["dom"], chosen: "auto" }, tabGroups: false, dialogs: "page hook" } });
  await until(() => ext.ready);
  r = await runCheckAsync();
  const caps = step(r, "capabilities").detail || {};
  check("dom-only browser without tab groups: capabilities ok, reported as such", step(r, "capabilities").ok && /page events only/.test(caps.input) && /no:/.test(caps.tabGroups) && /page hook/.test(caps.dialogs), show(r));
  const [tabId] = ext.tabs.keys();
  const t = ext.tabs.get(tabId);
  check("demo: everything ok, exit 0", r.code === 0 && r.out.ok && step(r, "demo").ok, show(r));
  check("demo: the extension loaded the bridge's own page", ext.demoHtml?.status === 200 && /Remora check/.test(ext.demoHtml.body));
  check("demo: in a background tab owned by the check, closed afterwards", t?.active === false && t.owner === "setup-check" && ext.closed.includes(tabId), JSON.stringify(t));
  ext.sock.close();

  ext = fakeExtension({ page: "deaf" });
  await until(() => ext.ready);
  r = await runCheckAsync();
  check("demo: a click that changes nothing fails the demo with a fix, and the tab is still closed",
    r.code === 1 && step(r, "demo").ok === false && /didn't change the page/.test(step(r, "demo").detail) && step(r, "demo").fix && ext.closed.length === 1, show(r));

  r = await runCheckAsync(["--no-demo"]);
  check("--no-demo: no tab opened, ok without a demo step", r.code === 0 && !r.out.checks.some((c) => c.check === "demo") && ext.calls.filter((c) => c.method === "tabs").length === 2, show(r));
  ext.sock.close();
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.stack || e.message);
} finally {
  d?.kill();
  other?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
