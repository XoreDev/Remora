#!/usr/bin/env node
// Remora — MCP server (stdio) <-> browser extension (localhost WebSocket).
//
// The first instance binds 127.0.0.1:PORT and becomes the "hub" the extension connects to.
// Later instances (other Claude sessions) find the port taken and relay through the hub.
// Which copy holds the hub matters, since it answers the extension: newer code always takes the
// hub over, and on equal code the always-on daemon does. An outdated daemon restarts itself.
// All logging goes to stderr: stdout is the MCP channel.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pairingStore } from "./pairing.mjs";
import { createAudioEngine } from "./audio.mjs";
import { createChatAutopilot } from "./chat-loop.mjs";
import { createWorkflowEngine } from "./workflows.mjs";
import { extractPdfText } from "./pdf.mjs";
import { getNative } from "./native.mjs";
import { createAgentRunner } from "./agent-runner.mjs";
import { createWatcherEngine } from "./watchers.mjs";
import { createPlaybookEngine } from "./playbooks.mjs";

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF), "..");
const UPDATE_SCRIPT = path.join(REPO_ROOT, "setup", "update.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(SELF), "package.json"), "utf8")).version;
// Code stamp: this file's modification time, which changes with every install or update.
// Settings come from REMORA_*; the old OPERA_BRIDGE_* names (before the rename) still work.
const env = (name) => process.env[`REMORA_${name}`] || process.env[`OPERA_BRIDGE_${name}`];
const SERVER_VERSION = env("VERSION") || PKG_VERSION;
function detectInstallKind() {
  if (fs.existsSync(path.join(REPO_ROOT, ".git"))) return "git";
  const norm = REPO_ROOT.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/_npx/") || norm.includes("/.npm/_npx/")) return "npx";
  if (norm.includes("/node_modules/")) return "npm";
  return "local";
}
const INSTALL_KIND = env("INSTALL_KIND") || detectInstallKind();
function connectorUpdateCommand() {
  if (INSTALL_KIND === "npx") return "npx -y remora-mcp@latest init";
  if (INSTALL_KIND === "npm") return "npm install -g remora-mcp@latest";
  return `node "${UPDATE_SCRIPT}"`;
}
const isSemver = (v) => /^v?\d+(?:\.\d+)+/i.test(String(v || "").trim());
const cmpVer = (a, b) => {
  const pa = String(a || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
};
const STAMP = Number(env("STAMP")) || Math.floor(fs.statSync(SELF).mtimeMs);
const IS_DAEMON = process.argv.includes("--daemon");
// This MCP session's id, sent with every call (as __owner) so the extension can tell sessions apart: each
// AI session owns the tabs it opened. It's a label, not a secret: every client already holds the full token.
const CLIENT_ID = crypto.randomBytes(4).toString("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Should bridge `a` hold the hub rather than bridge `b`?
const outranks = (a, b) => (a.stamp !== b.stamp ? a.stamp > b.stamp : a.daemon && !b.daemon);

const PORT = Number(env("PORT") || 17345);
const CALL_TIMEOUT_MS = Number(env("CALL_TIMEOUT_MS")) || 60_000; // env: tests only

// When a call is cut off after it was sent (timeout, the extension or hub connection dropped), a read can be
// called again, but an action may already have happened: say so instead of implying it didn't.
const READS = new Set(["readiness", "read_page", "find", "get_page_text", "console_messages", "network", "wait", "listen", "extract", "__status", "__pairing"]);
const readOnly = (method, params = {}) =>
  READS.has(method) || (method === "screenshot" && !params.focus) || (method === "tabs" && (params.action ?? "list") === "list");
const UNKNOWN = "outcome unknown";
const interrupted = (method, params, why) => readOnly(method, params)
  ? { error: `${method} ${why}. It only reads, so nothing on the page changed; it's safe to call again.` }
  : { error: `${method}: ${UNKNOWN}. ${why[0].toUpperCase() + why.slice(1)}, and the call had already been sent, so it may or may ` +
      `not have happened. Check the page (read_page, find or screenshot) before trying again.`, unknown: true };
// How long a call may take: the usual limit plus whatever it was asked to wait.
const callLimitMs = (method, params = {}) => {
  const waitS = method === "wait" ? Number(params.timeout ?? params.seconds ?? 10)
    : method === "type" ? Number(params.waitReply || 0)
    : method === "ask_user" ? Number(params.timeoutSec || 300)
    : method === "listen" ? Number(params.duration || 15) + 20 : 0;
  return CALL_TIMEOUT_MS + Math.min(Math.max(waitS || 0, 0), 600) * 1000;
};
const DIR = env("DIR") || path.join(os.homedir(), ".remora");
// Before the rename the keys lived in ~/.opera-bridge. Copy them over once so an extension that's
// already paired keeps working; the old folder is left as it was.
if (!env("DIR")) {
  const OLD_DIR = path.join(os.homedir(), ".opera-bridge");
  if (!fs.existsSync(DIR) && fs.existsSync(OLD_DIR)) {
    fs.mkdirSync(DIR, { recursive: true });
    for (const f of ["token", "extension-token", "paired.json"]) {
      const from = path.join(OLD_DIR, f);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(DIR, f));
    }
  }
}
const PAIRED_FILE = path.join(DIR, "paired.json");
const EXTENSION_ORIGIN = /^(chrome|opera|moz|safari-web)-extension:\/\/[^/]+$/;

// MCP Toolset Profile resolved early so --daemon __status can read it safely.
function resolveToolsetProfile() {
  let prof = (env("TOOLSET") || "").toLowerCase();
  if (!prof) {
    try { prof = String(JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).toolset || "").toLowerCase(); } catch {}
  }
  return prof === "nano" || prof === "core" || prof === "dev" ? prof : "full";
}
const TOOLSET_PROFILE = resolveToolsetProfile();

const log = (...a) => console.error("[remora]", ...a);

function loadSecret(name) {
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(24).toString("hex"), { mode: 0o600 });
  return fs.readFileSync(file, "utf8").trim();
}
// Full-control token: for MCP clients (AI tools). Also still accepted from extensions pasted by hand.
const TOKEN = loadSecret("token");
// Extension-only key, handed out by the popup's "Get token" button. It can only take the browser role
// (receive commands), never send commands, so another extension that obtained it couldn't drive the browser.
const EXT_TOKEN = loadSecret("extension-token");

const CLI_BRIDGE_CMD = process.argv.includes("--reload-extension") ? "__reload"
  : process.argv.includes("--check-update") ? "__check_update"
  : process.argv.includes("--apply-update") ? "__apply_update"
  : null;
if (CLI_BRIDGE_CMD) {
  const { WebSocket: WS } = await import("ws");
  const sock = new WS(`ws://127.0.0.1:${PORT}`);
  const fail = (m) => { console.error(m); process.exit(1); };
  setTimeout(() => fail("no answer from the bridge"), 10_000);
  sock.on("error", () => fail("the bridge isn't running"));
  sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token: loadSecret("token") })));
  sock.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "welcome") return sock.send(JSON.stringify({ id: 1, method: CLI_BRIDGE_CMD }));
    if (m.id === 1) {
      const out = m.error ?? m.result;
      console.log(typeof out === "string" ? out : JSON.stringify(out));
      process.exit(m.error ? 1 : 0);
    }
  });
  await new Promise(() => {});
}

if (process.argv.includes("--print-token")) {
  process.stdout.write(TOKEN + "\n");
  process.exit(0);
}

