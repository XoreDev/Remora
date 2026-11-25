#!/usr/bin/env node
// Agent Bridge — MCP server (stdio) <-> browser extension (localhost WebSocket).
//
// The first instance binds 127.0.0.1:PORT and becomes the "hub" the extension connects to.
// Later instances (other Claude sessions) find the port taken and relay through the hub.
// All logging goes to stderr: stdout is the MCP channel.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const PORT = Number(process.env.OPERA_BRIDGE_PORT || 17345);
const CALL_TIMEOUT_MS = 60_000;
const DIR = process.env.OPERA_BRIDGE_DIR || path.join(os.homedir(), ".opera-bridge");
const PAIRED_FILE = path.join(DIR, "paired.json");
const EXTENSION_ORIGIN = /^(chrome|opera|moz|safari-web)-extension:\/\/[^/]+$/;

const log = (...a) => console.error("[opera-bridge]", ...a);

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
const extTokenOk = (t) => same(t, EXT_TOKEN) || same(t, TOKEN);

function recordPairing(origin, browser) {
  let paired = [];
  try { paired = JSON.parse(fs.readFileSync(PAIRED_FILE, "utf8")); } catch {}
  const entry = paired.find((p) => p.origin === origin);
  if (entry) Object.assign(entry, { browser, lastPaired: new Date().toISOString() });
  else paired.push({ origin, browser, firstPaired: new Date().toISOString(), lastPaired: new Date().toISOString() });
  fs.writeFileSync(PAIRED_FILE, JSON.stringify(paired, null, 2));
  return paired;
}
function pairedList() {
  try { return JSON.parse(fs.readFileSync(PAIRED_FILE, "utf8")); } catch { return []; }
}

// ---------------------------------------------------------------- bridge
class Bridge {
  mode = "starting"; // "hub" | "relay"
  ext = null; // hub: extension socket
  extInfo = null;
  hubSock = null; // relay: socket to hub
  nextId = 1;
  pending = new Map(); // id -> { resolve, reject, timer } | { client, origId }

  // Daemon: hub only, no MCP. If a Claude session currently holds the port, keep trying
  // to take it over (that session's hub will exit eventually and relays re-home to us).
  async startDaemon() {
    for (;;) {
      try {
        await this.#listen();
        this.mode = "hub";
        log(`daemon hub listening on 127.0.0.1:${PORT}`);
        return;
      } catch (e) {
        if (e.code !== "EADDRINUSE") throw e;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  async start() {
    try {
      await this.#listen();
      this.mode = "hub";
      log(`hub listening on 127.0.0.1:${PORT}`);
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
      this.mode = "relay";
      log(`port ${PORT} in use, relaying through existing hub`);
      this.#connectHub();
    }
  }

  #listen() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((_, res) => { res.writeHead(404); res.end(); });
      server.once("error", reject);
      server.listen(PORT, "127.0.0.1", () => {
        server.off("error", reject);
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
          recordPairing(origin, String(msg.browser || "unknown"));
          log(`paired extension ${origin} (${msg.browser || "unknown"})`);
          sock.send(JSON.stringify({ type: "paired", token: EXT_TOKEN }));
          return sock.close(1000, "paired");
        }
        if (msg.type !== "hello") {
          log(`refused ${origin || "connection"}: expected hello or pair, got ${String(msg.type).slice(0, 20)}`);
          return sock.close(4001, "bad token");
        }
        role = msg.role;
        const ok = role === "extension" ? extTokenOk(msg.token) : tokenOk(msg.token);
        if (!ok) {
          log(`refused ${role} ${origin || ""}: wrong token`);
          return sock.close(4001, "bad token");
        }
        clearTimeout(helloTimer);
        if (role === "extension") {
          if (this.ext && this.ext !== sock) this.ext.close(4002, "replaced by new connection");
          this.ext = sock;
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
      if (role === "extension") this.#onExtResponse(msg);
      else this.#onClientRequest(sock, msg);
    });
    sock.on("close", () => {
      clearTimeout(helloTimer);
      if (role === "extension" && this.ext === sock) {
        this.ext = null;
        log("extension disconnected");
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          this.#settle(p, { error: "Browser extension disconnected mid-call" });
        }
      }
    });
    sock.on("error", () => {});
  }

  #settle(p, msg) {
    if (p.client) {
      if (p.client.readyState === WebSocket.OPEN) p.client.send(JSON.stringify({ ...msg, id: p.origId }));
    } else {
      clearTimeout(p.timer);
      msg.error != null ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
    }
  }

