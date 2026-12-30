#!/usr/bin/env node
// Remora 1-Command Auto-Configurator (`node setup/init.mjs` or `npx remora-mcp init`).
// Detects installed MCP clients (Claude Desktop, Cursor, Antigravity, VS Code, Windsurf) and writes
// the Remora MCP server entry cleanly without touching any other servers. Supports --dry-run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const ENTRY = path.join(REPO, "server", "cli.mjs");
const DRY_RUN = process.argv.includes("--dry-run");
const USE_NPX = process.argv.includes("--npx") || /[\\/]node_modules[\\/]remora-mcp$/i.test(REPO) || /[\\/]_npx[\\/]/i.test(REPO);
const ENABLE_NATIVE = process.argv.includes("--native");
const profileIdx = process.argv.indexOf("--profile");
const PROFILE = profileIdx !== -1 ? String(process.argv[profileIdx + 1] || "").toLowerCase() : null;
const HOME = os.homedir();
const REMORA_DIR = process.env.REMORA_DIR || path.join(HOME, ".remora");
if (!DRY_RUN && (ENABLE_NATIVE || (PROFILE && ["nano", "core", "dev", "full"].includes(PROFILE)))) {
  fs.mkdirSync(REMORA_DIR, { recursive: true });
  const cfgPath = path.join(REMORA_DIR, "config.json");
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}
  if (ENABLE_NATIVE) cfg.nativeFallback = true;
  if (PROFILE && ["nano", "core", "dev", "full"].includes(PROFILE)) cfg.toolset = PROFILE;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
}
const APPDATA = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");

const CANDIDATES = process.platform === "win32"
  ? [
      { name: "Claude Desktop", file: path.join(APPDATA, "Claude", "claude_desktop_config.json"), key: "mcpServers" },
      { name: "Cursor", file: path.join(HOME, ".cursor", "mcp.json"), key: "mcpServers" },
      { name: "Antigravity", file: path.join(HOME, ".gemini", "antigravity", "mcp_config.json"), key: "mcpServers" },
      { name: "Windsurf", file: path.join(HOME, ".codeium", "windsurf", "mcp_config.json"), key: "mcpServers" },
    ]
  : process.platform === "darwin"
    ? [
        { name: "Claude Desktop", file: path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"), key: "mcpServers" },
        { name: "Cursor", file: path.join(HOME, ".cursor", "mcp.json"), key: "mcpServers" },
        { name: "Antigravity", file: path.join(HOME, ".gemini", "antigravity", "mcp_config.json"), key: "mcpServers" },
      ]
    : [
        { name: "Cursor", file: path.join(HOME, ".cursor", "mcp.json"), key: "mcpServers" },
        { name: "Antigravity", file: path.join(HOME, ".gemini", "antigravity", "mcp_config.json"), key: "mcpServers" },
      ];

const serverEntry = USE_NPX
  ? { command: "npx", args: ["-y", "remora-mcp@latest"] }
  : { command: "node", args: [ENTRY] };
const report = [];

for (const c of CANDIDATES) {
  const dirExists = fs.existsSync(path.dirname(c.file));
  if (!dirExists) {
    report.push({ client: c.name, status: "not_installed", file: c.file });
    continue;
  }
  let data = {};
  if (fs.existsSync(c.file)) {
    try { data = JSON.parse(fs.readFileSync(c.file, "utf8")); }
    catch { report.push({ client: c.name, status: "invalid_json", file: c.file }); continue; }
  }
  if (!data[c.key] || typeof data[c.key] !== "object") data[c.key] = {};
  const existed = !!data[c.key].remora;
  data[c.key].remora = serverEntry;
  if (!DRY_RUN) {
    fs.writeFileSync(c.file, JSON.stringify(data, null, 2) + "\n");
  }
  report.push({ client: c.name, status: DRY_RUN ? (existed ? "would_update" : "would_add") : (existed ? "updated" : "added"), file: c.file });
}

const version = JSON.parse(fs.readFileSync(path.join(REPO, "server", "package.json"), "utf8")).version;
console.log(JSON.stringify({
  ok: true,
  version,
  dryRun: DRY_RUN,
  mode: USE_NPX ? "npx" : "local",
  entry: serverEntry,
  clients: report,
  claudeCodeCmd: USE_NPX
    ? "claude mcp add remora --scope user -- npx -y remora-mcp@latest"
    : `claude mcp add remora --scope user -- node "${ENTRY}"`,
  ...(process.platform === "darwin" ? {
    safariAppCmd: `node "${path.join(REPO, "build", "safari-xcode.mjs")}" --build`,
    launchAgentCmd: USE_NPX ? "npx -y remora-mcp@latest daemon install-startup" : `node "${path.join(REPO, "setup", "daemon.mjs")}" install-startup`,
  } : {}),
}, null, 2));
