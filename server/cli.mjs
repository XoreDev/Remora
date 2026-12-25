#!/usr/bin/env node
// Remora Dual Entrypoint (MCP server + standalone CLI):
//   npx remora-mcp              -> starts MCP stdio server (default when invoked with no subcommand)
//   remora init [--dry-run]     -> auto-configures Claude, Antigravity, Cursor, Codex, VS Code
//   remora status|tabs|read|find|click|type|extract|listen|workflow|check|daemon|pair ...
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const CLI_VERSION = JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8")).version;
const argv = process.argv.slice(2);
const cmd = argv[0];

// Help flag must be checked before the generic "-" server-flag pass-through.
if (cmd === "help" || cmd === "-h" || cmd === "--help") {
  console.log(`Remora CLI (v${CLI_VERSION})
Usage:
  remora-mcp                     Start MCP stdio server
  remora init [--dry-run]        Auto-configure AI clients (Claude, Cursor, Antigravity, Codex, VS Code)
  remora status                  Show bridge, connected browsers & audio STT state
  remora tabs [query]            List tabs (capped compact output)
  remora read [--tab N]          Compact [N] refs of active/target tab
  remora find <query> [--tab N]  Search elements across the page
  remora extract <kind>          Extract products|table|article|chat|links|forms|pdf
  remora click <target>          Click element by target name or ref
  remora type <target> <text>    Type text (--submit to press Enter)
  remora listen [mode]           Listen: auto|voice_note|captions|tab|live
  remora check | daemon | pair | update | install-audio`);
  process.exit(0);
} else if (!cmd || cmd.startsWith("-")) {
  await import("./index.mjs");
} else if (cmd === "init") {
  const r = spawnSync(process.execPath, [path.join(REPO, "setup", "init.mjs"), ...argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 0);
} else if (cmd === "check") {
  const r = spawnSync(process.execPath, [path.join(REPO, "setup", "check.mjs"), ...argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 0);
} else if (cmd === "daemon") {
  const r = spawnSync(process.execPath, [path.join(REPO, "setup", "daemon.mjs"), ...argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 0);
} else if (cmd === "pair") {
  const r = spawnSync(process.execPath, [path.join(REPO, "setup", "pair.mjs"), ...argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 0);
} else if (cmd === "update") {
  const r = spawnSync(process.execPath, [path.join(REPO, "setup", "update.mjs"), ...argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 0);
} else if (cmd === "install-audio") {
  const r = spawnSync(process.execPath, [path.join(REPO, "setup", "install-audio.mjs"), ...argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 0);
} else {
  // Direct bridge RPC command over ws://127.0.0.1:PORT (zero MCP overhead).
  const dir = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
  const port = Number(process.env.REMORA_PORT || 17345);
  const tokenFile = path.join(dir, "token");
  if (!fs.existsSync(tokenFile)) {
    console.error(`Remora token not found at ${tokenFile}. Start the bridge first: remora daemon start`);
    process.exit(1);
  }
  const token = fs.readFileSync(tokenFile, "utf8").trim();

  const args = argv.slice(1);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const hasFlag = (name) => args.includes(name);
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (!["--submit", "--clear", "--all", "--diff", "--annotate"].includes(args[i])) i++;
      continue;
    }
    pos.push(args[i]);
  }
  const baseSel = {};
  if (flag("--tab")) baseSel.tabId = Number(flag("--tab"));
  if (flag("--browser")) baseSel.browser = flag("--browser");

  let method = cmd;
  let params = { ...baseSel };
  if (cmd === "status") { method = "__status"; params = {}; }
  else if (cmd === "tabs") { method = "tabs"; params = { action: "list", ...(pos[0] ? { query: pos[0] } : {}), ...(hasFlag("--all") ? { limit: 0 } : {}), ...baseSel }; }
  else if (cmd === "read") { method = "read_page"; params = { ...(hasFlag("--diff") ? { diff: true } : {}), ...(hasFlag("--all") ? { scope: "page" } : {}), ...baseSel }; }
  else if (cmd === "find") { method = "find"; params = { query: pos.join(" "), ...baseSel }; }
  else if (cmd === "extract") { method = "extract"; params = { kind: pos[0] || "article", ...baseSel }; }
  else if (cmd === "click") {
    const t = pos.join(" ");
    method = "click";
    params = /^\d+$/.test(t) ? { ref: t, ...baseSel } : { target: t, ...baseSel };
  } else if (cmd === "type") {
    const t = pos[0] || "";
    const text = pos.slice(1).join(" ");
    method = "type";
    params = { ...(/^\d+$/.test(t) ? { ref: t } : { target: t }), text, submit: hasFlag("--submit"), clear: hasFlag("--clear"), ...baseSel };
  } else if (cmd === "listen") {
    method = "listen";
    params = { mode: pos[0] || "auto", ...baseSel };
  }

  const sock = new WebSocket(`ws://127.0.0.1:${port}`);
  const fail = (m) => { console.error(m); process.exit(1); };
  const timer = setTimeout(() => fail("Timed out waiting for Remora bridge"), 30_000);
  sock.on("error", () => fail(`Remora bridge isn't running on 127.0.0.1:${port}. Start it with: remora daemon start`));
  sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token })));
  sock.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "welcome") return sock.send(JSON.stringify({ id: 1, method, params }));
    if (m.id === 1) {
      clearTimeout(timer);
      if (m.error) { console.error(m.error); process.exit(1); }
      console.log(typeof m.result === "string" ? m.result : JSON.stringify(m.result, null, 2));
      process.exit(0);
    }
  });
}
