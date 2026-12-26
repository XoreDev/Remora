#!/usr/bin/env node
// Check for and apply Remora updates (local connector + Chrome Web Store extension).
//   node setup/update.mjs --check            inspect versions & update status (JSON)
//   node setup/update.mjs --apply-extension  check & apply staged browser extension update
//   node setup/update.mjs                    update local connector (git / release zip) + apply extension update
//   node setup/update.mjs --from <zip|url>   update local connector files from a release zip or HTTPS URL
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_DIR = path.join(ROOT, "server");
const DAEMON_SCRIPT = path.join(ROOT, "setup", "daemon.mjs");
const DIR = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
const PORT = Number(process.env.REMORA_PORT || 17345);
const WebSocket = createRequire(path.join(SERVER_DIR, "package.json"))("ws");

const args = process.argv.slice(2);
const CHECK_ONLY = args.includes("--check");
const EXT_ONLY = args.includes("--apply-extension");
const fromIdx = args.indexOf("--from");
const FROM = fromIdx >= 0 ? args[fromIdx + 1] : null;

const readLocalVersion = () => JSON.parse(fs.readFileSync(path.join(SERVER_DIR, "package.json"), "utf8")).version;

function readToken() {
  const f = path.join(DIR, "token");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : null;
}

function callHub(method, params = {}, ms = 6000) {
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

function run(cmd, argv, cwd = ROOT) {
  return execFileSync(cmd, argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitInfo() {
  if (!fs.existsSync(path.join(ROOT, ".git"))) {
    const norm = ROOT.replace(/\\/g, "/").toLowerCase();
    if (norm.includes("/_npx/") || norm.includes("/.npm/_npx/")) return { mode: "npx", remote: null, dirty: false };
    if (norm.includes("/node_modules/")) return { mode: "npm", remote: null, dirty: false };
    return { mode: "local", remote: null, dirty: false };
  }
  let remote = null, dirty = false;
  try {
    const remotes = run("git", ["remote"]).split(/\r?\n/).filter(Boolean);
    if (remotes.length) remote = run("git", ["remote", "get-url", remotes[0]]);
  } catch {}
  try { dirty = run("git", ["status", "--porcelain"]).length > 0; } catch {}
  return { mode: remote ? "git" : "git-no-remote", remote, dirty };
}

function installDeps() {
  const cmds = process.platform === "win32"
    ? [["pnpm.cmd", ["install", "--frozen-lockfile"]], ["npm.cmd", ["install", "--no-audit", "--no-fund"]]]
    : [["pnpm", ["install", "--frozen-lockfile"]], ["npm", ["install", "--no-audit", "--no-fund"]]];
  for (const [cmd, argv] of cmds) {
    try { run(cmd, argv, SERVER_DIR); return cmd; } catch {}
  }
  throw new Error("Could not install server dependencies with pnpm or npm.");
}

async function applyZipUpdate(source) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remora-update-"));
  try {
    let zipPath = source;
    if (/^https:\/\//i.test(source)) {
      const res = await fetch(source, { headers: { "User-Agent": `Remora/${readLocalVersion()}` } });
      if (!res.ok) throw new Error(`Download failed (${res.status}) from ${source}`);
      zipPath = path.join(tmp, "release.zip");
      fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
    } else if (!fs.existsSync(zipPath)) {
      throw new Error(`Release archive not found: ${zipPath}`);
    }
    const outDir = path.join(tmp, "extracted");
    fs.mkdirSync(outDir, { recursive: true });
    if (process.platform === "win32") {
      run("powershell.exe", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`], tmp);
    } else {
      run("unzip", ["-oq", zipPath, "-d", outDir], tmp);
    }
    const srcRoot = fs.existsSync(path.join(outDir, "remora", "server", "package.json"))
      ? path.join(outDir, "remora")
      : outDir;
    if (!fs.existsSync(path.join(srcRoot, "server", "package.json"))) {
      throw new Error("Archive does not look like a Remora release (missing server/package.json).");
    }
    let extensionCopied = false;
    for (const rel of ["extension", "server", "setup", "build", "docs", "README.md", "SETUP.md", "CHANGELOG.md", "PRIVACY.md"]) {
      const from = path.join(srcRoot, rel);
      if (!fs.existsSync(from)) continue;
      if (rel === "extension") extensionCopied = true;
      fs.cpSync(from, path.join(ROOT, rel), {
        recursive: true,
        force: true,
        filter: (p) => path.basename(p) !== "node_modules",
      });
    }
    const installer = installDeps();
    return { updatedFrom: source, installer, extensionCopied };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function resolveGitHubZip(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": `Remora/${readLocalVersion()}` },
  });
  if (!res.ok) throw new Error(`GitHub release lookup failed (${res.status}) for ${repo}`);
  const rel = await res.json();
  const asset = (rel.assets || []).find((a) => /^remora-[\d.]+\.zip$/i.test(a.name || ""));
  if (!asset?.browser_download_url) throw new Error(`No remora-<version>.zip asset found in latest release of ${repo}`);
  return asset.browser_download_url;
}

const beforeVersion = readLocalVersion();
const st = await callHub("__status");
const status = st.ok ? st.result : null;
const git = gitInfo();

if (CHECK_ONLY) {
  const extCheck = status?.extensionConnected ? await callHub("__check_update") : null;
  console.log(JSON.stringify({
    ok: true,
    localVersion: beforeVersion,
    bridgeRunning: !!status,
    bridgeVersion: status?.bridgeVersion ?? null,
    extensionConnected: !!status?.extensionConnected,
    extensionVersion: status?.extension?.version ?? null,
    pendingUpdate: status?.extension?.pendingUpdate ?? extCheck?.result?.pendingUpdate ?? null,
    extensionCheck: extCheck?.ok ? extCheck.result : null,
    update: status?.update ?? null,
    install: git,
  }, null, 2));
  process.exit(0);
}

const actions = [];

if (EXT_ONLY) {
  if (!status?.extensionConnected) {
    console.log(JSON.stringify({ ok: false, error: "Remora extension is not connected." }, null, 2));
    process.exit(1);
  }
  const chk = await callHub("__check_update");
  actions.push({ step: "check_extension", ...(chk.ok ? chk.result : { error: chk.error || chk.reason }) });
  if (chk.ok && (chk.result.pendingUpdate || chk.result.status === "update_available")) {
    const app = await callHub("__apply_update");
    actions.push({ step: "apply_extension", ...(app.ok ? app.result : { error: app.error || app.reason }) });
  }
  console.log(JSON.stringify({ ok: true, localVersion: beforeVersion, actions }, null, 2));
  process.exit(0);
}

// 1. Update local connector code (explicit --from zip/URL, git remote, npm/npx guidance, or GitHub release zip)
let extensionFilesUpdated = false;
if (FROM) {
  const res = await applyZipUpdate(FROM);
  extensionFilesUpdated = !!res.extensionCopied;
  actions.push({ step: "connector_zip", ...res });
} else if (git.mode === "npx" || git.mode === "npm") {
  const cmd = git.mode === "npx" ? "npx -y remora-mcp@latest" : "npm install -g remora-mcp@latest";
  actions.push({
    step: "connector_npm",
    mode: git.mode,
    command: cmd,
    detail: `Installed via ${git.mode}. Run "${cmd}" and restart your AI app to update the local connector.`,
  });
} else if (git.mode === "git") {
  if (git.dirty) {
    console.log(JSON.stringify({
      ok: false,
      error: "Local Remora repository has uncommitted changes; commit or stash them before running git pull, or pass --from <release.zip>.",
      localVersion: beforeVersion,
    }, null, 2));
    process.exit(1);
  }
  const beforePkg = fs.readFileSync(path.join(SERVER_DIR, "package.json"), "utf8");
  const beforeExt = fs.existsSync(path.join(ROOT, "extension", "manifest.json"))
    ? fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8") : "";
  run("git", ["pull", "--ff-only"]);
  const afterPkg = fs.readFileSync(path.join(SERVER_DIR, "package.json"), "utf8");
  const afterExt = fs.existsSync(path.join(ROOT, "extension", "manifest.json"))
    ? fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8") : "";
  extensionFilesUpdated = beforeExt !== afterExt;
  const installedWith = beforePkg !== afterPkg ? installDeps() : null;
  actions.push({ step: "git_pull", installedWith, extensionFilesUpdated });
} else if (process.env.REMORA_UPDATE_REPO || git.mode === "local") {
  const url = await resolveGitHubZip(process.env.REMORA_UPDATE_REPO || "XoreDev/Remora");
  const res = await applyZipUpdate(url);
  extensionFilesUpdated = !!res.extensionCopied;
  actions.push({ step: "connector_github_release", ...res });
} else {
  actions.push({
    step: "connector_skipped",
    detail: "No git remote or --from release archive configured; only checking/applying browser extension update.",
  });
}

// 2. Restart always-on daemon if running so updated server code takes over port 17345
if (status?.hub?.alwaysOn) {
  try {
    const out = run(process.execPath, [DAEMON_SCRIPT, "restart"]);
    actions.push({ step: "restart_daemon", output: out });
  } catch (e) {
    actions.push({ step: "restart_daemon", error: e.message });
  }
} else if (status) {
  actions.push({
    step: "restart_note",
    detail: "Port is held by the active AI session; restart your AI app (or reconnect MCP) if the local connector version changed.",
  });
}

// 3. Apply staged Chrome Web Store update if one is waiting, or reload a manual unpacked extension after file updates
if (status?.extensionConnected) {
  const chk = await callHub("__check_update");
  if (chk.ok && (chk.result.pendingUpdate || chk.result.status === "update_available")) {
    const app = await callHub("__apply_update");
    actions.push({ step: "apply_extension", ...(app.ok ? app.result : { error: app.error || app.reason }) });
  } else if (chk.ok && chk.result.status === "manual_install" && extensionFilesUpdated) {
    const rel = await callHub("__reload");
    actions.push({ step: "reload_manual_extension", ...(rel.ok ? { result: rel.result } : { error: rel.error || rel.reason }) });
  } else if (chk.ok) {
    actions.push({ step: "check_extension", ...chk.result });
  }
}

const afterVersion = readLocalVersion();
console.log(JSON.stringify({
  ok: true,
  beforeVersion,
  afterVersion,
  changed: beforeVersion !== afterVersion,
  actions,
}, null, 2));
