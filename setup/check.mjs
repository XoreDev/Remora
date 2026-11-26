#!/usr/bin/env node
// Is the bridge running, and is a browser connected? For SETUP.md step 9 and for troubleshooting.
//   node setup/check.mjs        prints a JSON summary; exit 0 only when a browser is connected
// Reads the key from ~/.remora/token (REMORA_DIR overrides) and never prints it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "server", "package.json"));
let WebSocket;
try { WebSocket = require("ws"); } catch {
  console.log(JSON.stringify({ ok: false, problem: "server dependencies missing", fix: "run the install in server/ (SETUP.md step 2)" }, null, 2));
  process.exit(1);
}
const DIR = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
const PORT = Number(process.env.REMORA_PORT || 17345);
const tokenFile = path.join(DIR, "token");
if (!fs.existsSync(tokenFile)) {
  console.log(JSON.stringify({ ok: false, problem: "no keys yet", fix: "SETUP.md step 3" }, null, 2));
  process.exit(1);
}
const token = fs.readFileSync(tokenFile, "utf8").trim();

const done = (o) => { console.log(JSON.stringify(o, null, 2)); process.exit(o.ok ? 0 : 1); };
const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
setTimeout(() => done({ ok: false, problem: "the bridge didn't answer", fix: "start it (SETUP.md step 5)" }), 5000);
sock.on("error", () => done({ ok: false, problem: `nothing is listening on 127.0.0.1:${PORT}`, fix: "start the bridge (SETUP.md step 5)" }));
sock.on("close", (code) => code === 4001 && done({ ok: false, problem: "the bridge refused the key in ~/.remora/token", fix: "a bridge from another key folder holds the port; stop it and start it again" }));
sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token })));
sock.on("message", (raw) => {
  const m = JSON.parse(raw);
  if (m.type === "welcome") return sock.send(JSON.stringify({ id: 1, method: "__status" }));
  if (m.id !== 1) return;
  const s = m.result || {};
  const e = s.extension;
  done({
    ok: !!s.extensionConnected,
    bridge: `running (pid ${s.hub?.pid}${s.hub?.alwaysOn ? ", always-on" : ""})`,
    browser: s.extensionConnected ? `${e.browser} ${e.userAgent?.match(/(OPR|Edg|Firefox|Chrome|Version)\/[\d.]+/g)?.join(" ") || ""}`.trim() : null,
    extensionVersion: e?.version ?? null,
    pairedBefore: (s.pairedExtensions || []).filter((p) => p.approved !== false).map((p) => `${p.browser} (${p.origin.split("://")[0]})`),
    ...(s.pairingProblem ? { pairingProblem: s.pairingProblem } : {}),
    ...(s.pairingRequests?.length ? { waitingForApproval: s.pairingRequests.map((q) => `code ${q.code} from ${q.browser}`) } : {}),
    ...(s.extensionConnected ? {} : { problem: "no browser extension connected", fix: "load the extension and press Get token (SETUP.md steps 7-8)" }),
  });
});
