#!/usr/bin/env node
// Pairing without a browser: the approval list (pairing.mjs) against a fake in-memory file system, then the
// bridge's pairing over its local WebSocket with made-up extension origins standing in for browsers.
//   node test/pairing.mjs
import { WebSocket } from "ws";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pairingStore } from "../pairing.mjs";
import { SERVER, TOKEN, BRIDGE_DIR, extToken, cleanupKeys, sleep, results, check } from "./shared.mjs";

// ---------------------------------------------------------------- the store, on a fake file system
function fakeFs(files = {}, { failWrite = false, failRead = null } = {}) {
  const ops = [];
  return {
    files, ops,
    readFileSync(p) {
      if (failRead) { const e = new Error(failRead); e.code = failRead; throw e; }
      if (!(p in files)) { const e = new Error("no file"); e.code = "ENOENT"; throw e; }
      return files[p];
    },
    writeFileSync(p, text) { ops.push(["write", p]); if (failWrite) throw new Error("disk full"); files[p] = text; },
    renameSync(a, b) { ops.push(["rename", a, b]); files[b] = files[a]; delete files[a]; },
    mkdirSync() {},
  };
}
const F = "/home/u/.remora/paired.json";
const A = "chrome-extension://aaaa", B = "moz-extension://bbbb";
{
  const f = fakeFs();
  const st = pairingStore(F, f);
  check("absent: no file is its own state, and nothing is approved", st.status().state === "absent" && !st.approved(A));
  st.approve(A, "chromium", "t1");
  check("approve writes a temporary file and renames it into place", f.ops[0][0] === "write" && f.ops[0][1] !== F && f.ops[1][0] === "rename" && f.ops[1][2] === F && Object.keys(f.files).length === 1, JSON.stringify(f.ops));
  check("approve: approved", st.approved(A) && st.stateOf(A) === "approved");
  st.deny(B, "firefox", "t2");
  check("deny: recorded as denied, not approved", st.stateOf(B) === "denied" && !st.approved(B));
  st.approve(B, "firefox", "t3");
  const b = st.read().list.find((p) => p.origin === B);
  check("approving after a denial clears it", st.approved(B) && !("deniedAt" in b));
  check("forget removes one", st.forget(A) === 1 && st.stateOf(A) === "unknown");
}
{
  const legacy = JSON.stringify([{ origin: A, browser: "chromium", firstPaired: "x", lastPaired: "x" }]);
  const st = pairingStore(F, fakeFs({ [F]: legacy }));
  check("an entry from before approvals existed still counts as approved (update keeps it working)", st.approved(A));
}
for (const [what, text] of [["not JSON", "{oops"], ["not a list", '{"origin":"x"}'], ["an entry without an origin", '[{"browser":"x"}]']]) {
  const f = fakeFs({ [F]: text });
  const st = pairingStore(F, f);
  let threw = false;
  try { st.approve(A, "chromium"); } catch (e) { threw = /damaged/.test(e.message); }
  check(`damaged (${what}): its own state, nothing approved, nothing overwritten`, st.status().state === "corrupt" && /delete it and approve/.test(st.status().problem) && !st.approved(A) && threw && f.files[F] === text && !f.ops.length);
}
{
  const st = pairingStore(F, fakeFs({}, { failRead: "EACCES" }));
  check("unreadable (permissions) is damaged, not absent", st.status().state === "corrupt" && !st.approved(A));
}
{
  const before = JSON.stringify([{ origin: A, browser: "chromium", approved: true }]);
  const f = fakeFs({ [F]: before }, { failWrite: true });
  const st = pairingStore(F, f);
  let threw = false;
  try { st.approve(B, "firefox"); } catch { threw = true; }
  check("a write that fails part way leaves the old file intact", threw && f.files[F] === before && st.approved(A));
}

