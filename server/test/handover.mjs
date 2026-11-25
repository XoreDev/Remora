// Who holds the bridge hub: newer code takes it over, the always-on daemon wins on equal code,
// duplicate daemons exit, and an outdated daemon hands over and restarts itself.
// No browser needed. Usage (from opera-bridge/server):  node test/handover.mjs
import { WebSocket } from "ws";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SERVER, TOKEN, BRIDGE_DIR, cleanupKeys, sleep, results, check } from "./shared.mjs";

const PORT = 17394;
const procs = [];

// A bridge copy with a given code stamp. Sessions get a stdin pipe kept open, like an MCP client.
function bridge(stamp, daemon = false) {
  const p = spawn(process.execPath, daemon ? [SERVER, "--daemon"] : [SERVER], {
    env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT), OPERA_BRIDGE_STAMP: String(stamp) },
    stdio: ["pipe", "ignore", "pipe"],
  });
  p.log = "";
  p.stderr.on("data", (d) => (p.log += d));
  p.exited = false;
  p.on("exit", () => (p.exited = true));
  procs.push(p);
  return p;
}

// Ask whoever holds the port for its status, as an AI tool would.
function hubStatus() {
  return new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const t = setTimeout(() => { s.terminate(); resolve(null); }, 2000);
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.type === "welcome") return s.send(JSON.stringify({ id: 1, method: "__status" }));
      if (m.id === 1) { clearTimeout(t); s.close(); resolve(m.result); }
    });
    s.on("error", () => { clearTimeout(t); resolve(null); });
  });
}

async function hubBecomes(pid, seconds = 12) {
  let st;
  for (let i = 0; i < seconds * 4; i++) {
    st = await hubStatus();
    if (st?.hub?.pid === pid) return st;
    await sleep(250);
  }
  return st;
}

let respawned = null;
try {
  const s1 = bridge(100);
  let st = await hubBecomes(s1.pid, 5);
  check("first session copy becomes the hub", st?.hub?.pid === s1.pid && !st.hub.alwaysOn);

  const d = bridge(100, true);
  st = await hubBecomes(d.pid);
  check("always-on bridge takes the hub from a session copy on equal code", st?.hub?.pid === d.pid && st.hub.alwaysOn,
    `hub pid ${st?.hub?.pid}, daemon ${d.pid}`);
  await sleep(1500);
  check("the session copy keeps running as a relay", !s1.exited);

  const d2 = bridge(100, true);
  for (let i = 0; i < 40 && !d2.exited; i++) await sleep(250);
  check("a duplicate always-on bridge exits", d2.exited, d2.log.trim().split("\n").pop());
  check("the first always-on bridge still holds the hub", (await hubStatus())?.hub?.pid === d.pid);

  const s2 = bridge(200);
  st = await hubBecomes(s2.pid);
  check("newer code takes the hub from an older always-on bridge", st?.hub?.pid === s2.pid, `hub pid ${st?.hub?.pid}`);
  for (let i = 0; i < 20 && !d.exited; i++) await sleep(250);
  const daemonLog = fs.readFileSync(path.join(BRIDGE_DIR, "daemon.log"), "utf8");
  respawned = Number(daemonLog.match(/restarting on the new code as pid (\d+)/)?.[1]) || null;
  check("the outdated always-on bridge restarts itself and exits", d.exited && !!respawned, `new pid ${respawned}`);

  const s3 = bridge(100);
  await sleep(3000);
  check("older code doesn't take the hub from newer code", (await hubStatus())?.hub?.pid === s2.pid && !s3.exited);

  s2.kill();
  st = null;
  for (let i = 0; i < 40; i++) {
    st = await hubStatus();
    if (st?.hub && st.hub.pid !== s2.pid) break;
    await sleep(250);
  }
  check("when the hub exits, another copy takes over", !!st?.hub && st.hub.pid !== s2.pid, `hub pid ${st?.hub?.pid}`);
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  for (const p of procs) p.kill();
  if (respawned) try { process.kill(respawned); } catch {}
  await sleep(500);
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