function same(t, secret) {
  if (typeof t !== "string") return false;
  const a = Buffer.from(t), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const tokenOk = (t) => same(t, TOKEN);
// The extension key only works from an extension origin the user approved. (The full token, pasted by
// hand into the popup's settings, works from anywhere: pasting it is the user's own approval.)
const extensionOk = (t, origin) => same(t, TOKEN) || (same(t, EXT_TOKEN) && approved(origin));

// paired.json: the extensions the user approved (states and atomic writes: pairing.mjs).
const pairs = pairingStore(PAIRED_FILE);
const approved = (origin) => pairs.approved(origin);
const pairedList = () => pairs.read().list;

// ---------------------------------------------------------------- demo page
// setup/check.mjs opens this in a background tab and clicks and reads it, so the check proves the whole path
// without visiting a personal site. Static: no data, no scripts from elsewhere, nothing it can reach.
const DEMO_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Remora check</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{font:16px system-ui,sans-serif;margin:2rem;color:#1b1b1f;background:#fafafa}
@media (prefers-color-scheme:dark){body{color:#e8e8ec;background:#17171a}}
button{font:inherit;padding:.5rem 1rem}#out{margin-top:1rem}</style></head><body>
<h1>Remora check</h1><p>Remora's setup check opened this tab to click and read it. It closes by itself.</p>
<button id="press">Press me</button><p id="out" role="status">Not pressed yet</p>
<script>
const n = new URLSearchParams(location.search).get("n") || "";
document.getElementById("press").onclick = () => { document.getElementById("out").textContent = "Pressed " + n; };
</script></body></html>`;
function serveHttp(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/demo") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    });
    return res.end(DEMO_HTML);
  }
  res.writeHead(404);
  res.end();
}

// ---------------------------------------------------------------- bridge
class Bridge {
  mode = "starting"; // "hub" | "relay"
  ext = null; // hub: default active extension socket
  extInfo = null;
  browsers = new Map(); // origin/key -> { sock, info, origin, label } for simultaneous multi-browser pool
  hubSock = null; // relay: socket to hub
  nextId = 1;
  // id -> one call sent to the extension (or, on a relay, to the hub): { method, params, gen, timer, at } plus
  // { resolve, reject } for this process's own calls or { client, origId, owner } for a relay's. Every entry
  // ends when its deadline passes, its extension connection (gen) closes, or the relay that asked goes away.
  pending = new Map();
  extGen = 0; // counts extension connections, so an answer or a disconnect only touches calls of its own connection

  server = null;
  wss = null;
  extOrigin = null;
  relayUpdate = null;
  latestRelease = env("LATEST_VERSION") || null;
  // "Get token" from an extension that isn't approved yet: code -> { origin, browser, sock, at, timer }
  pairRequests = new Map();

  // Non-blocking release check for the local connector (defaults to XoreDev/Remora unless
  // REMORA_NO_UPDATE_CHECK=1). Cached for 12 h in ~/.remora/update-check.json; never blocks tools.
  #refreshLatestRelease() {
    if (this.latestRelease || env("NO_UPDATE_CHECK")) return;
    const repo = env("UPDATE_REPO") ?? "XoreDev/Remora";
    if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return;
    const cacheFile = path.join(DIR, "update-check.json");
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (c?.repo === repo && Date.now() - (c.checkedAt || 0) < 12 * 3600_000) {
        if (c.version) this.latestRelease = c.version;
        return;
      }
    } catch {}
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 3000);
    fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: ac.signal,
      headers: { Accept: "application/vnd.github+json", "User-Agent": `Remora/${SERVER_VERSION}` },
    }).then((r) => (r.ok ? r.json() : null)).then((d) => {
      const ver = String(d?.tag_name || "").replace(/^v/i, "").trim() || null;
      if (ver) this.latestRelease = ver;
      try { fs.writeFileSync(cacheFile, JSON.stringify({ repo, version: ver, checkedAt: Date.now() })); } catch {}
    }).catch(() => {}).finally(() => clearTimeout(t));
  }

  // Daemon: hub only, no MCP. While another bridge holds the port, ask it to hand over (it does
  // if it's a Claude session's copy or older code) and retry every 5s, e.g. while an old copy that
  // can't hand over is still running.
  async startDaemon() {
    for (;;) {
      try {
        await this.#listen();
        this.mode = "hub";
        log(`daemon hub listening on 127.0.0.1:${PORT} (pid ${process.pid})`);
        return;
      } catch (e) {
        if (e.code !== "EADDRINUSE") throw e;
      }
      const r = await this.#takeOver();
      if (r.yielded) {
        if (await this.#listenRetry()) {
          this.mode = "hub";
          log(`daemon took over the hub on 127.0.0.1:${PORT} (pid ${process.pid})`);
          return;
        }
        continue;
      }
      if (r.hub?.daemon && r.hub.stamp >= STAMP) {
        log(`another always-on bridge (pid ${r.hub.pid}) is already running the same or newer code; exiting`);
        process.exit(0);
      }
      await sleep(5000);
    }
  }

  async start() {
    try {
      await this.#listen();
      this.mode = "hub";
      log(`hub listening on 127.0.0.1:${PORT}`);
      return;
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
    }
    // A newer copy (e.g. after an update) takes the hub from an older one.
    if ((await this.#takeOver()).yielded && await this.#listenRetry()) {
      this.mode = "hub";
      log(`took over the hub from an older bridge on 127.0.0.1:${PORT}`);
      return;
    }
    this.mode = "relay";
    log(`port ${PORT} in use, relaying through existing hub`);
    this.#connectHub();
  }

  // Ask the current hub to step down. It does only if this process outranks it.
  #takeOver() {
    return new Promise((resolve) => {
      let settled = false;
      const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.close(); } catch {}
        resolve(v);
      };
      const timer = setTimeout(() => done({ yielded: false }), 3000);
      sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
      sock.on("message", (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.type === "welcome") {
          return sock.send(JSON.stringify({ id: 1, method: "__yield", params: { stamp: STAMP, daemon: IS_DAEMON, pid: process.pid } }));
        }
        // Copies from before handover existed don't know __yield and answer with an error.
        if (msg.id === 1) done({ yielded: msg.result?.yielded === true, hub: msg.result?.hub });
      });
      sock.on("error", () => done({ yielded: false }));
      sock.on("close", () => done({ yielded: false }));
    });
  }

  async #listenRetry(ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
      try { await this.#listen(); return true; } catch (e) {
        if (e.code !== "EADDRINUSE" || Date.now() > end) return false;
        await sleep(100);
      }
    }
  }

  #stepDown(them) {
    log(`handing the hub to ${them.stamp > STAMP ? "newer code" : "the always-on bridge"} (pid ${them.pid})`);
    for (const c of this.wss.clients) c.terminate(); // the extension and relays reconnect to the new hub
    this.wss.close();
    this.server.close();
    this.wss = this.server = null;
    this.ext = null;
    this.#failWhere(() => true, "the bridge hub moved to a newer process");
    if (IS_DAEMON) {
      // An always-on bridge only steps down for newer code: start again on it.
      const child = spawn(process.execPath, [SELF, "--daemon"], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      log(`always-on bridge restarting on the new code as pid ${child.pid}`);
      setTimeout(() => process.exit(0), 200);
      return;
    }
    this.mode = "relay";
    setTimeout(() => this.#connectHub(), 500);
  }

  #listen() {
    return new Promise((resolve, reject) => {
      const server = http.createServer(serveHttp);
      server.once("error", reject);
      server.listen(PORT, "127.0.0.1", () => {
        server.off("error", reject);
        this.server = server;
        const wss = new WebSocketServer({
          server,
          maxPayload: 64 * 1024 * 1024,
          // Web pages can reach localhost too: only accept extensions or origin-less (node) clients.
          verifyClient: ({ origin }) => {
            const ok = !origin || EXTENSION_ORIGIN.test(origin);
            if (!ok) log(`refused connection from origin ${origin}`);
            return ok;
          },
        });
        this.wss = wss;
        wss.on("connection", (sock, req) => this.#onConnection(sock, req.headers.origin));
        resolve();
      });
    });
  }

  #onConnection(sock, origin) {
    let role = null;
    const helloTimer = setTimeout(() => sock.close(4000, "hello timeout"), 5000);
    sock.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!role) {
        // "Get token" button: only a browser extension can ask (browsers always send the Origin header,
        // and web pages were already refused above). It gets the extension-only key.
        if (msg.type === "pair") {
          clearTimeout(helloTimer);
          if (!origin || !EXTENSION_ORIGIN.test(origin)) {
            log(`refused pairing from ${origin || "a program with no origin"}`);
            return sock.close(4004, "pairing is only for browser extensions");
          }
          const browser = String(msg.browser || "unknown").slice(0, 40);
          // Every extension the user hasn't approved yet waits for their approval, the very first one too:
          // any extension in the browser can ask, and only the user can tell Remora's popup from another's.
          const file = pairs.status();
          if (file.state === "corrupt") {
            log(`refused pairing from ${origin}: ${file.problem}`);
            return sock.close(4008, "pairing list damaged");
          }
          if (approved(origin)) return this.#grantPairing(sock, origin, browser);
          return this.#askApproval(sock, origin, browser);
        }
        if (msg.type !== "hello") {
          log(`refused ${origin || "connection"}: expected hello or pair, got ${String(msg.type).slice(0, 20)}`);
          return sock.close(4001, "bad token");
        }
        role = msg.role;
        const ok = role === "extension" ? extensionOk(msg.token, origin) : tokenOk(msg.token);
        if (!ok) {
          const file = role === "extension" ? pairs.status() : {};
          log(`refused ${role} ${origin || ""}: ${file.problem || "wrong token"}`);
          return sock.close(4001, "bad token");
        }
        clearTimeout(helloTimer);
        if (role === "extension") {
          const browserKey = origin || "default";
          const ua = String(msg.userAgent || "");
          const label = /OPR\//i.test(ua) ? "opera" : /Edg\//i.test(ua) ? "edge" : /Brave/i.test(ua) ? "brave"
            : msg.browser === "firefox" ? "firefox" : msg.browser === "safari" ? "safari" : "chrome";
          // Multi-browser pool (Chrome + Opera GX + Firefox simultaneously) is opt-in via REMORA_MULTI_BROWSER=1
          // or ~/.remora/config.json {"multiBrowser":true}; default single-browser mode preserves strict 4002 takeover.
          let multi = env("MULTI_BROWSER") === "1";
          if (!multi) {
            try { multi = !!JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).multiBrowser; } catch {}
          }
          if (multi) {
            const prevSlot = this.browsers.get(browserKey);
            if (prevSlot && prevSlot.sock !== sock) prevSlot.sock.close(4002, "replaced by new connection");
          } else {
            for (const slot of this.browsers.values()) {
              if (slot.sock !== sock) slot.sock.close(4002, "replaced by new connection");
            }
            this.browsers.clear();
          }
          sock.gen = ++this.extGen;
          sock.browserKey = browserKey;
          const info = {
            version: msg.version, storeInstall: msg.storeInstall !== false, browser: msg.browser || "chromium", label, drivers: msg.drivers || ["cdp", "dom"],
            userAgent: msg.userAgent, connectedAt: new Date().toISOString(),
            pendingUpdate: msg.pendingUpdate || null, justUpdated: msg.justUpdated || null,
          };
          this.browsers.set(browserKey, { sock, info, origin: origin || null, label });
          this.ext = sock;
          this.extOrigin = origin || null;
          this.extInfo = info;
          log("extension connected", msg.version || "", `(${label})`);
        } else if (role !== "client") return sock.close(4003, "unknown role");
        this.#refreshLatestRelease();
        const welcome = { type: "welcome", mode: "hub", bridgeVersion: SERVER_VERSION };
        if (role === "client") welcome.update = this.#updateInfo();
        sock.send(JSON.stringify(welcome));
        return;
      }
      if (msg.type === "ping") return sock.send(JSON.stringify({ type: "pong" }));
      if (role === "extension" && msg.type === "state") {
        // The user pressed Pause or Resume in the popup (sent again on every new connection).
        const slot = this.browsers.get(sock.browserKey);
        const info = slot?.sock === sock ? slot.info : (this.ext === sock ? this.extInfo : null);
        if (info) {
          if (!!msg.paused !== !!info.paused) log(msg.paused ? "paused by the user" : "resumed by the user");
          info.paused = !!msg.paused;
          if (info.paused) {
            autopilot.stopAll("paused by user");
            agentRunner.stopAll("Paused by user (Alt+Shift+P).");
          }
          const was = info.share?.tabId, now = msg.share?.tabId;
          if (was !== now) log(now ? `the user shares only tab ${now} (${msg.share.host}), read-only` : "sharing ended");
          info.share = msg.share || null;
          if ("actionShield" in msg) info.actionShield = !!msg.actionShield;
          if ("nativeFallback" in msg) {
            const nextVal = !!msg.nativeFallback;
            if (info.nativeFallback !== undefined && info.nativeFallback !== nextVal) {
              writeConfigKey("nativeFallback", nextVal);
            }
            info.nativeFallback = nextVal;
          }
          if ("pendingUpdate" in msg) info.pendingUpdate = msg.pendingUpdate || null;
          if ("justUpdated" in msg) info.justUpdated = msg.justUpdated || null;
        }
        return;
      }
      if (role === "extension" && msg.type === "autopilot_stop") {
        if (msg.tabId != null) autopilot.stop(msg.tabId);
        else autopilot.stopAll("stopped from popup");
        return;
      }
      if (role === "extension" && msg.type === "workflow_save") {
        try {
          workflowEngine.save({ name: msg.name, description: msg.description || "", steps: msg.steps || [] });
          log(`saved recorded workflow "${msg.name}" (${(msg.steps || []).length} steps)`);
        } catch (e) {
          log("workflow_save error:", e.message);
        }
        return;
      }
      if (role === "extension" && msg.type === "sp_rpc") {
        const reply = (payload) => {
          if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "sp_reply", id: msg.id, ...payload }));
        };
        (async () => {
          try {
            const p = msg.params || {};
            if (msg.method === "__sp_agents") return reply({ result: await agentRunner.detectAgents(!!p.force) });
            if (msg.method === "__sp_agent_warm") {
              const res = await agentRunner.warmupAgent({
                agent: p.agent || "auto",
                speed: p.speed || "fast",
                model: p.model || "",
                primeCache: p.primeCache !== false,
              });
              return reply({ result: res });
            }
            if (msg.method === "__sp_agent_status") return reply({ result: agentRunner.getWarmStatus() });
            if (msg.method === "__sp_reset") {
              agentRunner.resetSessions(p.agent || null);
              if (p.rewarm !== false) {
                agentRunner.warmupAgent({ agent: p.agent || "auto", speed: p.speed || "fast", primeCache: true }).catch(() => {});
              }
              return reply({ result: { reset: true, ...agentRunner.getWarmStatus() } });
            }
            if (msg.method === "__sp_stop") return reply({ result: { stopped: p.runId ? agentRunner.stop(p.runId) : agentRunner.stopAll("Stopped by user.") } });
            if (msg.method === "__sp_stt_status") {
              if (p.warmup) audioEngine.warmup();
              return reply({ result: audioEngine.status() });
            }
            if (msg.method === "__sp_transcribe") {
              const res = await audioEngine.processAudio(
                { ok: true, engine: "mic", mime: p.mime || "audio/wav", base64: p.base64 || "" },
                { transcribe: true, saveAudio: false, language: p.language || null, fast: p.fast !== false }
              );
              return reply({
                result: {
                  ok: !!res.ok,
                  text: res.text ?? "",
                  language: res.language || null,
                  inferMs: res.inferMs ?? null,
                  peakDb: res.peakDb ?? null,
                  sttNote: res.sttNote || null,
                  error: res.error || null,
                },
              });
            }
            if (msg.method === "__sp_watchers") {
              if (p.action === "add") return reply({ result: watcherEngine.add(p) });
              if (p.action === "remove") return reply({ result: watcherEngine.remove(p.id) });
              if (p.action === "pause") return reply({ result: watcherEngine.setPaused(p.id, !!p.paused) });
              if (p.action === "check") return reply({ result: await runWatcherCheck(p.id) });
              return reply({ result: watcherEngine.list() });
            }
            if (msg.method === "__sp_playbook") {
              if (p.action === "save") return reply({ result: playbookEngine.save(p.domain, p) });
              if (p.action === "remove") return reply({ result: playbookEngine.remove(p.domain) });
              if (p.action === "list") return reply({ result: playbookEngine.list() });
              return reply({ result: playbookEngine.get(p.domain) });
            }
            reply({ error: `Unknown side-panel method: ${msg.method}` });
          } catch (e) {
            reply({ error: e.message || String(e) });
          }
        })();
        return;
      }
      if (role === "extension" && msg.type === "sp_run") {
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "sp_reply", id: msg.id, result: { started: true, runId: msg.runId } }));
        agentRunner.run({
          runId: msg.runId,
          agent: msg.agent || "auto",
          speed: msg.speed || "fast",
          prompt: msg.prompt || "",
          preActionNote: msg.preActionNote || "",
          tabId: msg.tabId ?? null,
          tabUrl: msg.tabUrl || "",
          tabTitle: msg.tabTitle || "",
          pageContext: msg.pageContext || "",
          pickedElement: msg.pickedElement || null,
          onEvent: (event) => {
            if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "sp_event", event }));
          },
        }).catch(() => {});
        return;
      }
      if (role === "extension") this.#onExtResponse(msg, sock.gen);
      else this.#onClientRequest(sock, msg);
    });
    sock.on("close", () => {
      clearTimeout(helloTimer);
      if (role === "extension" && sock.gen) {
        const slot = this.browsers.get(sock.browserKey);
        if (slot?.sock === sock) this.browsers.delete(sock.browserKey);
        const current = this.ext === sock;
        if (current) {
          const next = [...this.browsers.values()].pop() || null;
          this.ext = next?.sock || null;
          this.extInfo = next?.info || null;
          this.extOrigin = next?.origin || null;
          log("extension disconnected");
        }
        // A replaced connection's calls end too: the new connection never answers them.
        this.#failWhere((p) => p.gen === sock.gen,
          current ? "the browser extension disconnected" : "the browser extension reconnected (a new connection replaced the old one)");
      }
      if (role === "client") {
        // The relay that asked is gone: nobody is left to tell. The extension may still be running the call.
        for (const [id, p] of this.pending) {
          if (p.client !== sock) continue;
          this.#drop(id, p);
          log(`relay client left while ${p.method} (call ${id}) was running; its answer will be dropped`);
        }
      }
    });
    sock.on("error", () => {});
  }

  #grantPairing(sock, origin, browser) {
    pairs.approve(origin, browser);
    log(`paired extension ${origin} (${browser})`);
    sock.send(JSON.stringify({ type: "paired", token: EXT_TOKEN }));
    sock.close(1000, "paired");
  }

  // Holds the request open until the user approves its code (setup/pair.mjs, or the agent after the user
  // confirms the code in the popup). The popup shows the same code, so the user can tell it's theirs.
  #askApproval(sock, origin, browser) {
    for (const [code, r] of this.pairRequests) if (r.origin === origin) this.#endRequest(code, 4007, "replaced by a newer request");
    let code;
    do code = String(crypto.randomInt(100000, 1000000)); while (this.pairRequests.has(code));
    const send = () => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ type: "pending", code }));
    // Resent every 15 s: keeps the browser's background script awake while it waits.
    const timer = setInterval(send, 15_000);
    const expire = setTimeout(() => this.#endRequest(code, 4006, "not approved in time"), 10 * 60_000);
    this.pairRequests.set(code, { origin, browser, sock, at: Date.now(), timer, expire });
    sock.on("close", () => this.#endRequest(code));
    send();
    log(`extension ${origin} (${browser}) asks to pair; approve with: node setup/pair.mjs approve ${code}`);
  }

  #endRequest(code, closeCode, reason) {
    const r = this.pairRequests.get(code);
    if (!r) return null;
    this.pairRequests.delete(code);
    clearInterval(r.timer);
    clearTimeout(r.expire);
    if (closeCode && r.sock.readyState === WebSocket.OPEN) r.sock.close(closeCode, reason);
    return r;
  }

  #pairing({ action = "list", code, origin } = {}) {
    if (action === "approve" || action === "deny") {
      const r = this.pairRequests.get(String(code ?? ""));
      if (!r) throw new Error(`No pairing request with code ${code}. Press Get token in the extension again; codes expire after 10 minutes.`);
      if (action === "deny") {
        pairs.deny(r.origin, r.browser);
        this.#endRequest(String(code), 4005, "pairing denied");
        log(`denied pairing for ${r.origin}`);
        return { denied: r.origin };
      }
      this.#endRequest(String(code));
      this.#grantPairing(r.sock, r.origin, r.browser);
      return { approved: r.origin, browser: r.browser };
    }
    if (action === "forget") {
      if (!origin) throw new Error("forget needs origin");
      const n = pairs.forget(origin);
      if (this.ext && this.extOrigin === origin) this.ext.close(4001, "pairing removed");
      log(`removed pairing for ${origin}`);
      return { forgotten: n ? origin : null };
    }
    return { requests: this.#requestList(), paired: pairedList(), file: pairs.status() };
  }

  #requestList() {
    return [...this.pairRequests].map(([code, r]) => ({ code, origin: r.origin, browser: r.browser, waitingS: Math.round((Date.now() - r.at) / 1000) }));
  }

  #settle(p, msg) {
    clearTimeout(p.timer);
    if (p.client) {
      if (p.client.readyState === WebSocket.OPEN) {
        p.client.send(JSON.stringify({ ...msg, id: p.origId, update: this.#updateInfo() }));
      }
    } else msg.error != null ? p.reject(Object.assign(new Error(msg.error), { unknown: !!msg.unknown })) : p.resolve(msg.result);
  }

  #drop(id, p) {
    clearTimeout(p.timer);
    this.pending.delete(id);
    this.lateIds.set(id, p.method);
    if (this.lateIds.size > 200) this.lateIds.delete(this.lateIds.keys().next().value);
  }
  lateIds = new Map(); // calls given up on, so a late answer is logged rather than silently lost

  // Ends every pending call matching pick(p), telling whoever asked why (and whether it may have happened).
  #failWhere(pick, why) {
    for (const [id, p] of this.pending) {
      if (!pick(p)) continue;
      this.#drop(id, p);
      this.#settle(p, interrupted(p.method, p.params, why));
    }
  }

  // Registers a call before sending it; the deadline fails it as interrupted.
  #track(id, entry, limitMs) {
    entry.at = Date.now();
    entry.timer = setTimeout(() => {
      if (this.pending.get(id) !== entry) return;
      this.#drop(id, entry);
      this.#settle(entry, interrupted(entry.method, entry.params, `timed out after ${+(limitMs / 1000).toFixed(1)} s`));
    }, limitMs);
    this.pending.set(id, entry);
  }

  #onExtResponse(msg, gen) {
    const p = this.pending.get(msg.id);
    if (!p || p.gen !== gen) {
      if (this.lateIds.has(msg.id)) log(`late answer to ${this.lateIds.get(msg.id)} (call ${msg.id}) after it was given up on; dropped`);
      return;
    }
    this.pending.delete(msg.id);
    this.#settle(p, msg);
  }

  #pickExt(browserName) {
    if (!browserName) return this.ext;
    const q = String(browserName).toLowerCase();
    for (const slot of this.browsers.values()) {
      if (slot.sock?.readyState === WebSocket.OPEN && (slot.label === q || slot.info?.browser === q || String(slot.origin || "").toLowerCase().includes(q))) {
        return slot.sock;
      }
    }
    return null;
  }

  broadcastAutopilot(summary) {
    if (this.mode !== "hub") return;
    const msg = JSON.stringify({ type: "autopilot", summary });
    for (const slot of this.browsers.values()) {
      if (slot.sock?.readyState === WebSocket.OPEN) slot.sock.send(msg);
    }
  }

  broadcastSpWarm(status) {
    if (this.mode !== "hub") return;
    const msg = JSON.stringify({ type: "sp_warm", status });
    for (const slot of this.browsers.values()) {
      if (slot.sock?.readyState === WebSocket.OPEN) slot.sock.send(msg);
    }
  }

  broadcastConfig(patch) {
    if (this.mode !== "hub") return;
    if (this.extInfo && "nativeFallback" in patch) this.extInfo.nativeFallback = !!patch.nativeFallback;
    const msg = JSON.stringify({ type: "config", ...patch });
    for (const slot of this.browsers.values()) {
      if (slot.info && "nativeFallback" in patch) slot.info.nativeFallback = !!patch.nativeFallback;
      if (slot.sock?.readyState === WebSocket.OPEN) slot.sock.send(msg);
    }
  }

  #onClientRequest(client, msg) {
    if (msg.id == null || !msg.method) return;
    if (msg.method === "__status") {
      return client.send(JSON.stringify({ id: msg.id, result: this.#localStatus(), update: this.#updateInfo() }));
    }
    if (msg.method === "__pairing") {
      try { return client.send(JSON.stringify({ id: msg.id, result: this.#pairing(msg.params) })); }
      catch (e) { return client.send(JSON.stringify({ id: msg.id, error: e.message })); }
    }
    if (msg.method === "__set_config") {
      const patch = msg.params || {};
      if ("nativeFallback" in patch) {
        writeConfigKey("nativeFallback", !!patch.nativeFallback);
        this.broadcastConfig({ nativeFallback: !!patch.nativeFallback });
      }
      return client.send(JSON.stringify({ id: msg.id, result: { ok: true, ...patch } }));
    }
    if (msg.method === "__yield") {
      const me = { stamp: STAMP, daemon: IS_DAEMON, pid: process.pid };
      const them = { stamp: Number(msg.params?.stamp) || 0, daemon: !!msg.params?.daemon, pid: msg.params?.pid };
      const yielded = outranks(them, me);
      client.send(JSON.stringify({ id: msg.id, result: { yielded, hub: me } }));
      if (yielded) setTimeout(() => this.#stepDown(them), 50);
      return;
    }
    if (msg.method === "__stop") {
      if (!IS_DAEMON) {
        return client.send(JSON.stringify({ id: msg.id, error: "Hub is an active AI session, not the always-on daemon." }));
      }
      client.send(JSON.stringify({ id: msg.id, result: { stopped: true, pid: process.pid } }));
      log("always-on bridge stopping on request");
      setTimeout(() => {
        for (const c of this.wss?.clients || []) c.terminate();
        this.wss?.close();
        this.server?.close();
        process.exit(0);
      }, 50);
      return;
    }
    const targetExt = this.#pickExt(msg.params?.browser);
    if (!targetExt || targetExt.readyState !== WebSocket.OPEN) {
      return client.send(JSON.stringify({ id: msg.id, error: msg.params?.browser ? `Browser "${msg.params.browser}" is not connected.` : NOT_CONNECTED }));
    }
    const id = this.nextId++;
    const params = msg.params || {};
    // A little past the relay's own limit, so the relay normally reports the timeout itself.
    this.#track(id, { client, origId: msg.id, owner: params.__owner || null, method: msg.method, params, gen: targetExt.gen },
      callLimitMs(msg.method, params) + 2000);
    targetExt.send(JSON.stringify({ id, method: msg.method, params }));
  }

  #updateInfo() {
    const extVer = this.ext && isSemver(this.extInfo?.version) ? this.extInfo.version : null;
    const pending = this.ext && isSemver(this.extInfo?.pendingUpdate) ? this.extInfo.pendingUpdate : null;
    const latest = isSemver(this.latestRelease) ? this.latestRelease : null;
    const isStore = this.extInfo?.storeInstall !== false;
    const updateCmd = connectorUpdateCommand();
    const restartHint = INSTALL_KIND === "npx" || INSTALL_KIND === "npm" ? " and reconnect MCP / restart the AI app" : "";
    if (!isSemver(SERVER_VERSION)) return null;
    if (pending && (!extVer || cmpVer(pending, extVer) > 0)) {
      return {
        kind: "extension_update_ready",
        availableVersion: pending,
        extensionVersion: extVer,
        bridgeVersion: SERVER_VERSION,
        command: updateCmd,
        notice: `Remora v${pending} is downloaded and ready to install (extension is v${extVer || "unknown"}, local connector is v${SERVER_VERSION}). Ask the user if they would like you to apply the update now (run: ${updateCmd}${restartHint}).`,
      };
    }
    if (extVer && cmpVer(extVer, SERVER_VERSION) > 0) {
      return {
        kind: "connector_outdated",
        availableVersion: extVer,
        extensionVersion: extVer,
        bridgeVersion: SERVER_VERSION,
        command: updateCmd,
        notice: `The Remora browser extension updated to v${extVer}, while your local connector is still v${SERVER_VERSION}. Ask the user if they would like you to update the local connector now (run: ${updateCmd}${restartHint}).`,
      };
    }
    if (extVer && cmpVer(SERVER_VERSION, extVer) > 0) {
      if (!isStore) {
        const reloadCmd = `node "${SELF}" --reload-extension`;
        return {
          kind: "extension_outdated",
          availableVersion: SERVER_VERSION,
          extensionVersion: extVer,
          bridgeVersion: SERVER_VERSION,
          storeInstall: false,
          command: reloadCmd,
          notice: `Your local Remora connector is v${SERVER_VERSION}, while the manually loaded browser extension is still v${extVer}. Make sure the extension folder is updated, then reload it (run: ${reloadCmd}).`,
        };
      }
      return {
        kind: "extension_outdated",
        availableVersion: SERVER_VERSION,
        extensionVersion: extVer,
        bridgeVersion: SERVER_VERSION,
        storeInstall: true,
        command: `node "${UPDATE_SCRIPT}" --apply-extension`,
        notice: `Your local Remora connector is v${SERVER_VERSION}, while the browser extension is still v${extVer}. Ask the user if they would like you to check for and apply the extension update (run: node "${UPDATE_SCRIPT}" --apply-extension).`,
      };
    }
    const maxLocal = extVer && cmpVer(extVer, SERVER_VERSION) > 0 ? extVer : SERVER_VERSION;
    if (latest && cmpVer(latest, maxLocal) > 0) {
      return {
        kind: "release_available",
        availableVersion: latest,
        extensionVersion: extVer,
        bridgeVersion: SERVER_VERSION,
        command: updateCmd,
        notice: `Remora v${latest} is available (currently v${maxLocal}). Ask the user if they would like you to update Remora now (run: ${updateCmd}${restartHint}).`,
      };
    }
    return null;
  }

  updateInfo() {
    return this.mode === "hub" ? this.#updateInfo() : this.relayUpdate;
  }

  #localStatus() {
    const update = this.#updateInfo();
    return {
      bridgeVersion: SERVER_VERSION,
      extensionConnected: !!this.ext, extension: this.extInfo, port: PORT, pairedExtensions: pairedList(),
      ...(this.browsers.size > 1 ? { browsers: [...this.browsers.values()].map((b) => ({ label: b.label, version: b.info?.version, browser: b.info?.browser, active: b.sock === this.ext })) } : {}),
      ...(update ? { update } : {}),
      ...(this.ext && this.extInfo?.paused ? {
        paused: true,
        pausedHelp: "The user paused Remora to do something themselves (a login, a captcha, a payment). Every call fails " +
          "until they press Resume in Remora's popup. Wait or ask them; after Resume, read the page again before acting.",
      } : {}),
      ...(this.ext && this.extInfo?.share ? {
        sharing: this.extInfo.share,
        sharingHelp: `The user shares only tab ${this.extInfo.share.tabId} (${this.extInfo.share.host}), read-only, until ` +
          `${new Date(this.extInfo.share.until).toTimeString().slice(0, 5)}. Only reads of that tab work (read_page, find, get_page_text, ` +
          "screenshot, wait; console and network if they record it). For anything else, ask the user.",
      } : {}),
      pendingCalls: [...this.pending.values()].map((p) => ({ method: p.method, runningS: Math.round((Date.now() - p.at) / 1000), ...(p.owner ? { owner: p.owner } : {}) })),
      ...(pairs.status().problem ? { pairingProblem: pairs.status().problem } : {}),
      ...(this.pairRequests.size ? {
        pairingRequests: this.#requestList(),
        pairingHelp: "An extension asks to pair. Ask the user whether Remora's popup shows this code; only if they confirm, " +
          "run: node <Remora folder>/setup/pair.mjs approve <code>. Otherwise: deny <code>.",
      } : {}),
      hub: { pid: process.pid, alwaysOn: IS_DAEMON, codeStamp: STAMP },
      audio: audioEngine.status(),
      native: getNative().status(),
      toolset: TOOLSET_PROFILE,
    };
  }

  #connectHub() {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
    sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    sock.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === "welcome") {
        this.hubSock = sock;
        if ("update" in msg) this.relayUpdate = msg.update || null;
        return;
      }
      if ("update" in msg) this.relayUpdate = msg.update || null;
      const p = this.pending.get(msg.id);
      if (!p || p.gen !== sock.gen) return;
      this.pending.delete(msg.id);
      this.#settle(p, msg);
    });
    sock.gen = ++this.extGen; // on a relay, the hub connection plays the extension connection's part
    sock.on("close", async () => {
      if (this.hubSock === sock) this.hubSock = null;
      this.#failWhere((p) => p.gen === sock.gen, "the connection to the bridge hub was lost");
      // The hub's Claude session may have exited: try to take over the port, else reconnect.
      setTimeout(async () => {
        try {
          await this.#listen();
          this.mode = "hub";
          log("promoted to hub");
        } catch {
          this.#connectHub();
        }
      }, 1000 + Math.random() * 1000);
    });
    sock.on("error", () => {});
  }

  async #waitReady() {
    // Give the relay socket / extension a moment right after startup.
    for (let i = 0; i < 20; i++) {
      if (this.mode === "hub" || this.hubSock) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async call(method, params = {}) {
    await this.#waitReady();
    if (this.mode === "hub" && method === "__status") return this.#localStatus();
    const target = this.mode === "hub" ? this.#pickExt(params.browser) : this.hubSock;
    // Not sent: nothing happened, and the error says so plainly.
    if (!target || target.readyState !== WebSocket.OPEN) {
      throw new Error(this.mode === "hub" ? (params.browser ? `Browser "${params.browser}" is not connected.` : NOT_CONNECTED) : "Bridge hub not reachable yet (nothing was sent); try again in a few seconds.");
    }
    const id = this.nextId++;
    const sent = { ...params, __owner: CLIENT_ID };
    return new Promise((resolve, reject) => {
      this.#track(id, { resolve, reject, method, params, gen: target.gen, owner: CLIENT_ID }, callLimitMs(method, params));
      target.send(JSON.stringify({ id, method, params: sent }));
    });
  }
}

const NOT_CONNECTED =
  "The browser extension is not connected. Make sure 'Remora' is enabled in your browser's extensions page " +
  "and that its popup shows 'Connected' (if it asks for a token, press 'Get token' in the popup).";

// ---------------------------------------------------------------- daemon mode
const bridge = new Bridge();
const audioEngine = createAudioEngine({ dir: DIR, log });
const autopilot = createChatAutopilot({
  callExtension: (m, p) => bridge.call(m, p),
  audioEngine,
  onState: (summary) => bridge.broadcastAutopilot(summary),
  dir: DIR,
  log,
});
const workflowEngine = createWorkflowEngine({
  dir: DIR,
  runStep: async (tool, args) => {
    const r = await runTool(tool, args);
    return r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  },
});
const agentRunner = createAgentRunner({
  log,
  onWarmStatus: (st) => bridge.broadcastSpWarm(st),
});
const watcherEngine = createWatcherEngine({ dir: DIR, getNative, log });
const playbookEngine = createPlaybookEngine({ dir: DIR });

async function fetchWatcherSnapshot(w) {
  if (w.mode === "visual") {
    const tabRes = await bridge.call("tabs", { action: "create", url: w.url, active: false });
    const tabId = Number(String(tabRes || "").match(/\b(\d+)\b/)?.[1] || 0);
    if (!tabId) return null;
    try {
      await new Promise((r) => setTimeout(r, 1500));
      const shot = await bridge.call("screenshot", { tabId, force: true });
      return { imageBase64: shot?.data || "" };
    } finally {
      await bridge.call("tabs", { action: "close", tabId }).catch(() => {});
    }
  }
  // Fast zero-tab HTTP fetch for text watchers (0 browser disruption, 0 LLM tokens).
  const res = await fetch(w.url, { redirect: "follow", signal: AbortSignal.timeout(12_000) });
  const html = await res.text();
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n");
  return { text: stripped };
}

async function runWatcherCheck(id) {
  const w = watcherEngine.list().find((x) => x.id === id);
  if (!w) throw new Error(`Watcher "${id}" not found`);
  const snap = await fetchWatcherSnapshot(w);
  return watcherEngine.evaluateSnapshot(id, snap);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    watcherEngine.stopLoop();
    agentRunner.stopAll(sig);
    autopilot.stopAll(sig);
    audioEngine.shutdown();
    process.exit(0);
  });
}

if (process.argv.includes("--daemon")) {
  const logFile = path.join(DIR, "daemon.log");
  const maxLogBytes = Math.max(1024, Number(env("LOG_MAX_BYTES")) || 2 * 1024 * 1024);
  const rotateLog = () => {
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size >= maxLogBytes) {
        const backup = logFile + ".1";
        try { fs.rmSync(backup, { force: true }); } catch {}
        fs.renameSync(logFile, backup);
      }
    } catch {}
  };
  rotateLog();
  let logBytes = 0;
  try { logBytes = fs.statSync(logFile).size; } catch {}
  const origError = console.error;
  console.error = (...a) => {
    const line = `${new Date().toISOString()} ${a.join(" ")}\n`;
    try {
      if (logBytes + Buffer.byteLength(line) > maxLogBytes) {
        rotateLog();
        logBytes = 0;
      }
      fs.appendFileSync(logFile, line);
      logBytes += Buffer.byteLength(line);
    } catch {}
    origError(...a);
  };
  process.on("uncaughtException", (e) => log("uncaught:", e.stack || e.message));
  await bridge.startDaemon();
  watcherEngine.startLoop(fetchWatcherSnapshot, (w, res) => {
    log(`watcher change [${w.id}]: ${w.url} (${res.diff?.kind || "changed"})`);
  });
  // Keep the process alive forever; the WebSocket server holds the event loop open.
  await new Promise(() => {});
}

// ---------------------------------------------------------------- MCP tools
// Ultra-compact MCP instructions & schemas (debloated for minimal per-turn token overhead).
const INSTRUCTIONS =
  "Real browser bridge. tabId/tab (title/URL) picks a tab; browser picks a browser when multiple are connected. " +
  "Act via [N] ref or target:\"visible name\" (+waitMs<=15000). Actions report page diffs (pass changes:false to skip). " +
  "Use batch([{tool,args}]) for 1-turn chains, extract for structured data, ask_user for login/2FA/CAPTCHA handoff, " +
  "listen for voice notes/captions/tab audio, and workflow for 0-token local macro replay. " +
  "Paused/outcome-unknown: stop and check page. If [Remora Update] appears, ALWAYS notify the user and ask (with Yes/No buttons if supported) whether to update now.";

const T = {
  tab: { type: "integer" }, tabQ: { type: "string" }, ref: {}, target: { type: "string" }, waitMs: { type: "number" },
  str: { type: "string" }, num: { type: "number" }, bool: { type: "boolean" },
};
const obj = (properties, required) => ({ type: "object", properties, ...(required ? { required } : {}) });
const tabSel = { tabId: T.tab, tab: T.tabQ };
const at = { ...tabSel, ref: T.ref, target: T.target, waitMs: T.waitMs, x: T.num, y: T.num };
// MCP tool annotations let hosts auto-approve safe read tools while gating mutations.
const A_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const A_READ_WEB = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const A_NAV = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const A_ACT = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const TOOLS = [
  ["status", "Bridge, browsers, native & audio state.", obj({}), A_READ],
  ["tabs", "list/create/close/select/keep/close_mine.",
    obj({ action: { enum: ["list", "create", "close", "select", "close_mine", "keep"] }, tabId: T.tab, url: T.str, query: T.str, active: T.bool, limit: T.num, browser: T.str }), A_ACT],
  ["navigate", "Go to URL, back or forward.", obj({ url: T.str, ...tabSel }, ["url"]), A_NAV],
  ["read_page", "Compact [N] refs (nav/dialog/icon folded). scope:page|filter:all|diff:auto|true|false.",
    obj({ ...tabSel, scope: { enum: ["viewport", "page"] }, filter: { enum: ["interactive", "all"] }, diff: { type: ["boolean", "string"] }, maxChars: T.num }), A_READ_WEB],
  ["find", "Search page elements.", obj({ query: T.str, ...tabSel }, ["query"]), A_READ_WEB],
  ["get_page_text", "Page text (6000 chars; from:end; grep:regex).",
    obj({ ...tabSel, offset: T.num, maxChars: T.num, from: { enum: ["start", "end"] }, grep: T.str }), A_READ_WEB],
  ["extract", "Structured data: products|table|article|chat|links|forms|pdf (pageRange, ocr). urls[] runs in parallel.",
    obj({ kind: { enum: ["products", "table", "article", "chat", "links", "forms", "pdf"] }, maxItems: T.num, pageRange: T.str, ocr: T.bool, urls: { type: "array", items: T.str }, keepTabs: T.bool, ...tabSel }), A_READ_WEB],
  ["screenshot", "Tab WebP/JPEG (896px); annotate:[N]; grid:true (px axes); fullPage; diff:true|\"crop\"; ocr:true (~90% fewer tokens).",
    obj({ ...tabSel, ref: T.ref, target: T.target, waitMs: T.waitMs, maxWidth: T.num, quality: T.num, format: { enum: ["auto", "webp", "jpeg"] }, annotate: T.bool, grid: T.bool, gridStep: T.num, fullPage: T.bool, diff: { type: ["boolean", "string"] }, ocr: T.bool, force: T.bool, focus: T.bool }), A_READ_WEB],
  ["click", "Click ref, target, or x/y.",
    obj({ ...at, button: { enum: ["left", "right", "middle"] }, clickCount: T.num, modifiers: T.str }), A_ACT],
  ["hover", "Hover ref, target, or x/y.", obj({ ...at }), A_NAV],
  ["type", "Type into ref/target/focused. submit/waitReply/autoTyping/autoListen.",
    obj({ text: T.str, ref: T.ref, target: T.target, waitMs: T.waitMs, clear: T.bool, submit: T.bool, waitReply: T.num, autoTyping: T.bool, autoListen: T.bool, typing: { enum: ["auto", "pulse", "burst", "instant"] }, ...tabSel }, ["text"]), A_ACT],
  ["typing", "Live typing indicator: start|stop|pulse.",
    obj({ action: { enum: ["start", "stop", "pulse"] }, ref: T.ref, target: T.target, maxMs: T.num, ...tabSel }), A_ACT],
  ["key", 'Press keys ("Enter", "ctrl+a Backspace").', obj({ keys: T.str, repeat: T.num, ...tabSel }, ["keys"]), A_ACT],
  ["scroll", "Scroll direction, ref into view, or until:'text' (virtualized lists).",
    obj({ ...at, direction: { enum: ["up", "down", "left", "right", "top", "bottom"] }, amount: T.num, until: T.str, maxSteps: T.num }), A_NAV],
  ["form_input", "Set input/select/checkbox value.",
    obj({ ref: T.ref, target: T.target, waitMs: T.waitMs, value: { type: ["string", "number", "boolean"] }, ...tabSel }, ["value"]), A_ACT],
  ["drag", "Drag ref onto ref or x/y.", obj({ ref: T.ref, to: T.ref, x: T.num, y: T.num, ...tabSel }, ["ref"]), A_ACT],
  ["upload", "Upload local file paths.",
    obj({ ref: T.ref, target: T.target, waitMs: T.waitMs, paths: { type: "array", items: T.str }, ...tabSel }, ["paths"]), A_ACT],
  ["javascript", "Run JS in page.", obj({ code: T.str, ...tabSel }, ["code"]), A_ACT],
  ["page_tool", "List or call WebMCP page tools.",
    obj({ action: { enum: ["list", "call"] }, name: T.str, args: { type: "object" }, ...tabSel }), A_ACT],
  ["ask_user", "In-tab handoff banner (login/2FA/CAPTCHA/review), Target Lens (pick_element), or native_fallback toggle.",
    obj({ message: T.str, reason: { enum: ["login", "2fa", "captcha", "review", "input", "pick_element", "native_fallback"] }, enableNativeFallback: T.bool, timeoutSec: T.num, ...tabSel }, ["message"]), A_NAV],
  ["console_messages", "Recorded tab console logs.",
    obj({ ...tabSel, onlyErrors: T.bool, pattern: T.str, limit: T.num, clear: T.bool }), A_READ_WEB],
  ["network", "Recorded tab requests (id=body).",
    obj({ ...tabSel, filter: T.str, types: T.str, onlyErrors: T.bool, limit: T.num, clear: T.bool, id: T.str }), A_READ_WEB],
  ["devtools", "perf (Core Web Vitals), a11y audit, emulate (mobile/dark/network), reset.",
    obj({ action: { enum: ["perf", "a11y", "emulate", "reset"] }, preset: { enum: ["iphone", "pixel", "ipad", "desktop"] }, width: T.num, height: T.num, dpr: T.num, mobile: T.bool, colorScheme: { enum: ["dark", "light"] }, reducedMotion: T.bool, network: { enum: ["normal", "slow-3g", "fast-3g", "offline"] }, ...tabSel }, ["action"]), A_NAV],
  ["listen", "Voice notes (<300ms), captions (20ms), or live tab audio.",
    obj({ mode: { enum: ["auto", "voice_note", "captions", "tab", "live"] }, action: { enum: ["capture", "start", "read", "stop"] }, ref: T.ref, target: T.target, duration: T.num, stopOnSilence: T.bool, language: T.str, transcribe: T.bool, saveAudio: T.bool, silent: T.bool, ...tabSel }), A_READ_WEB],
  ["wait", "Wait seconds, condition, download:true, or change:true (replies/audio).",
    obj({ ...tabSel, seconds: T.num, text: T.str, selector: T.str, url: T.str, gone: T.bool, change: T.bool, download: T.bool, autoTyping: T.bool, autoListen: T.bool, timeout: T.num }), A_READ_WEB],
  ["batch", "Run [{tool,args}] in 1 turn (parallel:true for read-only multi-tab fan-out).",
    obj({ steps: { type: "array", items: obj({ tool: T.str, args: { type: "object" } }, ["tool"]) }, parallel: T.bool }, ["steps"]), A_ACT],
  ["workflow", "0-token local macros: save|run|list|delete.",
    obj({ action: { enum: ["save", "run", "list", "delete"] }, name: T.str, description: T.str, steps: { type: "array", items: obj({ tool: T.str, args: { type: "object" } }, ["tool"]) }, vars: { type: "object" }, ...tabSel }, ["action"]), A_ACT],
  ["watch", "0-token scheduled page watchers (Rust dHash / text diff): add|list|check|pause|remove.",
    obj({ action: { enum: ["add", "list", "check", "pause", "remove"] }, id: T.str, name: T.str, url: T.str, intervalSec: T.num, mode: { enum: ["text", "visual"] }, paused: T.bool, prompt: T.str }, ["action"]), A_ACT],
  ["playbook", "Value-free per-domain playbooks (~/.remora/playbooks/): get|save|list|remove.",
    obj({ action: { enum: ["get", "save", "list", "remove"] }, domain: T.str, notes: T.str, raw: T.str, webmcp: { type: "array", items: T.str }, workflows: { type: "array", items: T.str }, landmarks: { type: "array", items: T.str } }, ["action"]), A_ACT],
  ["chat_autopilot", "Sub-2s local chat loop (Ollama/API).",
    obj({ action: { enum: ["start", "status", "stop"] }, tabId: T.tab, tab: T.tabQ, target: T.target, persona: T.str, context: T.str, firstMessage: T.str, idleTimeoutSec: T.num, maxTurns: T.num, minDelayMs: T.num, autoTyping: T.bool, autoListen: T.bool, splitBubbles: T.bool, stopKeywords: { type: "array", items: T.str }, provider: { enum: ["auto", "ollama", "gemini", "groq", "openai"] }, model: T.str, baseUrl: T.str, apiKey: T.str }, ["action"]), A_ACT],
].map(([name, description, inputSchema, annotations]) => ({ name, description, inputSchema, annotations }));

// MCP Toolset Profiles (v3.0): REMORA_TOOLSET=nano|core|dev|full (or ~/.remora/config.json {"toolset":"nano"}).
// "nano" exposes just 2 tools (browser + batch, ~420 schema tokens/turn = -85% vs full).
// "core" trims per-turn schema overhead by ~55% (~1,700+ tokens saved on EVERY turn) while keeping full backwards-compat as default.
const NANO_TOOLS = [
  {
    name: "browser",
    description:
      "Unified Remora browser tool. action: status|tabs|navigate|read_page|find|get_page_text|extract|" +
      "screenshot|click|hover|type|key|scroll|form_input|drag|upload|javascript|page_tool|ask_user|listen|wait|devtools|workflow|watch.",
    inputSchema: obj({
      action: T.str,
      params: { type: "object" },
    }, ["action"]),
    annotations: A_ACT,
  },
  TOOLS.find((t) => t.name === "batch"),
];
const CORE_TOOL_SET = new Set(["status", "tabs", "navigate", "read_page", "find", "extract", "screenshot", "click", "type", "key", "scroll", "batch", "ask_user"]);
const DEV_TOOL_SET = new Set([...CORE_TOOL_SET, "console_messages", "network", "devtools", "javascript", "wait"]);
const ACTIVE_TOOLS = TOOLSET_PROFILE === "nano"
  ? NANO_TOOLS
  : TOOLSET_PROFILE === "core"
    ? TOOLS.filter((t) => CORE_TOOL_SET.has(t.name))
    : TOOLSET_PROFILE === "dev"
      ? TOOLS.filter((t) => DEV_TOOL_SET.has(t.name))
      : TOOLS;
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));
const CHANGE_TOOLS = new Set(["click", "hover", "type", "key", "form_input", "upload", "drag"]);

// Server-side Auto-Diff Cache for repeat read_page calls (v2.0 Token Engine).
const readPageCache = new Map(); // key(tabId|scope|filter) -> { url, head, lines, at }
const AUTO_DIFF_TTL_MS = 60_000;
function applyAutoReadDiff(args, rawText) {
  if (typeof rawText !== "string") return rawText;
  // Explicit diff:false forces a full snapshot (still updates cache); explicit diff:true already diffed in extension.
  const wantAuto = args.diff === "auto";
  const linesAll = rawText.split("\n");
  if (linesAll.length < 3) return rawText;
  const head1 = linesAll[0]; // "Title | URL"
  const head2 = linesAll[1]; // "viewport WxH, scrolled ..."
  const url = head1.split(" | ").slice(-1)[0] || "";
  const bodyLines = linesAll.slice(2);
  const key = `${args.tabId ?? args.tab ?? "active"}|${args.scope || "viewport"}|${args.filter || "interactive"}`;
  const prev = readPageCache.get(key);
  const now = Date.now();
  readPageCache.set(key, { url, head1, head2, lines: bodyLines, at: now });
  if (readPageCache.size > 40) readPageCache.delete(readPageCache.keys().next().value);
  if (!wantAuto || !prev || prev.url !== url || prev.head2 !== head2 || now - prev.at > AUTO_DIFF_TTL_MS) {
    return rawText;
  }
  const before = new Set(prev.lines), curr = new Set(bodyLines);
  const added = bodyLines.filter((l) => !before.has(l));
  const removed = prev.lines.filter((l) => !curr.has(l));
  if (!added.length && !removed.length) {
    return `${head1}\n${head2}\n[auto-diff: no change since last read_page; pass diff:false for full view]`;
  }
  const changeRatio = (added.length + removed.length) / Math.max(1, bodyLines.length);
  if (changeRatio > 0.45) return rawText; // major layout change -> full snapshot is clearer
  return `${head1}\n${head2}\n[auto-diff vs last read_page (${bodyLines.length} total lines; diff:false for full)]:\n` +
    [...added.map((l) => "+ " + l), ...removed.map((l) => "- " + l)].join("\n");
}

// Out-of-Context Spill-to-Disk (v2.0 Token Engine): prevents giant dumps from blowing up LLM context.
const SPILL_LIMIT = Math.max(2000, Number(env("SPILL_CHARS")) || 8500);
const SPILL_TOOLS = new Set(["network", "console_messages", "get_page_text", "extract"]);
function maybeSpill(toolName, value) {
  const str = typeof value === "string" ? value : JSON.stringify(value);
  if (!SPILL_TOOLS.has(toolName) || str.length <= SPILL_LIMIT) return str;
  const spillDir = path.join(DIR, "spill");
  try {
    fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    const files = fs.readdirSync(spillDir).map((f) => {
      const p = path.join(spillDir, f);
      return { p, m: fs.statSync(p).mtimeMs };
    }).sort((a, b) => b.m - a.m);
    const cutoff = Date.now() - 2 * 3600_000;
    for (let i = 0; i < files.length; i++) {
      if (i >= 25 || files[i].m < cutoff) try { fs.unlinkSync(files[i].p); } catch {}
    }
    const outPath = path.join(spillDir, `${Date.now()}-${toolName}-${crypto.randomBytes(2).toString("hex")}.txt`);
    fs.writeFileSync(outPath, str, { mode: 0o600 });
    const preview = str.slice(0, 2600);
    return `${preview}\n\n…[Remora Spill: ${str.length} chars saved to ${outPath} to protect context window; read targeted slices from disk]`;
  } catch {
    return str;
  }
}

function writeConfigKey(key, value) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const cfgPath = path.join(DIR, "config.json");
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}
    cfg[key] = value;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  } catch {}
}

function isNativeFallbackEnabled() {
  if (bridge.mode === "hub" && bridge.extInfo?.nativeFallback) return true;
  if (env("NATIVE_FALLBACK") === "1") return true;
  try { return !!JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).nativeFallback; } catch { return false; }
}

const MAX_UPLOAD = 25 * 1024 * 1024;
const MIME = {
  txt: "text/plain", csv: "text/csv", html: "text/html", json: "application/json", pdf: "application/pdf", zip: "application/zip",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", heic: "image/heic",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
function readUploads(paths) {
  if (!Array.isArray(paths) || !paths.length) throw new Error("upload needs paths: [absolute file paths]");
  let total = 0;
  return paths.map((p) => {
    if (!path.isAbsolute(p)) throw new Error(`${p}: use an absolute path`);
    let st;
    try { st = fs.statSync(p); } catch { throw new Error(`${p}: file not found`); }
    if (!st.isFile()) throw new Error(`${p}: not a file`);
    total += st.size;
    if (total > MAX_UPLOAD) throw new Error(`uploads are limited to ${MAX_UPLOAD / 1024 / 1024} MB per call`);
    const ext = path.extname(p).slice(1).toLowerCase();
    return { name: path.basename(p), type: MIME[ext] || "application/octet-stream", size: st.size, data: fs.readFileSync(p).toString("base64") };
  });
}

const text = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });

async function runTool(name, args) {
  if (name === "browser") {
    const action = String(args?.action || "").trim();
    if (!action) throw new Error("browser requires action (e.g. read_page, click, type, navigate, screenshot)");
    if (action === "browser") throw new Error("browser cannot call browser");
    const topRest = Object.fromEntries(Object.entries(args || {}).filter(([k]) => k !== "action" && k !== "params"));
    const inner = args?.params && typeof args.params === "object" ? { ...topRest, ...args.params } : topRest;
    return runTool(action, inner);
  }
  if (!TOOL_NAMES.has(name)) throw new Error(`Unknown tool ${name}`);
  if (name === "status") return text(await bridge.call("__status"));
  if (name === "batch") return runBatch(args.steps, !!args.parallel);
  if (name === "watch") {
    if (args.action === "add") return text(watcherEngine.add(args));
    if (args.action === "list") return text(watcherEngine.list());
    if (args.action === "remove") return text(watcherEngine.remove(args.id));
    if (args.action === "pause") return text(watcherEngine.setPaused(args.id, !!args.paused));
    if (args.action === "check") return text(await runWatcherCheck(args.id));
    throw new Error("watch action must be add, list, check, pause, or remove");
  }
  if (name === "playbook") {
    if (args.action === "get") return text(playbookEngine.get(args.domain));
    if (args.action === "save") return text(playbookEngine.save(args.domain, args));
    if (args.action === "list") return text(playbookEngine.list());
    if (args.action === "remove") return text(playbookEngine.remove(args.domain));
    throw new Error("playbook action must be get, save, list, or remove");
  }
  if (name === "extract" && Array.isArray(args.urls) && args.urls.length) {
    return runParallelExtract(args);
  }
  if (name === "ask_user" && args.reason === "native_fallback" && typeof args.enableNativeFallback === "boolean") {
    const on = !!args.enableNativeFallback;
    writeConfigKey("nativeFallback", on);
    if (bridge.mode === "hub") bridge.broadcastConfig({ nativeFallback: on });
    else await bridge.call("__set_config", { nativeFallback: on }).catch(() => {});
    return text(
      on
        ? 'Native OS fallback is now ON (synced to Remora popup -> Settings and ~/.remora/config.json). You can now retry read_page on the restricted page, and the user can turn it off anytime in Remora Settings or Pause (Alt+Shift+P).'
        : 'Native OS fallback is now OFF (synced to Remora popup -> Settings).',
    );
  }
  if (name === "read_page") {
    const extArgs = { ...args, diff: args.diff === true };
    try {
      const r = await bridge.call("read_page", extArgs);
      let out = args.diff === true ? r : applyAutoReadDiff(args, r);
      const urlMatch = typeof out === "string" ? out.match(/^[^\n]*\|\s*(https?:\/\/\S+)/) : null;
      const pbHint = urlMatch ? playbookEngine.hintFor(urlMatch[1]) : "";
      if (pbHint && !out.includes("[playbook ")) out = `${out}\n${pbHint}`;
      return text(out);
    } catch (e) {
      const msg = String(e?.message || e);
      if (/Cannot control browser-internal page/i.test(msg)) {
        const nat = getNative();
        if (!isNativeFallbackEnabled()) {
          // Path 1: Native MCP Elicitation UI (real Yes/No buttons inside the AI host when supported!)
          if (mcp.getClientCapabilities()?.elicitation?.form) {
            try {
              const el = await mcp.elicitInput({
                mode: "form",
                message:
                  `Native OS fallback is currently off in Remora, so I can't access this restricted browser page.\n` +
                  `Would you like me to turn it on so I can continue? (Scoped to browser windows; password managers stay blocked; Alt+Shift+P pauses anytime.)`,
                requestedSchema: {
                  type: "object",
                  properties: {
                    enableNativeFallback: {
                      type: "boolean",
                      title: "Yes, turn on Native OS fallback",
                      default: true,
                    },
                  },
                  required: ["enableNativeFallback"],
                },
              });
              if (el?.action === "accept" && el.content?.enableNativeFallback === true) {
                writeConfigKey("nativeFallback", true);
                if (bridge.mode === "hub") bridge.broadcastConfig({ nativeFallback: true });
                else await bridge.call("__set_config", { nativeFallback: true }).catch(() => {});
              } else {
                throw new Error(`${msg} User declined turning on Native OS fallback.`);
              }
            } catch (elErr) {
              if (/User declined/i.test(String(elErr?.message || elErr))) throw elErr;
              // Fall through to Path 2 if host rejected/timed out elicitation
            }
          }
          // Path 2: Hosts without MCP Elicitation -> instruct AI to show Yes/No interactive choice buttons!
          if (!isNativeFallbackEnabled()) {
            throw new Error(
              `${msg} "Native OS fallback" is currently off in Remora. Use your interactive Yes/No button prompt (e.g. ask_question / AskUserQuestion) with options ["Yes, turn it on", "No, keep it off"] to ask the user: ` +
              `"Native OS fallback is currently off in Remora, so I can't access this restricted browser page. Would you like me to turn it on so I can continue?" ` +
              `Only if they pick Yes, call ask_user({ reason: "native_fallback", enableNativeFallback: true, message: "Enable Native OS fallback" }) (synced live to Remora popup -> Settings) and retry.`,
            );
          }
        }
        if (bridge.mode === "hub" && bridge.extInfo?.paused) {
          throw new Error("Remora is paused by the user; Native OS fallback is blocked until Resume.");
        }
        if (!nat.available || !nat.capabilities?.osFallback) {
          throw new Error(`${msg} Native OS fallback is enabled, but @remora-mcp/native OS fallback isn't available on this platform (${nat.reason || process.platform}).`);
        }
        const nr = nat.binding.nativeReadWindow({
          ...(args.browser || bridge.extInfo?.label ? { browserHint: String(args.browser || bridge.extInfo?.label) } : {}),
          ...(typeof args.tab === "string" ? { titleHint: args.tab } : {}),
        });
        return text(`${nr.snapshot}\n(native OS fallback via ${nr.engine} in ${nr.elapsedMs}ms; ${nr.refCount} refs)`);
      }
      throw e;
    }
  }
  if ((name === "click" || name === "type" || name === "key") && typeof args.ref === "string" && /^native:\d+$/i.test(args.ref)) {
    const nat = getNative();
    if (!isNativeFallbackEnabled()) {
      throw new Error('Native OS fallback is off. Ask the user to enable "Native OS fallback" in Remora popup -> Settings.');
    }
    if (bridge.mode === "hub" && bridge.extInfo?.paused) {
      throw new Error("Remora is paused by the user; Native OS fallback is blocked until Resume.");
    }
    if (!nat.available || !nat.capabilities?.osFallback) {
      throw new Error("Native OS fallback addon isn't available on this platform.");
    }
    const refId = Number(args.ref.split(":")[1]);
    if (name === "click") {
      const r = nat.binding.nativeClick({ refId, button: args.button || "left", clickCount: args.clickCount || 1 });
      return text(`clicked native:${refId} at (${r.x}, ${r.y}) inside "${r.windowTitle}" via native-os`);
    }
    if (name === "type") {
      nat.binding.nativeClick({ refId, button: "left", clickCount: 1 });
      const r = nat.binding.nativeType(String(args.text || ""), undefined);
      if (args.submit) nat.binding.nativeKey("Enter", undefined);
      return text(`typed ${String(args.text || "").length} chars into native:${refId} inside "${r.windowTitle}" via native-os`);
    }
    if (name === "key") {
      const r = nat.binding.nativeKey(String(args.keys || ""), undefined);
      return text(`pressed ${args.keys} inside "${r.windowTitle}" via native-os`);
    }
  }
  if (name === "extract" && args.kind === "pdf") {
    const r = await bridge.call("extract", args);
    if (!r?.base64) return text(r);
    const parsed = extractPdfText(Buffer.from(r.base64, "base64"), {
      maxChars: Number(args.maxItems) > 500 ? Number(args.maxItems) : 12_000,
      pageRange: args.pageRange || null,
      ocr: !!args.ocr,
    });
    return text(maybeSpill("extract", { kind: "pdf", url: r.url, ...parsed }));
  }
  if (name === "wait" && args.download) {
    return text(await waitForDownload({ timeoutSec: args.timeout ?? 30 }));
  }
  if (name === "upload") {
    const { paths, ...rest } = args;
    // Sensitive Action Shield pre-flight: when enabled, ask the user BEFORE reading any bytes from disk!
    const st = bridge.mode === "hub" ? bridge.extInfo : null;
    if (st?.actionShield && Array.isArray(paths) && paths.length) {
      await bridge.call("__shield_upload", { tabId: rest.tabId, tab: rest.tab, browser: rest.browser, names: paths.map((p) => path.basename(String(p))) });
    }
    return text(await bridge.call("upload", { ...rest, files: readUploads(paths) }));
  }
  if (name === "screenshot") {
    const wantOcr = !!args.ocr;
    const wantCrop = args.diff === "crop";
    const extArgs = {
      ...args,
      diff: args.diff === true,
      // When native vision handles crop/OCR, always receive pixels from extension (native does perceptual dHash dedupe!)
      force: args.force || wantOcr || wantCrop,
    };
    const r = await bridge.call("screenshot", extArgs);
    if (r.unchanged && !wantOcr) return text(`unchanged since the last screenshot of tab ${r.tabId} (force: true resends it)`);
    const nat = getNative();
    if (wantOcr && r.data) {
      if (nat.available && nat.capabilities?.ocr) {
        const ocr = nat.binding.ocrImage(r.data);
        const lines = ocr.lines.map((l) => `[${l.id}] "${l.text}" @(${l.cx},${l.cy})`).join("\n");
        return text(`[OCR ${ocr.engine}, ${ocr.elapsedMs}ms, ${ocr.width}x${ocr.height}, ${ocr.lines.length} lines (~90% fewer tokens than image)]\n${lines || "(no text detected)"}`);
      }
      // Fallback: if OS OCR unavailable, return standard screenshot with a note
    }
    let imgData = r.data;
    let mimeType = "image/jpeg";
    let outW = r.width, outH = r.height;
    let nativeNote = "";
    if (r.data && nat.available && nat.capabilities?.vision && !args.annotate && !args.fullPage) {
      try {
        const vr = nat.binding.processScreenshot(r.data, {
          cacheKey: `tab:${r.tabId}:${r.element || "full"}`,
          maxWidth: args.maxWidth ?? 896,
          quality: args.quality ?? 72,
          format: args.format || "auto",
          diffMode: wantCrop ? "crop" : args.diff === true ? "meta" : "none",
          force: !!args.force,
        });
        if (vr.unchanged && !wantCrop && !args.force) {
          return text(`unchanged since the last screenshot of tab ${r.tabId} (perceptual dHash match; force:true resends it)`);
        }
        if (vr.dataBase64) {
          imgData = vr.dataBase64;
          mimeType = vr.mimeType;
          outW = vr.width;
          outH = vr.height;
          if (vr.cropped && vr.cropRegion) {
            nativeNote = ` | diff-crop (${vr.changedPct ?? 0}% changed, offset ${vr.cropRegion.x},${vr.cropRegion.y} from ${vr.fullWidth}x${vr.fullHeight})`;
          } else if (vr.changedPct != null) {
            nativeNote = ` | diff: ${vr.changedPct}% changed`;
          }
        }
      } catch {}
    }
    if (args.grid && imgData && nat.available && typeof nat.binding.overlayGrid === "function") {
      try {
        const gr = nat.binding.overlayGrid(imgData, args.gridStep || 100);
        if (gr?.dataBase64) {
          imgData = gr.dataBase64;
          mimeType = gr.mimeType || mimeType;
          outW = gr.width;
          outH = gr.height;
          nativeNote += ` | grid ${gr.stepPx}px`;
        }
      } catch {}
    }
    const diffStr = !nativeNote && r.diff ? ` | diff: ${r.diff.changedPct}% changed${r.diff.region ? ` in (${r.diff.region.x},${r.diff.region.y} ${r.diff.region.width}x${r.diff.region.height})` : ""}` : nativeNote;
    const note = r.element
      ? `element [${r.element}] ${outW}x${outH}; act on it by ref`
      : `tab ${r.tabId} ${outW}x${outH}${r.fullPage ? " fullPage" : ""}` + (r.annotatedCount ? ` (${r.annotatedCount} [N] refs annotated)` : "") + (r.scale < 1 ? ` (viewport ${r.cssWidth}x${r.cssHeight} scaled; x/y in image pixels work)` : "") + diffStr;
    return { content: [{ type: "image", data: imgData, mimeType }, { type: "text", text: `${r.switched || ""}${note} via ${r.driver}` }] };
  }
  if (name === "workflow") {
    if (args.action === "save") return text(workflowEngine.save(args));
    if (args.action === "list") return text(workflowEngine.list());
    if (args.action === "delete") return text(workflowEngine.remove(args.name));
    if (args.action === "run") return text(await workflowEngine.run(args));
    throw new Error("workflow action must be save, run, list, or delete");
  }
  if (name === "listen") {
    if (args.transcribe !== false) audioEngine.warmup();
    const r = await bridge.call("listen", args);
    if (args.action === "stop") return text(r?.stopped ? `stopped audio listening on tab ${r.tabId}` : JSON.stringify(r));
    if (args.mode === "live" && args.action === "start") return text(r?.ok ? `live rolling captions started (${r.segmentSec || 3.5}s segments)` : (r?.error || "failed to start live listening"));
    if (args.mode === "live" && args.action === "read") {
      if (!r?.ok) return text(r?.error || "live listening not active");
      if (!r.segments?.length) return text("(no new speech since last read)");
      const lines = [];
      for (const seg of r.segments) {
        const res = await audioEngine.processAudio(seg, { transcribe: args.transcribe !== false, language: args.language || null });
        if (res.ok && res.text) lines.push(`[${new Date(seg.at).toTimeString().slice(0, 8)}] "${res.text}"`);
      }
      return text(lines.length ? lines.join("\n") : "(silence/non-speech segments)");
    }
    if (r?.engine === "captions") {
      if (r.tracks?.length) {
        const tr = r.tracks[0];
        return text(`[Captions: ${tr.label}, ${tr.lines.length} cues]\n` + tr.lines.slice(0, 80).join("\n"));
      }
      if (r.ytCaptionUrl) {
        try {
          const xml = await (await fetch(r.ytCaptionUrl)).text();
          const lines = [...xml.matchAll(/<text start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/g)]
            .slice(0, 120)
            .map((m) => `[${Math.round(Number(m[1]))}s] ${m[2].replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/<[^>]+>/g, "").trim()}`);
          return text(`[YouTube Captions (${r.language || "auto"}), ${lines.length} lines]\n` + lines.join("\n"));
        } catch {}
      }
    }
    if (!r?.ok) return text(r?.error || "Audio capture failed.");
    const processed = await audioEngine.processAudio(r, {
      transcribe: args.transcribe !== false,
      saveAudio: !!args.saveAudio,
      language: args.language || null,
    });
    return text(audioEngine.formatReport(processed));
  }
  if (name === "chat_autopilot") {
    let tabId = args.tabId;
    if (args.action === "start" && tabId == null) {
      const list = await bridge.call("tabs", { action: "list", ...(args.tab ? { query: args.tab } : {}) });
      const lines = String(list || "").split("\n");
      const pick = args.tab ? lines.find((l) => /^[* ](\d+)\s/.test(l)) : lines.find((l) => /^\*(\d+)\s/.test(l));
      const m = pick?.match(/^[* ](\d+)\s/);
      if (m) tabId = Number(m[1]);
    }
    if (args.action === "start") return text(await autopilot.start({ ...args, tabId }));
    if (args.action === "stop") return text(autopilot.stop(tabId) || { stopped: false, error: "No autopilot session for that tab." });
    return text(autopilot.status(tabId));
  }
  if (name === "type" || name === "wait") {
    if (args.autoListen) audioEngine.warmup();
    const r = await bridge.call(name, args);
    if (r && typeof r === "object" && "text" in r) {
      let out = r.text || "";
      if (r.audio) {
        const processed = await audioEngine.processAudio(r.audio, { transcribe: true });
        out += "\n" + (processed.ok && processed.text
          ? `+ [Voice note ${processed.durationSec || 0}s${processed.language ? ", " + processed.language : ""}]: "${processed.text}"`
          : `+ [Audio: ${audioEngine.formatReport(processed).replace(/\n/g, " ")}]`);
      } else if (r.audioError) {
        out += `\n+ [Audio detected, grab note: ${r.audioError}]`;
      }
      return text(out);
    }
    return text(r);
  }
  const res = await bridge.call(name, args);
  return text(SPILL_TOOLS.has(name) ? maybeSpill(name, res) : res);
}

