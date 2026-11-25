// GX Agent Bridge — service worker.
// Connects to the local MCP hub (ws://127.0.0.1:PORT), authenticates with a token,
// and executes browser commands it receives.

import { snapshotPage, refCenter, pageText, setValue, scrollRefIntoView } from "./page.js";

const DEFAULT_PORT = 17345;

// ------------------------------------------------------------------ connection
let ws = null;
let state = { status: "disconnected", detail: "", since: Date.now() };
let reconnectTimer = null;
let pingTimer = null;

async function getConfig() {
  const c = await chrome.storage.local.get(["token", "port", "enabled"]);
  return { token: c.token || "", port: Number(c.port) || DEFAULT_PORT, enabled: c.enabled !== false };
}

let retryDelay = 1000;
const MAX_RETRY = 15_000;

function setState(status, detail = "") {
  if (state.status === status && state.detail === detail) return;
  state = { status, detail, since: Date.now() };
  const badge = {
    connected: ["ON", "#1a7f37"], waiting: ["…", "#9a6700"],
    "bad-token": ["KEY", "#b42318"], "no-token": ["KEY", "#b42318"],
  }[status];
  chrome.action.setBadgeText({ text: badge ? badge[0] : "" });
  if (badge) chrome.action.setBadgeBackgroundColor({ color: badge[1] });
  chrome.runtime.sendMessage({ type: "state", state }).catch(() => {});
}

function scheduleReconnect(ms = 3000) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}

async function connect() {
  clearTimeout(reconnectTimer);
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const { token, port, enabled } = await getConfig();
  if (!enabled) return setState("off", "Press Connect to let Claude control this browser");
  if (!token) return setState("no-token", "Paste the token from ~/.opera-bridge/token");

  // While already waiting for the bridge, retries stay silent (no Connecting flicker).
  if (state.status !== "waiting") setState("connecting");
  const sock = new WebSocket(`ws://127.0.0.1:${port}`);
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({
      type: "hello", role: "extension", token,
      version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent,
    }));
    clearInterval(pingTimer);
    // Traffic every 20s keeps the MV3 service worker alive while connected.
    pingTimer = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('{"type":"ping"}'), 20_000);
  };
  sock.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "welcome") {
      if (ws !== sock) return;
      retryDelay = 1000;
      return setState("connected");
    }
    if (msg.type === "pong" || msg.id == null || !msg.method) return;
    let reply;
    try {
      reply = { id: msg.id, result: await handle(msg.method, msg.params || {}) };
    } catch (e) {
      reply = { id: msg.id, error: String(e?.message || e) };
    }
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
  };
  sock.onclose = (ev) => {
    // A socket we already replaced (e.g. Reconnect pressed repeatedly) must not touch current state.
    if (ws !== sock) return;
    clearInterval(pingTimer);
    ws = null;
    if (ev.code === 4001) return setState("bad-token", "Token rejected by the bridge server");
    if (ev.code === 4002) return setState("replaced", "Another Opera window/profile took over the bridge");
    setState("waiting", "Bridge not running yet. Retrying automatically.");
    scheduleReconnect(retryDelay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY);
  };
  sock.onerror = () => {};
}

chrome.alarms.create("gx-bridge-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => a.name === "gx-bridge-reconnect" && connect());
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
function reconnect() {
  const old = ws;
  ws = null; // detach first so the old socket's onclose is ignored
  clearInterval(pingTimer);
  clearTimeout(reconnectTimer);
  retryDelay = 1000;
  old?.close(1000, "client disconnect");
  connect();
}
chrome.storage.onChanged.addListener(reconnect);
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "getState") sendResponse(state);
  if (msg?.type === "reconnect") { reconnect(); sendResponse(true); }
  if (msg?.type === "setEnabled") {
    // Persisted: Disconnect survives Opera restarts until Connect is pressed.
    if (!msg.enabled) for (const tabId of [...attached]) chrome.debugger.detach({ tabId }).catch(() => {});
    chrome.storage.local.set({ enabled: !!msg.enabled }).then(() => sendResponse(true));
    return true;
  }
});
// Debug hooks (reachable from the service worker console / e2e test).
self.gxReconnect = reconnect;
self.gxState = () => state;
connect();

// ------------------------------------------------------------------ helpers
async function resolveTab(tabId) {
  if (tabId != null) return chrome.tabs.get(tabId);
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (t) return t;
  const [any] = await chrome.tabs.query({ active: true });
  if (!any) throw new Error("No active tab found");
  return any;
}

function assertScriptable(tab) {
  if (/^(chrome|opera|edge|about|devtools|chrome-extension|opera-extension):/.test(tab.url || "") ||
      /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|addons\.opera\.com)/.test(tab.url || "")) {
    throw new Error(`Cannot control browser-internal page ${tab.url}. Navigate to a normal web page first.`);
  }
}

function waitForLoad(tabId, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(await chrome.tabs.get(tabId).catch(() => null));
    };
    const listener = (id, info) => id === tabId && info.status === "complete" && finish();
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => t.status === "complete" && !t.pendingUrl && setTimeout(finish, 300)).catch(finish);
  });
}

