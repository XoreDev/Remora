// Wave 1 Node-only checks: MCP tool annotations, daemon CLI lifecycle, and daemon log rotation.
// Runs in ~5 s with its own temp REMORA_DIR and port; never touches the user's ~/.remora.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const DAEMON_CLI = path.join(ROOT, "setup", "daemon.mjs");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "remora-wave1-"));
const PORT = 17386;

let failures = 0;
function check(name, ok, info = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`);
  if (!ok) failures++;
}

const env = { ...process.env, REMORA_DIR: DIR, REMORA_PORT: String(PORT), REMORA_LOG_MAX_BYTES: "1024" };
const runCli = (cmd) => JSON.parse(execFileSync(process.execPath, [DAEMON_CLI, cmd], { env, encoding: "utf8" }));

let client;
try {
  // 1. MCP tool annotations
  client = new Client({ name: "wave1-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "pipe" }));
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  check("every MCP tool exposes annotations", tools.length === 30 && tools.every((t) => t.annotations && typeof t.annotations.readOnlyHint === "boolean"),
    `${tools.length} tools`);
  const readTools = ["status", "read_page", "find", "get_page_text", "extract", "screenshot", "console_messages", "network", "wait", "listen"];
  check("read tools have readOnlyHint:true and destructiveHint:false",
    readTools.every((n) => byName.get(n)?.annotations?.readOnlyHint === true && byName.get(n)?.annotations?.destructiveHint === false));
  const actTools = ["tabs", "click", "type", "typing", "key", "form_input", "drag", "upload", "javascript", "page_tool", "batch", "workflow", "watch", "playbook", "chat_autopilot"];
  check("mutating tools have readOnlyHint:false and destructiveHint:true",
    actTools.every((n) => byName.get(n)?.annotations?.readOnlyHint === false && byName.get(n)?.annotations?.destructiveHint === true));
  await client.close();
  client = null;

  // 2. Daemon log rotation + setup/daemon.mjs lifecycle (start -> status -> restart -> stop)
  const logFile = path.join(DIR, "daemon.log");
  fs.writeFileSync(logFile, "x".repeat(1500) + "\n"); // > 1024 B limit
  const st0 = runCli("status");
  check("daemon status reports not running before start", st0.running === false, JSON.stringify(st0));

  const started = runCli("start");
  check("daemon start launches detached always-on hub", started.ok === true && started.started === true && Number.isInteger(started.pid), JSON.stringify(started));
  check("oversized daemon.log rotated to daemon.log.1 on startup",
    fs.existsSync(logFile + ".1") && fs.statSync(logFile + ".1").size >= 1500 && fs.statSync(logFile).size < 1024,
    `current=${fs.existsSync(logFile) ? fs.statSync(logFile).size : -1}B backup=${fs.existsSync(logFile + ".1") ? fs.statSync(logFile + ".1").size : -1}B`);

  const st1 = runCli("status");
  check("daemon status reports running, alwaysOn and log metadata",
    st1.running === true && st1.alwaysOn === true && st1.pid === started.pid && st1.log?.hasRotatedBackup === true, JSON.stringify(st1));

  const restarted = runCli("restart");
  check("daemon restart replaces old pid with a new pid",
    restarted.ok === true && restarted.stopped === started.pid && restarted.pid !== started.pid, JSON.stringify(restarted));

  const stopped = runCli("stop");
  check("daemon stop shuts the always-on bridge down cleanly", stopped.ok === true && stopped.stopped === true && stopped.pid === restarted.pid, JSON.stringify(stopped));

  const st2 = runCli("status");
  check("daemon status reports not running after stop", st2.running === false, JSON.stringify(st2));
} catch (e) {
  failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  try { await client?.close(); } catch {}
  try { execFileSync(process.execPath, [DAEMON_CLI, "stop"], { env, stdio: "ignore" }); } catch {}
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(failures ? `\n${failures} failure(s)` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}
