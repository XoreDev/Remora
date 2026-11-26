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

const SELF = fileURLToPath(import.meta.url);
// Code stamp: this file's modification time, which changes with every install or update.
// Settings come from REMORA_*; the old OPERA_BRIDGE_* names (before the rename) still work.
const env = (name) => process.env[`REMORA_${name}`] || process.env[`OPERA_BRIDGE_${name}`];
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
const READS = new Set(["readiness", "read_page", "find", "get_page_text", "console_messages", "network", "wait", "__status", "__pairing"]);
const readOnly = (method, params = {}) =>
  READS.has(method) || (method === "screenshot" && !params.focus) || (method === "tabs" && (params.action ?? "list") === "list");
const UNKNOWN = "outcome unknown";
const interrupted = (method, params, why) => readOnly(method, params)
  ? { error: `${method} ${why}. It only reads, so nothing on the page changed; it's safe to call again.` }
  : { error: `${method}: ${UNKNOWN}. ${why[0].toUpperCase() + why.slice(1)}, and the call had already been sent, so it may or may ` +
      `not have happened. Check the page (read_page, find or screenshot) before trying again.`, unknown: true };
// How long a call may take: the usual limit plus whatever it was asked to wait.
const callLimitMs = (method, params = {}) => {
  const waitS = method === "wait" ? Number(params.timeout ?? params.seconds ?? 10) : method === "type" ? Number(params.waitReply || 0) : 0;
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

if (process.argv.includes("--reload-extension")) {
  const { WebSocket: WS } = await import("ws");
  const sock = new WS(`ws://127.0.0.1:${PORT}`);
  const fail = (m) => { console.error(m); process.exit(1); };
  setTimeout(() => fail("no answer from the bridge"), 5000);
  sock.on("error", () => fail("the bridge isn't running"));
  sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token: loadSecret("token") })));
  sock.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "welcome") return sock.send(JSON.stringify({ id: 1, method: "__reload" }));
    if (m.id === 1) { console.log(m.error || m.result); process.exit(m.error ? 1 : 0); }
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
  ext = null; // hub: extension socket
  extInfo = null;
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
  // "Get token" from an extension that isn't approved yet: code -> { origin, browser, sock, at, timer }
  pairRequests = new Map();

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
          if (this.ext && this.ext !== sock) this.ext.close(4002, "replaced by new connection");
          this.ext = sock;
          sock.gen = ++this.extGen;
          this.extOrigin = origin || null;
          this.extInfo = {
            version: msg.version, browser: msg.browser || "chromium", drivers: msg.drivers || ["cdp", "dom"],
            userAgent: msg.userAgent, connectedAt: new Date().toISOString(),
          };
          log("extension connected", msg.version || "");
        } else if (role !== "client") return sock.close(4003, "unknown role");
        sock.send(JSON.stringify({ type: "welcome", mode: "hub" }));
        return;
      }
      if (msg.type === "ping") return sock.send(JSON.stringify({ type: "pong" }));
      if (role === "extension" && msg.type === "state") {
        // The user pressed Pause or Resume in the popup (sent again on every new connection).
        if (this.ext === sock && this.extInfo) {
          if (!!msg.paused !== !!this.extInfo.paused) log(msg.paused ? "paused by the user" : "resumed by the user");
          this.extInfo.paused = !!msg.paused;
          const was = this.extInfo.share?.tabId, now = msg.share?.tabId;
          if (was !== now) log(now ? `the user shares only tab ${now} (${msg.share.host}), read-only` : "sharing ended");
          this.extInfo.share = msg.share || null;
        }
        return;
      }
      if (role === "extension") this.#onExtResponse(msg, sock.gen);
      else this.#onClientRequest(sock, msg);
    });
    sock.on("close", () => {
      clearTimeout(helloTimer);
      if (role === "extension" && sock.gen) {
        const current = this.ext === sock;
        if (current) { this.ext = null; log("extension disconnected"); }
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
      if (p.client.readyState === WebSocket.OPEN) p.client.send(JSON.stringify({ ...msg, id: p.origId }));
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

  #onClientRequest(client, msg) {
    if (msg.id == null || !msg.method) return;
    if (msg.method === "__status") {
      return client.send(JSON.stringify({ id: msg.id, result: this.#localStatus() }));
    }
    if (msg.method === "__pairing") {
      try { return client.send(JSON.stringify({ id: msg.id, result: this.#pairing(msg.params) })); }
      catch (e) { return client.send(JSON.stringify({ id: msg.id, error: e.message })); }
    }
    if (msg.method === "__yield") {
      const me = { stamp: STAMP, daemon: IS_DAEMON, pid: process.pid };
      const them = { stamp: Number(msg.params?.stamp) || 0, daemon: !!msg.params?.daemon, pid: msg.params?.pid };
      const yielded = outranks(them, me);
      client.send(JSON.stringify({ id: msg.id, result: { yielded, hub: me } }));
      if (yielded) setTimeout(() => this.#stepDown(them), 50);
      return;
    }
    if (!this.ext || this.ext.readyState !== WebSocket.OPEN) {
      return client.send(JSON.stringify({ id: msg.id, error: NOT_CONNECTED }));
    }
    const id = this.nextId++;
    const params = msg.params || {};
    // A little past the relay's own limit, so the relay normally reports the timeout itself.
    this.#track(id, { client, origId: msg.id, owner: params.__owner || null, method: msg.method, params, gen: this.ext.gen },
      callLimitMs(msg.method, params) + 2000);
    this.ext.send(JSON.stringify({ id, method: msg.method, params }));
  }

  #localStatus() {
    return {
      extensionConnected: !!this.ext, extension: this.extInfo, port: PORT, pairedExtensions: pairedList(),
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
    };
  }

  #connectHub() {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
    sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    sock.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === "welcome") { this.hubSock = sock; return; }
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
    const target = this.mode === "hub" ? this.ext : this.hubSock;
    // Not sent: nothing happened, and the error says so plainly.
    if (!target || target.readyState !== WebSocket.OPEN) {
      throw new Error(this.mode === "hub" ? NOT_CONNECTED : "Bridge hub not reachable yet (nothing was sent); try again in a few seconds.");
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

if (process.argv.includes("--daemon")) {
  const logFile = path.join(DIR, "daemon.log");
  const out = fs.createWriteStream(logFile, { flags: "a" });
  const origError = console.error;
  console.error = (...a) => {
    out.write(`${new Date().toISOString()} ${a.join(" ")}\n`);
    origError(...a);
  };
  process.on("uncaughtException", (e) => log("uncaught:", e.stack || e.message));
  await bridge.startDaemon();
  // Keep the process alive forever; the WebSocket server holds the event loop open.
  await new Promise(() => {});
}

// ---------------------------------------------------------------- MCP tools
// Tool definitions are re-sent to the model with every message, so they're hand-written JSON Schema
// (no generator boilerplate) with one short line each; shared conventions are stated once below.
const INSTRUCTIONS =
  "Drives the user's real browser. tabId defaults to the active tab. Elements are [N] refs from read_page/find. " +
  "click/type/key/hover/form_input report what changed on the page (new elements, text, navigation), so a screenshot " +
  "is rarely needed to check a result. x/y are pixels of the latest screenshot. Options every input tool also takes: " +
  "changes:false (skip the report), coords:\"css\" (x/y in CSS pixels), driver: auto|cdp (trusted input, Chromium)|dom (page events), " +
  "dialog:\"accept\"|\"dismiss\" (answers an alert/confirm/prompt the action opens; otherwise the result says how to answer it). " +
  "Fewest calls: a chat reply is find name -> click -> find the message box -> type {ref, text, submit:true, waitReply:60}, " +
  "which sends and returns their answer; then one type{...waitReply} per message. waitReply/wait timeout go up to 600 s. " +
  "An error saying \"outcome unknown\" means the action was sent but its answer was lost: it may have happened, so check the page " +
  "before repeating it. \"Paused by the user\" means they took over (a login, captcha or payment): wait for them to press " +
  "Resume, then read the page again (old refs are refused). If status shows sharing, only reads of that one tab work.";

const T = {
  tab: { type: "integer" }, ref: {}, str: { type: "string" }, num: { type: "number" },
  bool: { type: "boolean" }, driver: { enum: ["auto", "cdp", "dom"] }, coords: { enum: ["screenshot", "css"] },
};
const obj = (properties, required) => ({ type: "object", properties, ...(required ? { required } : {}) });
const at = { tabId: T.tab, ref: T.ref, x: T.num, y: T.num };
const TOOLS = [
  ["status", "Connection, browser and bridge state.", obj({})],
  ["tabs", "list (query filters), create (url; goes in the Remora tab group), close or select (tabId), close_mine (every tab you opened).",
    obj({ action: { enum: ["list", "create", "close", "select", "close_mine"] }, tabId: T.tab, url: T.str, query: T.str, active: T.bool })],
  ["navigate", 'Open a URL in a tab, or "back"/"forward". Waits for load.', obj({ url: T.str, tabId: T.tab }, ["url"])],
  ["read_page", 'Interactive elements in the viewport as [N] refs. scope "page": whole page; filter "all": add text; diff: only changes since last read.',
    obj({ tabId: T.tab, scope: { enum: ["viewport", "page"] }, filter: { enum: ["interactive", "all"] }, diff: T.bool, maxChars: T.num })],
  ["find", "Elements anywhere on the page whose role, name or text contains query.", obj({ query: T.str, tabId: T.tab }, ["query"])],
  ["get_page_text", 'Main text, 6000 chars at a time (offset continues; from "end" for the newest part of a chat or feed).',
    obj({ tabId: T.tab, offset: T.num, maxChars: T.num, from: { enum: ["start", "end"] } })],
  ["screenshot", "Viewport image of a tab on screen, 1024px wide (maxWidth 0: full size). ref: just that element. focus: bring a background tab to the front first. Identical images aren't resent unless force.",
    obj({ tabId: T.tab, ref: T.ref, maxWidth: T.num, quality: T.num, force: T.bool, focus: T.bool })],
  ["click", 'Click a ref or x/y. clickCount 2/3, button, modifiers "ctrl+shift".',
    obj({ ...at, button: { enum: ["left", "right", "middle"] }, clickCount: T.num, modifiers: T.str })],
  ["hover", "Move the mouse over a ref or x/y.", obj({ ...at })],
  ["type", "Type text: into ref (focused first) or the focused element; clear empties it first; submit presses Enter; waitReply (s) also returns the next new text (a reply).",
    obj({ text: T.str, ref: T.ref, clear: T.bool, submit: T.bool, waitReply: T.num, tabId: T.tab }, ["text"])],
  ["key", 'Keys, space-separated: "Enter", "ctrl+a Backspace", "shift+Tab".',
    obj({ keys: T.str, repeat: T.num, tabId: T.tab }, ["keys"])],
  ["scroll", "Wheel-scroll (direction, amount, at x/y), or bring a ref into view.",
    obj({ ...at, direction: { enum: ["up", "down", "left", "right"] }, amount: T.num })],
  ["form_input", "Set an input, select, checkbox or textarea by ref.",
    obj({ ref: T.ref, value: { type: ["string", "number", "boolean"] }, tabId: T.tab }, ["ref", "value"])],
  ["drag", "Drag a ref onto another ref (to), or to x/y: sortable lists, kanban cards, sliders, map pins.",
    obj({ ref: T.ref, to: T.ref, x: T.num, y: T.num, tabId: T.tab }, ["ref"])],
  ["upload", "Put files from this computer (absolute paths) into a file input, or the button that opens one, or drop them on a drop zone ref.",
    obj({ ref: T.ref, paths: { type: "array", items: T.str }, tabId: T.tab }, ["ref", "paths"])],
  ["javascript", "Run JS in the page; returns the last expression.", obj({ code: T.str, tabId: T.tab }, ["code"])],
  ["console_messages", "Console output and errors of a tab the user is recording (popup: Record this tab); otherwise it says how.",
    obj({ tabId: T.tab, onlyErrors: T.bool, pattern: T.str, limit: T.num, clear: T.bool })],
  ["network", 'Requests of a tab the user is recording: [id] method status type size time url. filter (URL part), types ("xhr,fetch"), onlyErrors; id: that response body, if the user kept bodies.',
    obj({ tabId: T.tab, filter: T.str, types: T.str, onlyErrors: T.bool, limit: T.num, clear: T.bool, id: T.str })],
  ["wait", "Wait seconds; until text/selector appears (gone: disappears) or the URL contains url; or change: until new text appears, returning it. timeout in s.",
    obj({ tabId: T.tab, seconds: T.num, text: T.str, selector: T.str, url: T.str, gone: T.bool, change: T.bool, timeout: T.num })],
  ["batch", 'Several calls in order, e.g. [{"tool":"click","args":{"ref":3}},{"tool":"type","args":{"text":"hi"}}]. Only the last reports changes; stops at the first error.',
    obj({ steps: { type: "array", items: obj({ tool: T.str, args: { type: "object" } }, ["tool"]) } }, ["steps"])],
].map(([name, description, inputSchema]) => ({ name, description, inputSchema }));
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));
const CHANGE_TOOLS = new Set(["click", "hover", "type", "key", "form_input", "upload", "drag"]);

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
  if (!TOOL_NAMES.has(name)) throw new Error(`Unknown tool ${name}`);
  if (name === "status") return text(await bridge.call("__status"));
  if (name === "batch") return runBatch(args.steps);
  if (name === "upload") {
    const { paths, ...rest } = args;
    return text(await bridge.call("upload", { ...rest, files: readUploads(paths) }));
  }
  if (name === "screenshot") {
    const r = await bridge.call("screenshot", args);
    if (r.unchanged) return text(`unchanged since the last screenshot of tab ${r.tabId} (force: true resends it)`);
    const note = r.element
      ? `element [${r.element}] ${r.width}x${r.height}; act on it by ref`
      : `tab ${r.tabId} ${r.width}x${r.height}` + (r.scale < 1 ? ` (viewport ${r.cssWidth}x${r.cssHeight} scaled; x/y in image pixels work)` : "");
    return { content: [{ type: "image", data: r.data, mimeType: "image/jpeg" }, { type: "text", text: `${r.switched || ""}${note} via ${r.driver}` }] };
  }
  return text(await bridge.call(name, args));
}

async function runBatch(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new Error("batch needs steps: [{tool, args}]");
  if (steps.length > 25) throw new Error("batch takes at most 25 steps");
  const content = [];
  for (let i = 0; i < steps.length; i++) {
    const { tool: name, args = {} } = steps[i] || {};
    const last = i === steps.length - 1;
    const stepArgs = !last && CHANGE_TOOLS.has(name) && args.changes === undefined ? { ...args, changes: false } : args;
    try {
      if (name === "batch") throw new Error("batch can't contain batch");
      const r = await runTool(name, stepArgs);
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

const mcp = new Server({ name: "remora", version: "0.4.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    return await runTool(req.params.name, req.params.arguments ?? {});
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
  }
});

// ---------------------------------------------------------------- main
await bridge.start();
await mcp.connect(new StdioServerTransport());
log(`MCP server ready (${bridge.mode})`);