const tabInfo = (t) => t && ({ tabId: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, status: t.status });

async function inject(tabId, func, args = []) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r?.result;
}

const normRef = (r) => String(r).replace(/^ref_/, "");

// ------------------------------------------------------------------ debugger (CDP)
const attached = new Set();
const consoleBuf = new Map(); // tabId -> [{level, text, ts, url}]

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    // After a service-worker restart we may still be attached from before.
    const targets = await chrome.debugger.getTargets();
    const ours = targets.find((t) => t.tabId === tabId && t.attached && t.extensionId === chrome.runtime.id);
    if (!ours) throw new Error(`Could not attach to tab ${tabId}: ${e.message}`);
  }
  attached.add(tabId);
  await cdp(tabId, "Runtime.enable").catch(() => {});
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

chrome.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
chrome.tabs.onRemoved.addListener((id) => { attached.delete(id); consoleBuf.delete(id); });
chrome.debugger.onEvent.addListener((src, method, p) => {
  let entry;
  if (method === "Runtime.consoleAPICalled") {
    entry = {
      level: p.type,
      text: p.args.map((a) => a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : (a.description || a.type)).join(" "),
      url: p.stackTrace?.callFrames?.[0]?.url,
    };
  } else if (method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails;
    entry = { level: "error", text: d.exception?.description || d.text, url: d.url };
  } else return;
  entry.ts = new Date().toISOString();
  const buf = consoleBuf.get(src.tabId) || [];
  buf.push(entry);
  if (buf.length > 500) buf.shift();
  consoleBuf.set(src.tabId, buf);
});

async function controlledTab(tabId) {
  const tab = await resolveTab(tabId);
  assertScriptable(tab);
  await attach(tab.id);
  return tab;
}

async function point(tab, { ref, x, y }) {
  if (ref != null) {
    const c = await inject(tab.id, refCenter, [normRef(ref), true]);
    if (!c) throw new Error(`ref ${ref} not found on the page; call read_page or find again`);
    return c;
  }
  if (x == null || y == null) throw new Error("Pass either ref or both x and y");
  return { x, y };
}

const MOD_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, win: 4, windows: 4, shift: 8 };
function parseMods(s) {
  return (s || "").toLowerCase().split("+").filter(Boolean).reduce((m, k) => {
    if (!(k in MOD_BITS)) throw new Error(`Unknown modifier "${k}"`);
    return m | MOD_BITS[k];
  }, 0);
}

const KEYS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
};
for (let i = 1; i <= 12; i++) KEYS["f" + i] = { key: "F" + i, code: "F" + i, keyCode: 111 + i };
const EDIT_COMMANDS = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo", y: "redo" };

function keyDef(name) {
  const k = KEYS[name.toLowerCase()];
  if (k) return { ...k };
  if ([...name].length === 1) {
    const up = name.toUpperCase();
    const code = /[a-z]/i.test(name) ? "Key" + up : /\d/.test(name) ? "Digit" + name : "";
    return { key: name, code, keyCode: /[a-z\d]/i.test(name) ? up.charCodeAt(0) : 0, text: name };
  }
  throw new Error(`Unknown key "${name}"`);
}