// ---------------------------------------------------------------- the bridge, over its local socket
const PORT = 17386;
const PAIRED = path.join(BRIDGE_DIR, "paired.json");
let daemon;
const open = (origin) => new WebSocket(`ws://127.0.0.1:${PORT}`, origin ? { origin } : {});
const ask = (origin) => {
  const s = open(origin);
  const r = { code: null, token: null, closed: null };
  s.on("open", () => s.send(JSON.stringify({ type: "pair", browser: "test" })));
  s.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "pending") r.code = m.code; if (m.type === "paired") r.token = m.token; });
  s.on("close", (c) => (r.closed = c));
  s.on("error", () => {});
  return r;
};
const until = async (fn, ms = 3000) => { for (let t = 0; t < ms && !fn(); t += 50) await sleep(50); return fn(); };
const client = (method, params) => new Promise((resolve) => {
  const s = open();
  s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
  s.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "welcome") return s.send(JSON.stringify({ id: 1, method, params }));
    if (m.id === 1) { s.close(); resolve(m); }
  });
});
const hello = (origin, token) => new Promise((resolve) => {
  const s = open(origin);
  s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "extension", token, browser: "test" })));
  s.on("message", (raw) => { if (JSON.parse(raw).type === "welcome") { s.close(); resolve("welcome"); } });
  s.on("close", (c) => resolve(c));
  s.on("error", () => resolve("error"));
});
try {
  fs.rmSync(PAIRED, { force: true });
  daemon = spawn(process.execPath, [SERVER, "--daemon"], { env: { ...process.env, REMORA_PORT: String(PORT) }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  daemon.stderr.on("data", (d) => (log += d));
  await until(() => log.includes("daemon hub listening"), 5000);

  const first = ask(A);
  await until(() => first.code);
  check("bridge: the very first extension waits for approval too (no trust on first use)", /^\d{6}$/.test(first.code || "") && !first.token, `code ${first.code}`);
  await client("__pairing", { action: "approve", code: first.code });
  await until(() => first.token);
  check("bridge: once approved it gets the extension key", first.token === extToken());
  check("bridge: and connects with it", (await hello(A, extToken())) === "welcome");

  const second = ask(B);
  await until(() => second.code);
  await client("__pairing", { action: "deny", code: second.code });
  await until(() => second.closed != null);
  const listed = (await client("__pairing", { action: "list" })).result;
  check("bridge: a denied extension is closed (4005) and listed as denied", second.closed === 4005 && listed.paired.some((p) => p.origin === B && p.approved === false), JSON.stringify(listed.paired));
  const again = ask(B);
  await until(() => again.code);
  check("bridge: a denied extension asking again gets a new code", /^\d{6}$/.test(again.code || "") && again.code !== second.code);
  await client("__pairing", { action: "deny", code: again.code });

  const good = fs.readFileSync(PAIRED, "utf8");
  fs.writeFileSync(PAIRED, "{ this is not json");
  const blocked = ask("chrome-extension://cccc");
  await until(() => blocked.closed != null);
  check("bridge: with a damaged list, pairing is refused (4008), not trusted", blocked.closed === 4008 && !blocked.token, `close ${blocked.closed}`);
  check("bridge: ...and even an approved extension can't connect with the extension key", (await hello(A, extToken())) === 4001);
  const st = (await client("__status")).result;
  check("bridge: status says the list is damaged and how to fix it", /damaged/.test(st.pairingProblem || "") && /delete it/.test(st.pairingProblem), st.pairingProblem);
  check("bridge: the damaged file is left as it was", fs.readFileSync(PAIRED, "utf8") === "{ this is not json");
  fs.writeFileSync(PAIRED, good);
  check("bridge: repairing the file brings the approval back", (await hello(A, extToken())) === "welcome");

  fs.writeFileSync(PAIRED, JSON.stringify([{ origin: A, browser: "chromium", firstPaired: "x", lastPaired: "x" }]));
  check("bridge: a list written before approvals existed keeps working (update)", (await hello(A, extToken())) === "welcome");
  fs.rmSync(PAIRED);
  check("bridge: with no list at all, the extension key isn't accepted", (await hello(A, extToken())) === 4001);
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  daemon?.kill();
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