const TEMP_DL_RE = /\.(crdownload|part|download|tmp|opdownload)$/i;
async function waitForDownload({ timeoutSec = 30 } = {}) {
  const dlDir = process.env.REMORA_DOWNLOADS_DIR || path.join(os.homedir(), "Downloads");
  if (!fs.existsSync(dlDir)) throw new Error(`Downloads folder not found: ${dlDir}`);
  const nat = getNative();
  if (nat.available && nat.capabilities?.fsWatch) {
    try {
      const r = await nat.binding.watchDownload(dlDir, Math.min(Math.max(Number(timeoutSec) || 30, 1), 300) * 1000);
      return r;
    } catch {}
  }
  const snap = new Map();
  for (const name of fs.readdirSync(dlDir)) {
    try {
      const st = fs.statSync(path.join(dlDir, name));
      if (st.isFile()) snap.set(name, st.mtimeMs);
    } catch {}
  }
  const deadline = Date.now() + Math.min(Math.max(Number(timeoutSec) || 30, 1), 300) * 1000;
  const t0 = Date.now();
  const seenSizes = new Map();
  while (Date.now() < deadline) {
    for (const name of fs.readdirSync(dlDir)) {
      if (TEMP_DL_RE.test(name) || name.startsWith(".")) continue;
      const full = path.join(dlDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile() || st.size === 0) continue;
      const prevMtime = snap.get(name);
      if (prevMtime != null && st.mtimeMs <= prevMtime) continue;
      const prev = seenSizes.get(name);
      if (prev && prev.size === st.size && Date.now() - prev.at >= 350) {
        return { ok: true, name, path: full, bytes: st.size, elapsedMs: Date.now() - t0 };
      }
      if (!prev || prev.size !== st.size) seenSizes.set(name, { size: st.size, at: Date.now() });
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, error: `No completed download detected in ${dlDir} within ${timeoutSec}s.` };
}

const PARALLEL_READ_TOOLS = new Set(["status", "read_page", "find", "get_page_text", "extract", "screenshot", "console_messages", "network", "devtools"]);

async function runParallelExtract({ urls, kind = "article", maxItems = 25, keepTabs = false, browser }) {
  const list = urls.map((u) => String(u || "").trim()).filter(Boolean).slice(0, 6);
  if (!list.length) throw new Error("extract urls[] must contain at least one URL");
  const t0 = Date.now();
  const opened = [];
  try {
    const created = await Promise.allSettled(list.map((url) => bridge.call("tabs", { action: "create", url, active: false, ...(browser ? { browser } : {}) })));
    const tabs = created.map((r, i) => {
      if (r.status !== "fulfilled") return { url: list[i], error: r.reason?.message || "tab create failed", tabId: null };
      const m = String(r.value || "").match(/^\D?(\d+)\s/);
      const tabId = m ? Number(m[1]) : null;
      if (tabId != null) opened.push(tabId);
      return { url: list[i], tabId, error: tabId == null ? "could not parse created tabId" : null };
    });
    const extracted = await Promise.allSettled(tabs.map((t) => (
      t.tabId != null
        ? bridge.call("extract", { kind, maxItems, tabId: t.tabId, ...(browser ? { browser } : {}) })
        : Promise.reject(new Error(t.error))
    )));
    const results = tabs.map((t, i) => {
      const r = extracted[i];
      if (r.status === "fulfilled") return { url: t.url, tabId: keepTabs ? t.tabId : undefined, ok: true, data: r.value };
      return { url: t.url, tabId: keepTabs ? t.tabId : undefined, ok: false, error: r.reason?.message || String(r.reason) };
    });
    return text({ kind, parallel: true, count: results.length, wallMs: Date.now() - t0, results });
  } finally {
    if (!keepTabs && opened.length) {
      await Promise.allSettled(opened.map((tabId) => bridge.call("tabs", { action: "close", tabId, ...(browser ? { browser } : {}) })));
    }
  }
}

async function runBatch(steps, parallel = false) {
  if (!Array.isArray(steps) || !steps.length) throw new Error("batch needs steps: [{tool, args}]");
  if (steps.length > 25) throw new Error("batch takes at most 25 steps");
  if (parallel) {
    if (steps.length > 6) throw new Error("parallel batch supports at most 6 concurrent read steps");
    for (const s of steps) {
      const okTool = PARALLEL_READ_TOOLS.has(s?.tool) && !(s.tool === "devtools" && (s.args?.action === "emulate" || s.args?.action === "reset"));
      if (!okTool) throw new Error(`parallel batch only allows read-only tools (${s?.tool} must run sequentially)`);
    }
    const settled = await Promise.allSettled(steps.map((s) => runTool(s.tool, s.args ?? {})));
    const content = [];
    let anyErr = false;
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i];
      if (r.status === "fulfilled") {
        for (const c of r.value.content) content.push(c.type === "text" ? { type: "text", text: `${i + 1}. ${c.text}` } : c);
      } else {
        anyErr = true;
        content.push({ type: "text", text: `${i + 1}. ${steps[i].tool} failed: ${r.reason?.message || r.reason}` });
      }
    }
    return anyErr ? { content, isError: true } : { content };
  }
  const content = [];
  // Carry tabId / tab query forward across steps so 1-call target batches don't repeat it.
  let stickyTabId = null, stickyTab = null;
  for (let i = 0; i < steps.length; i++) {
    const { tool: name, args = {} } = steps[i] || {};
    const last = i === steps.length - 1;
    let stepArgs = { ...args };
    if (stepArgs.tabId != null) { stickyTabId = stepArgs.tabId; stickyTab = null; }
    else if (stepArgs.tab) { stickyTab = stepArgs.tab; stickyTabId = null; }
    else if (name !== "status" && name !== "tabs") {
      if (stickyTabId != null) stepArgs.tabId = stickyTabId;
      else if (stickyTab) stepArgs.tab = stickyTab;
    }
    if (!last && CHANGE_TOOLS.has(name) && stepArgs.changes === undefined) stepArgs.changes = false;
    try {
      if (name === "batch") throw new Error("batch can't contain batch");
      const r = await runTool(name, stepArgs);
      if (name === "tabs" && (args.action === "create" || args.action === "select")) {
        const m = r.content?.[0]?.text?.match(/^\D?(\d+)\s/);
        if (m) { stickyTabId = Number(m[1]); stickyTab = null; }
      }
      for (const c of r.content) content.push(c.type === "text" ? { type: "text", text: `${i + 1}. ${c.text}` } : c);
    } catch (e) {
      // Nothing is retried. After a step whose outcome is unknown the page may not be where the rest expects.
      const skipped = i + 2 === steps.length ? `step ${steps.length}` : `steps ${i + 2}-${steps.length}`;
      const rest = last ? "" : e.unknown
        ? ` (${skipped} not run: step ${i + 1} may or may not have happened, so check the page first)`
        : ` (${skipped} not run)`;
      content.push({ type: "text", text: `${i + 1}. ${name} failed: ${e.message}${rest}` });
      return { content, isError: true };
    }
  }
  return { content };
}

function withUpdateNotice(name, res) {
  if (name === "status") return res; // status already returns structured JSON with `update`
  const u = bridge.updateInfo();
  if (!u || !res?.content) return res;
  const loud = `[Remora Update] ACTION REQUIRED (repeat every turn until updated): ${u.notice} ALWAYS remind the user about this update in your reply (with clickable Yes/No buttons if supported) until they update Remora.\n`;
  return { ...res, content: [{ type: "text", text: loud }, ...res.content] };
}

const mcp = new Server({ name: "remora", version: SERVER_VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ACTIVE_TOOLS }));
mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    return withUpdateNotice(req.params.name, await runTool(req.params.name, req.params.arguments ?? {}));
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
  }
});

// ---------------------------------------------------------------- main
await bridge.start();
await mcp.connect(new StdioServerTransport());
log(`MCP server ready (${bridge.mode})`);