async function pressCombo(tabId, combo) {
  const parts = combo.split("+");
  const main = parts.pop() || "+";
  const modifiers = parseMods(parts.join("+"));
  const k = keyDef(main);
  const commandMods = modifiers & (2 | 4);
  const base = { modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
  const down = { ...base, type: k.text && !commandMods ? "keyDown" : "rawKeyDown" };
  if (k.text && !commandMods) { down.text = (modifiers & 8) ? k.text.toUpperCase() : k.text; down.unmodifiedText = k.text; }
  if (commandMods && EDIT_COMMANDS[k.key.toLowerCase()]) down.commands = [EDIT_COMMANDS[k.key.toLowerCase()]];
  await cdp(tabId, "Input.dispatchKeyEvent", down);
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

// ------------------------------------------------------------------ commands
const handlers = {
  async tabs_list() {
    const tabs = await chrome.tabs.query({});
    return tabs.map(tabInfo);
  },

  async tabs_create({ url, active = true }) {
    const t = await chrome.tabs.create({ url: url ? fixUrl(url) : undefined, active });
    return tabInfo(url ? await waitForLoad(t.id) : t);
  },

  async tabs_close({ tabId }) {
    await chrome.tabs.remove(tabId);
    return `closed tab ${tabId}`;
  },

  async tabs_select({ tabId }) {
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
    return tabInfo(t);
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    if (url === "back") await chrome.tabs.goBack(tab.id);
    else if (url === "forward") await chrome.tabs.goForward(tab.id);
    else await chrome.tabs.update(tab.id, { url: fixUrl(url) });
    await new Promise((r) => setTimeout(r, 150));
    return tabInfo(await waitForLoad(tab.id));
  },

  async get_page_text({ tabId, maxChars = 50_000 }) {
    const tab = await resolveTab(tabId);
    assertScriptable(tab);
    return inject(tab.id, pageText, [maxChars]);
  },

  async read_page({ tabId, filter = "interactive", maxChars = 40_000 }) {
    const tab = await resolveTab(tabId);
    assertScriptable(tab);
    return `tabId: ${tab.id}\n` + await inject(tab.id, snapshotPage, [filter, null, maxChars]);
  },

  async find({ query, tabId }) {
    const tab = await resolveTab(tabId);
    assertScriptable(tab);
    return `tabId: ${tab.id}\n` + await inject(tab.id, snapshotPage, ["all", query, 20_000]);
  },

  async screenshot({ tabId, quality = 70 }) {
    const tab = await controlledTab(tabId);
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((r) => setTimeout(r, 300));
    }
    const m = await cdp(tab.id, "Page.getLayoutMetrics");
    const vv = m.cssVisualViewport;
    const { result } = await cdp(tab.id, "Runtime.evaluate", { expression: "devicePixelRatio", returnByValue: true });
    const dpr = result.value || 1;
    const shot = await cdp(tab.id, "Page.captureScreenshot", {
      format: "jpeg", quality,
      // scale 1/dpr => one image pixel per CSS pixel, so screenshot coords == click coords.
      clip: { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale: 1 / dpr },
    });
    return { tabId: tab.id, url: tab.url, data: shot.data, width: Math.round(vv.clientWidth), height: Math.round(vv.clientHeight) };
  },

  async click({ tabId, ref, x, y, button = "left", clickCount = 1, modifiers }) {
    const tab = await controlledTab(tabId);
    const p = await point(tab, { ref, x, y });
    const mods = parseMods(modifiers);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, modifiers: mods });
    for (let i = 1; i <= clickCount; i++) {
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button, clickCount: i, modifiers: mods });
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, clickCount: i, modifiers: mods });
    }
    return `clicked ${ref ? "ref " + ref : ""} at (${Math.round(p.x)}, ${Math.round(p.y)}) in tab ${tab.id}`;
  },

  async hover({ tabId, ref, x, y }) {
    const tab = await controlledTab(tabId);
    const p = await point(tab, { ref, x, y });
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    return `hovering at (${Math.round(p.x)}, ${Math.round(p.y)})`;
  },

  async type({ text, tabId }) {
    const tab = await controlledTab(tabId);
    await cdp(tab.id, "Input.insertText", { text });
    return `typed ${text.length} chars`;
  },

  async key({ keys, repeat = 1, tabId }) {
    const tab = await controlledTab(tabId);
    const combos = keys.trim().split(/\s+/);
    for (let r = 0; r < repeat; r++) for (const c of combos) await pressCombo(tab.id, c);
    return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""}`;
  },

  async scroll({ tabId, direction = "down", amount = 3, x, y, ref }) {
    if (ref != null) {
      const tab = await resolveTab(tabId);
      assertScriptable(tab);
      if (!await inject(tab.id, scrollRefIntoView, [normRef(ref)])) throw new Error(`ref ${ref} not found`);
      return `scrolled ref ${ref} into view`;
    }
    const tab = await controlledTab(tabId);
    if (x == null || y == null) {
      const vv = (await cdp(tab.id, "Page.getLayoutMetrics")).cssVisualViewport;
      x ??= vv.clientWidth / 2;
      y ??= vv.clientHeight / 2;
    }
    const d = amount * 100;
    const delta = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] }[direction];
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: delta[0], deltaY: delta[1] });
    return `scrolled ${direction} ${amount}`;
  },

  async form_input({ ref, value, tabId }) {
    const tab = await resolveTab(tabId);
    assertScriptable(tab);
    const r = await inject(tab.id, setValue, [normRef(ref), value]);
    if (!r?.ok) throw new Error(r?.error || "form_input failed");
    return `set ref ${ref}`;
  },

  async javascript({ code, tabId }) {
    const tab = await controlledTab(tabId);
    const r = await cdp(tab.id, "Runtime.evaluate", {
      expression: code, awaitPromise: true, returnByValue: true, replMode: true, userGesture: true, timeout: 30_000,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value !== undefined ? r.result.value : (r.result.description ?? r.result.type);
  },

  async console_messages({ tabId, onlyErrors, pattern, limit = 50, clear }) {
    const tab = await controlledTab(tabId);
    let buf = consoleBuf.get(tab.id) || [];
    if (onlyErrors) buf = buf.filter((e) => e.level === "error");
    if (pattern) buf = buf.filter((e) => e.text.includes(pattern));
    const out = buf.slice(-limit);
    if (clear) consoleBuf.set(tab.id, []);
    return out.length ? out : "No console messages captured yet (capture starts when the bridge first attaches to the tab).";
  },
};

function fixUrl(url) {
  return /^[a-z][a-z\d+.-]*:/i.test(url) ? url : "https://" + url;
}

async function handle(method, params) {
  const h = handlers[method];
  if (!h) throw new Error(`Unknown method ${method}`);
  return h(params);
}
