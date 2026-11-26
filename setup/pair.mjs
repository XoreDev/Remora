#!/usr/bin/env node
// Approve, deny or remove browser extensions that can connect to the bridge.
//   node setup/pair.mjs                    list waiting requests (with their codes) and approved extensions
//   node setup/pair.mjs approve <code>     let the extension that shows this code in its popup connect
//   node setup/pair.mjs deny <code>        refuse it
//   node setup/pair.mjs forget <origin>    remove an approved extension (it's cut off at once)
// Only approve a code you can see in Remora's own popup: another extension could be asking.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WebSocket = createRequire(path.join(ROOT, "server", "package.json"))("ws");
const DIR = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
const PORT = Number(process.env.REMORA_PORT || 17345);

const [action = "list", arg] = process.argv.slice(2);
if (!["list", "approve", "deny", "forget"].includes(action) || (action !== "list" && !arg)) {
  console.error("Usage: node setup/pair.mjs [list | approve <code> | deny <code> | forget <origin>]");
  process.exit(2);
}
const token = fs.readFileSync(path.join(DIR, "token"), "utf8").trim();
const params = action === "forget" ? { action, origin: arg } : { action, code: arg };

const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
const fail = (m) => { console.error(m); process.exit(1); };
setTimeout(() => fail("The bridge didn't answer."), 5000);
sock.on("error", () => fail(`The bridge isn't running on 127.0.0.1:${PORT}.`));
sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token })));
sock.on("message", (raw) => {
  const m = JSON.parse(raw);
  if (m.type === "welcome") return sock.send(JSON.stringify({ id: 1, method: "__pairing", params }));
  if (m.id !== 1) return;
  if (m.error) fail(m.error);
  const r = m.result;
  if (action === "approve") console.log(`Approved ${r.browser} extension ${r.approved}. It connects now.`);
  else if (action === "deny") console.log(`Denied ${r.denied}.`);
  else if (action === "forget") console.log(r.forgotten ? `Removed ${r.forgotten}.` : `No approved extension ${arg}.`);
  else {
    if (r.file?.problem) console.log("Problem: " + r.file.problem + "\n");
    console.log(r.requests.length ? "Waiting for approval:" : "No extension is waiting for approval.");
    for (const q of r.requests) console.log(`  code ${q.code}  ${q.browser}  ${q.origin}  (asked ${q.waitingS}s ago)`);
    const ok = r.paired.filter((p) => p.approved !== false);
    console.log(ok.length ? "Approved:" : "No approved extensions yet.");
    for (const p of ok) console.log(`  ${p.browser}  ${p.origin}  (last paired ${p.lastPaired})`);
    const no = r.paired.filter((p) => p.approved === false);
    if (no.length) console.log("Denied (asking again gives a new code):");
    for (const p of no) console.log(`  ${p.browser}  ${p.origin}  (denied ${p.deniedAt})`);
  }
  process.exit(0);
});