  #onExtResponse(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    this.#settle(p, msg);
  }

  #onClientRequest(client, msg) {
    if (msg.id == null || !msg.method) return;
    if (msg.method === "__status") {
      return client.send(JSON.stringify({ id: msg.id, result: this.#localStatus() }));
    }
    if (!this.ext) {
      return client.send(JSON.stringify({ id: msg.id, error: NOT_CONNECTED }));
    }
    const id = this.nextId++;
    this.pending.set(id, { client, origId: msg.id });
    this.ext.send(JSON.stringify({ id, method: msg.method, params: msg.params }));
  }

  #localStatus() {
    return { extensionConnected: !!this.ext, extension: this.extInfo, port: PORT, pairedExtensions: pairedList() };
  }

  #connectHub() {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
    sock.on("open", () => sock.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    sock.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg.type === "welcome") { this.hubSock = sock; return; }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      this.#settle(p, msg);
    });
    sock.on("close", async () => {
      if (this.hubSock === sock) this.hubSock = null;
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        this.#settle(p, { error: "lost connection to bridge hub" });
      }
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
    if (!target) throw new Error(this.mode === "hub" ? NOT_CONNECTED : "Bridge hub not reachable yet; retry in a few seconds.");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${CALL_TIMEOUT_MS / 1000}s`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      target.send(JSON.stringify({ id, method, params }));
    });
  }
}

const NOT_CONNECTED =
  "The browser extension is not connected. Make sure 'Agent Bridge' is enabled in your browser's extensions page " +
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
const mcp = new McpServer({ name: "agent-bridge", version: "0.2.0" });

const asText = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });

function tool(name, description, shape, handler) {
  mcp.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      return await handler(args ?? {});
    } catch (e) {
      return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
    }
  });
}
const forward = (method) => async (args) => asText(await bridge.call(method, args));

const tabId = z.number().int().optional().describe("Tab id from tabs_list. Omit for the active tab of the focused window.");
const ref = z.string().describe('Element ref from read_page/find, e.g. "ref_12".');
const driver = z.enum(["auto", "cdp", "dom"]).optional().describe(
  'Input method. "cdp" = trusted input via the debugger (Chromium only), "dom" = page events (every browser). Default: the extension setting, normally auto.');

tool("status", "Check whether the browser extension is connected, which browser it is, and which input drivers it has.", {}, forward("__status"));

tool("tabs_list", "List open browser tabs (id, title, url, active, windowId).", {}, forward("tabs_list"));

tool("tabs_create", "Open a new tab, optionally at a URL. Waits for load.", {
  url: z.string().optional(),
  active: z.boolean().optional().describe("Bring the tab to front (default true)."),
}, forward("tabs_create"));

tool("tabs_close", "Close a tab.", { tabId: z.number().int() }, forward("tabs_close"));

tool("tabs_select", "Bring a tab to the front.", { tabId: z.number().int() }, forward("tabs_select"));

tool("navigate", 'Navigate a tab to a URL, or "back"/"forward". Waits for the page to finish loading.', {
  url: z.string(),
  tabId,
}, forward("navigate"));

tool("get_page_text", "Visible text of the page (main/article first, else body).", {
  tabId,
  maxChars: z.number().int().optional().describe("Default 50000."),
}, forward("get_page_text"));

tool("read_page", "Page structure as lines tagged [ref_N] for interactive elements, usable with click/form_input. Top frame only.", {
  tabId,
  filter: z.enum(["interactive", "all"]).optional().describe("'interactive' (default) or 'all' (adds headings, text, images)."),
  maxChars: z.number().int().optional().describe("Default 40000."),
}, forward("read_page"));

tool("find", "Find elements whose role/name/text contains the query (case-insensitive). Returns [ref_N] lines.", {
  query: z.string(),
  tabId,
}, forward("find"));

tool("screenshot", "Screenshot the visible viewport. Image pixels equal CSS pixels, so its coordinates can be passed to click/scroll. Brings the tab to front.", {
  tabId,
  driver,
  quality: z.number().int().min(10).max(100).optional().describe("JPEG quality, default 70."),
}, async (args) => {
  const r = await bridge.call("screenshot", args);
  return {
    content: [
      { type: "image", data: r.data, mimeType: "image/jpeg" },
      { type: "text", text: `tab ${r.tabId}: ${r.width}x${r.height} CSS px, url ${r.url}, via ${r.driver}` },
    ],
  };
});

tool("click", "Click an element by ref, or at viewport coordinates (CSS px, as in screenshot).", {
  tabId,
  driver,
  ref: ref.optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  clickCount: z.number().int().min(1).max(3).optional().describe("2 = double click, 3 = triple click."),
  modifiers: z.string().optional().describe('e.g. "ctrl", "shift", "ctrl+shift".'),
}, forward("click"));

tool("hover", "Move the mouse over an element (ref) or coordinates.", {
  tabId,
  driver,
  ref: ref.optional(),
  x: z.number().optional(),
  y: z.number().optional(),
}, forward("hover"));

tool("type", "Type text into the focused element (click it first).", {
  text: z.string(),
  tabId,
  driver,
}, forward("type"));

tool("key", 'Press keys. Space-separated combos, e.g. "Enter", "ctrl+a Backspace", "shift+Tab".', {
  keys: z.string(),
  repeat: z.number().int().min(1).max(100).optional(),
  tabId,
  driver,
}, forward("key"));

tool("scroll", "Scroll with the mouse wheel at a point (default: viewport center), or scroll an element ref into view.", {
  tabId,
  driver,
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().int().min(1).max(20).optional().describe("Wheel ticks, default 3."),
  x: z.number().optional(),
  y: z.number().optional(),
  ref: ref.optional().describe("If given, scrolls this element into view instead."),
}, forward("scroll"));

tool("form_input", "Set the value of an input/textarea/select/checkbox/contenteditable by ref, firing input+change events.", {
  ref,
  value: z.union([z.string(), z.number(), z.boolean()]),
  tabId,
}, forward("form_input"));

tool("javascript", "Evaluate JavaScript in the page (main world, REPL semantics, top-level await). Returns the last expression as JSON. For inspection/debugging.", {
  code: z.string(),
  tabId,
  driver,
}, forward("javascript"));

tool("console_messages", "Console output and uncaught errors captured since the bridge attached to the tab.", {
  tabId,
  driver,
  onlyErrors: z.boolean().optional(),
  pattern: z.string().optional(),
  limit: z.number().int().optional().describe("Default 50."),
  clear: z.boolean().optional(),
}, forward("console_messages"));

tool("wait", "Wait a number of seconds (max 10).", {
  seconds: z.number().min(0).max(10),
}, async ({ seconds }) => {
  await new Promise((r) => setTimeout(r, seconds * 1000));
  return asText(`waited ${seconds}s`);
});

// ---------------------------------------------------------------- main
await bridge.start();
await mcp.connect(new StdioServerTransport());
log(`MCP server ready (${bridge.mode})`);
