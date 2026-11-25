// Agent Bridge — background script (service worker on Chromium, event page on Firefox/Safari).
// Connects to the local MCP hub (ws://127.0.0.1:PORT), authenticates with a token,
// and executes browser commands it receives.
//
// Input goes through one of two drivers:
//   cdp — chrome.debugger, trusted input (Chromium only)
//   dom — page events + default actions (every browser)
// "auto" picks cdp where it exists. Users can force one in the popup; each call can override it.

import { api, BROWSER, HAS_DEBUGGER, assertScriptable } from "./platform.js";
import { snapshotPage, refCenter, pageText, setValue, scrollRefIntoView } from "./page.js";
import { domInput, runUserCode, readConsole, viewportInfo } from "./dom.js";

const DEFAULT_PORT = 17345;
const CONFIG_KEYS = ["token", "port", "enabled"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ connection
let ws = null;
let state = { status: "disconnected", detail: "", since: Date.now() };
let reconnectTimer = null;
let pingTimer = null;
let connectGen = 0;

async function getConfig() {
  const c = await api.storage.local.get(CONFIG_KEYS);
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
  api.action.setBadgeText({ text: badge ? badge[0] : "" });
  if (badge) api.action.setBadgeBackgroundColor({ color: badge[1] });
  api.runtime.sendMessage({ type: "state", state }).catch(() => {});
}

function scheduleReconnect(ms = 3000) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}

async function connect() {
  clearTimeout(reconnectTimer);
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  // Several connect() calls can overlap while getConfig() is pending (e.g. Reconnect pressed
  // repeatedly). Only the newest may open a socket, or a stale one can replace it on the server.
  const gen = ++connectGen;
  const { token, port, enabled } = await getConfig();
  if (gen !== connectGen) return;
  if (!enabled) return setState("off", "Press Connect to let your AI agent control this browser");
  if (!token) return setState("no-token", "Press Get token to pair with the bridge on this computer");

  // While already waiting for the bridge, retries stay silent (no Connecting flicker).
  if (state.status !== "waiting") setState("connecting");
  const sock = new WebSocket(`ws://127.0.0.1:${port}`);
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({
      type: "hello", role: "extension", token,
      version: api.runtime.getManifest().version, userAgent: navigator.userAgent,
      browser: BROWSER, drivers: HAS_DEBUGGER ? ["cdp", "dom"] : ["dom"],
    }));
    clearInterval(pingTimer);
    // Traffic every 20s keeps the background alive while connected. The API call also
    // resets the idle timer of Firefox/Safari event pages.
    pingTimer = setInterval(() => {
      if (sock.readyState === WebSocket.OPEN) sock.send('{"type":"ping"}');
      api.runtime.getPlatformInfo?.().catch?.(() => {});
    }, 20_000);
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
    if (ev.code === 4002) return setState("replaced", "Another browser window/profile took over the bridge");
    setState("waiting", "Bridge not running yet. Retrying automatically.");
    scheduleReconnect(retryDelay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY);
  };
  sock.onerror = () => {};
}

api.alarms.create("gx-bridge-reconnect", { periodInMinutes: 0.5 });
api.alarms.onAlarm.addListener((a) => a.name === "gx-bridge-reconnect" && connect());
// "Connect automatically when the browser opens" (autoConnect, default on). Applied once per
// browser session: on, it connects even if Disconnect was pressed last time; off, it starts
// disconnected until Connect is pressed. storage.session is empty again after every browser start,
// so it tells a fresh browser session apart from the background script merely waking up.
let startupApplied = false;
async function applyStartupPolicy() {
  if (startupApplied) return;
  startupApplied = true;
  if (api.storage.session) {
    const { started } = await api.storage.session.get("started");
    if (started) return;
    await api.storage.session.set({ started: true });
  }
  const { autoConnect, enabled } = await api.storage.local.get(["autoConnect", "enabled"]);
  const want = autoConnect !== false;
  if ((enabled !== false) !== want) await api.storage.local.set({ enabled: want });
}
api.runtime.onStartup.addListener(() => applyStartupPolicy().finally(connect));
api.runtime.onInstalled.addListener(async ({ reason }) => {
  connect();
  syncConsoleHook();
  // First install with no token: open the settings page in a tab so the user has somewhere to paste it
  // (and, on Firefox/Safari, to grant site access).
  if (reason === "install" && !(await getConfig()).token) {
    api.tabs.create({ url: api.runtime.getURL("popup.html?setup=1") }).catch(() => {});
  }
});
function reconnect() {
  const old = ws;
  ws = null; // detach first so the old socket's onclose is ignored
  clearInterval(pingTimer);
  clearTimeout(reconnectTimer);
  retryDelay = 1000;
  old?.close(1000, "client disconnect");
  connect();
}
api.storage.onChanged.addListener((changes) => {
  if (CONFIG_KEYS.some((k) => k in changes)) reconnect();
  if ("driver" in changes) syncConsoleHook();
});
api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "getState") sendResponse({ ...state, browser: BROWSER, hasDebugger: HAS_DEBUGGER });
  if (msg?.type === "reconnect") { reconnect(); sendResponse(true); }
  if (msg?.type === "pair") {
    pair().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "setEnabled") {
    // Persisted: Disconnect survives browser restarts until Connect is pressed.
    if (!msg.enabled) detachAll();
    api.storage.local.set({ enabled: !!msg.enabled }).then(() => sendResponse(true));
    return true;
  }
});
// "Get token" button: ask the local bridge for the extension-only key. The browser sends this
// extension's origin with the request, which is how the bridge knows it isn't a web page.
async function pair() {
  const { port } = await getConfig();
  const token = await new Promise((resolve, reject) => {
    let sock;
    try { sock = new WebSocket(`ws://127.0.0.1:${port}`); } catch (e) { return reject(e); }
    const timer = setTimeout(() => { sock.close(); reject(new Error("The bridge didn't answer. Is your AI tool (or the bridge) running?")); }, 5000);
    sock.onopen = () => sock.send(JSON.stringify({ type: "pair", browser: BROWSER }));
    sock.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "paired" && msg.token) { clearTimeout(timer); resolve(msg.token); sock.close(); }
    };
    sock.onclose = (ev) => {
      clearTimeout(timer);
      reject(new Error(ev.code === 4004
        ? "The bridge only gives tokens to browser extensions."
        : "Couldn't reach the bridge on this computer. Start your AI tool (or the bridge) and try again."));
    };
    sock.onerror = () => {};
  });
  await api.storage.local.set({ token }); // triggers reconnect() through storage.onChanged
  return { ok: true, token };
}

// Debug hooks (reachable from the background console / e2e test).
self.gxReconnect = reconnect;
self.gxState = () => state;
// Without storage.session (older browsers) only onStartup marks a new browser session.
(api.storage.session ? applyStartupPolicy() : Promise.resolve()).catch(() => {}).finally(connect);
syncConsoleHook();

// ------------------------------------------------------------------ helpers
async function resolveTab(tabId) {
  if (tabId != null) return api.tabs.get(tabId);
  const [t] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  if (t) return t;
  const [any] = await api.tabs.query({ active: true });
  if (!any) throw new Error("No active tab found");
  return any;
}

async function scriptableTab(tabId) {
  const tab = await resolveTab(tabId);
  assertScriptable(tab);
  return tab;
}

function waitForLoad(tabId, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      api.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(await api.tabs.get(tabId).catch(() => null));
    };
    const listener = (id, info) => id === tabId && info.status === "complete" && finish();
    const timer = setTimeout(finish, timeoutMs);
    api.tabs.onUpdated.addListener(listener);
    api.tabs.get(tabId).then((t) => t.status === "complete" && !t.pendingUrl && setTimeout(finish, 300)).catch(finish);
  });
}

const tabInfo = (t) => t && ({ tabId: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, status: t.status });

async function inject(tabId, func, args = [], world) {
  const [r] = await api.scripting.executeScript({ target: { tabId }, func, args, ...(world ? { world } : {}) });
  return r?.result;
}

const normRef = (r) => String(r).replace(/^ref_/, "");

async function pickDriver(requested) {
  let want = requested;
  if (!want || want === "auto") want = (await api.storage.local.get("driver")).driver || "auto";
  if (want === "cdp") {
    if (!HAS_DEBUGGER) throw new Error(`The cdp driver needs a debugger API, which ${BROWSER} doesn't give extensions. Use driver "dom".`);
    return "cdp";
  }
  if (want === "dom") return "dom";
  return HAS_DEBUGGER ? "cdp" : "dom";
}

const MOD_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, win: 4, windows: 4, shift: 8 };
function parseMods(s) {
  return (s || "").toLowerCase().split("+").filter(Boolean).reduce((m, k) => {
    if (!(k in MOD_BITS)) throw new Error(`Unknown modifier "${k}"`);
    return m | MOD_BITS[k];
  }, 0);
}
const modsObj = (s) => {
  const b = parseMods(s);
  return { alt: !!(b & 1), ctrl: !!(b & 2), meta: !!(b & 4), shift: !!(b & 8) };
};

async function dom(tab, action, args) {
  const r = await inject(tab.id, domInput, [action, args]);
  if (!r?.ok) throw new Error(r?.error || `${action} failed`);
  return r;
}
const noteText = (r) => (r.notes?.length ? ` (note: ${r.notes.join("; ")})` : "");

// ------------------------------------------------------------------ console capture (dom driver)
// The page-world hook is only registered while the dom driver can be in use, so it doesn't sit in
// every page of a Chromium browser that uses the debugger.
async function syncConsoleHook() {
  if (!api.scripting.registerContentScripts) return;
  const { driver } = await api.storage.local.get("driver");
  const need = !HAS_DEBUGGER || driver === "dom";
  try {
    const existing = await api.scripting.getRegisteredContentScripts({ ids: ["agent-bridge-console"] });
    if (need && !existing.length) {
      await api.scripting.registerContentScripts([{
        id: "agent-bridge-console", js: ["console-hook.js"], matches: ["<all_urls>"],
        runAt: "document_start", world: "MAIN", allFrames: false, persistAcrossSessions: true,
      }]);
    } else if (!need && existing.length) {
      await api.scripting.unregisterContentScripts({ ids: ["agent-bridge-console"] });
    }
  } catch (e) {
    console.warn("console hook registration failed:", e?.message || e);
  }
}

// ------------------------------------------------------------------ debugger (CDP, Chromium only)
const attached = new Set();
const consoleBuf = new Map(); // tabId -> [{level, text, ts, url}]

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await api.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    // After a service-worker restart we may still be attached from before.
    const targets = await api.debugger.getTargets();
    const ours = targets.find((t) => t.tabId === tabId && t.attached && t.extensionId === api.runtime.id);
    if (!ours) throw new Error(`Could not attach to tab ${tabId}: ${e.message}`);
  }
  attached.add(tabId);
  await cdp(tabId, "Runtime.enable").catch(() => {});
}

function detachAll() {
  if (!HAS_DEBUGGER) return;
  for (const tabId of [...attached]) api.debugger.detach({ tabId }).catch(() => {});
}

function cdp(tabId, method, params = {}) {
  return api.debugger.sendCommand({ tabId }, method, params);
}

api.tabs.onRemoved.addListener((id) => { attached.delete(id); consoleBuf.delete(id); });
if (HAS_DEBUGGER) {
  api.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
  api.debugger.onEvent.addListener((src, method, p) => {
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
}

async function controlledTab(tabId) {
  const tab = await scriptableTab(tabId);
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

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ------------------------------------------------------------------ commands
const handlers = {
  async tabs_list() {
    const tabs = await api.tabs.query({});
    return tabs.map(tabInfo);
  },

  async tabs_create({ url, active = true }) {
    const t = await api.tabs.create({ url: url ? fixUrl(url) : undefined, active });
    return tabInfo(url ? await waitForLoad(t.id) : t);
  },

  async tabs_close({ tabId }) {
    await api.tabs.remove(tabId);
    return `closed tab ${tabId}`;
  },

  async tabs_select({ tabId }) {
    const t = await api.tabs.update(tabId, { active: true });
    await api.windows.update(t.windowId, { focused: true }).catch(() => {});
    return tabInfo(t);
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    if (url === "back" || url === "forward") {
      const native = url === "back" ? api.tabs.goBack : api.tabs.goForward;
      const viaPage = () => inject(tab.id, (dir) => (dir === "back" ? history.back() : history.forward()), [url]);
      // Chromium's back button skips entries a page left without user activation, which is
      // every page driven only by page events. The page's own history.back() doesn't skip them.
      if (native) await native.call(api.tabs, tab.id).catch(viaPage);
      else await viaPage();
    } else await api.tabs.update(tab.id, { url: fixUrl(url) });
    await sleep(150);
    return tabInfo(await waitForLoad(tab.id));
  },

  async get_page_text({ tabId, maxChars = 50_000 }) {
    const tab = await scriptableTab(tabId);
    return inject(tab.id, pageText, [maxChars]);
  },

  async read_page({ tabId, filter = "interactive", maxChars = 40_000 }) {
    const tab = await scriptableTab(tabId);
    return `tabId: ${tab.id}\n` + await inject(tab.id, snapshotPage, [filter, null, maxChars]);
  },

  async find({ query, tabId }) {
    const tab = await scriptableTab(tabId);
    return `tabId: ${tab.id}\n` + await inject(tab.id, snapshotPage, ["all", query, 20_000]);
  },

  async screenshot({ tabId, quality = 70, driver }) {
    const d = await pickDriver(driver);
    let tab = await scriptableTab(tabId);
    if (!tab.active) {
      tab = await api.tabs.update(tab.id, { active: true });
      await sleep(300);
    }
    if (d === "cdp") {
      await attach(tab.id);
      const m = await cdp(tab.id, "Page.getLayoutMetrics");
      const vv = m.cssVisualViewport;
      const { result } = await cdp(tab.id, "Runtime.evaluate", { expression: "devicePixelRatio", returnByValue: true });
      const dpr = result.value || 1;
      const shot = await cdp(tab.id, "Page.captureScreenshot", {
        format: "jpeg", quality,
        // scale 1/dpr => one image pixel per CSS pixel, so screenshot coords == click coords.
        clip: { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale: 1 / dpr },
      });
      return { tabId: tab.id, url: tab.url, data: shot.data, width: Math.round(vv.clientWidth), height: Math.round(vv.clientHeight), driver: d };
    }
    // Every browser: capture the visible tab, then scale to CSS pixels so coords match clicks.
    const vp = await inject(tab.id, viewportInfo);
    const dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality });
    let data = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const w = Math.round(vp.w), h = Math.round(vp.h);
    if (Math.abs(vp.dpr - 1) > 0.01 && typeof OffscreenCanvas !== "undefined") {
      const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
      const out = await canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 });
      data = toBase64(await out.arrayBuffer());
    }
    return { tabId: tab.id, url: tab.url, data, width: w, height: h, driver: d };
  },

  async click({ tabId, ref, x, y, button = "left", clickCount = 1, modifiers, driver }) {
    const d = await pickDriver(driver);
    const label = ref ? "ref " + ref + " " : "";
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      const r = await dom(tab, "click", { ref: ref != null ? normRef(ref) : null, x, y, button, clickCount, mods: modsObj(modifiers) });
      return `clicked ${label}at (${Math.round(r.x)}, ${Math.round(r.y)}) on ${r.target} in tab ${tab.id} via dom${noteText(r)}`;
    }
    const tab = await controlledTab(tabId);
    const p = await point(tab, { ref, x, y });
    const mods = parseMods(modifiers);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, modifiers: mods });
    for (let i = 1; i <= clickCount; i++) {
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button, clickCount: i, modifiers: mods });
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, clickCount: i, modifiers: mods });
    }
    return `clicked ${label}at (${Math.round(p.x)}, ${Math.round(p.y)}) in tab ${tab.id} via cdp`;
  },

  async hover({ tabId, ref, x, y, driver }) {
    const d = await pickDriver(driver);
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      const r = await dom(tab, "hover", { ref: ref != null ? normRef(ref) : null, x, y });
      return `hovering at (${Math.round(r.x)}, ${Math.round(r.y)}) over ${r.target} via dom${noteText(r)}`;
    }
    const tab = await controlledTab(tabId);
    const p = await point(tab, { ref, x, y });
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    return `hovering at (${Math.round(p.x)}, ${Math.round(p.y)}) via cdp`;
  },

  async type({ text, tabId, driver }) {
    const d = await pickDriver(driver);
    if (d === "dom") {
      const r = await dom(await scriptableTab(tabId), "type", { text });
      return `typed ${text.length} chars via dom${noteText(r)}`;
    }
    const tab = await controlledTab(tabId);
    await cdp(tab.id, "Input.insertText", { text });
    return `typed ${text.length} chars via cdp`;
  },

  async key({ keys, repeat = 1, tabId, driver }) {
    const d = await pickDriver(driver);
    const combos = keys.trim().split(/\s+/);
    if (d === "dom") {
      const r = await dom(await scriptableTab(tabId), "key", { combos, repeat });
      return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""} via dom${noteText(r)}`;
    }
    const tab = await controlledTab(tabId);
    for (let r = 0; r < repeat; r++) for (const c of combos) await pressCombo(tab.id, c);
    return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""} via cdp`;
  },

  async scroll({ tabId, direction = "down", amount = 3, x, y, ref, driver }) {
    if (ref != null) {
      const tab = await scriptableTab(tabId);
      if (!await inject(tab.id, scrollRefIntoView, [normRef(ref)])) throw new Error(`ref ${ref} not found`);
      return `scrolled ref ${ref} into view`;
    }
    const dist = amount * 100;
    const [dx, dy] = { up: [0, -dist], down: [0, dist], left: [-dist, 0], right: [dist, 0] }[direction];
    const d = await pickDriver(driver);
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      if (x == null || y == null) {
        const vp = await inject(tab.id, viewportInfo);
        x ??= vp.w / 2;
        y ??= vp.h / 2;
      }
      const r = await dom(tab, "scroll", { x, y, dx, dy });
      return `scrolled ${direction} ${amount} via dom${noteText(r)}`;
    }
    const tab = await controlledTab(tabId);
    if (x == null || y == null) {
      const vv = (await cdp(tab.id, "Page.getLayoutMetrics")).cssVisualViewport;
      x ??= vv.clientWidth / 2;
      y ??= vv.clientHeight / 2;
    }
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy });
    await sleep(250); // wheel scrolling is applied asynchronously; return once the page has moved
    return `scrolled ${direction} ${amount} via cdp`;
  },

  async form_input({ ref, value, tabId }) {
    const tab = await scriptableTab(tabId);
    const r = await inject(tab.id, setValue, [normRef(ref), value]);
    if (!r?.ok) throw new Error(r?.error || "form_input failed");
    return `set ref ${ref}`;
  },

  async javascript({ code, tabId, driver }) {
    const d = await pickDriver(driver);
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      const r = await inject(tab.id, runUserCode, [code], "MAIN");
      if (!r?.ok) throw new Error(r?.error || "javascript failed");
      return r.undef ? "undefined" : r.value;
    }
    const tab = await controlledTab(tabId);
    const r = await cdp(tab.id, "Runtime.evaluate", {
      expression: code, awaitPromise: true, returnByValue: true, replMode: true, userGesture: true, timeout: 30_000,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value !== undefined ? r.result.value : (r.result.description ?? r.result.type);
  },

  async console_messages({ tabId, onlyErrors, pattern, limit = 50, clear, driver }) {
    const d = await pickDriver(driver);
    let buf;
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      buf = await inject(tab.id, readConsole, [!!clear], "MAIN");
      if (buf == null) return "No console capture on this page yet. It starts with the next page load (reload the tab to start it now).";
    } else {
      const tab = await controlledTab(tabId);
      buf = consoleBuf.get(tab.id) || [];
      if (clear) consoleBuf.set(tab.id, []);
    }
    if (onlyErrors) buf = buf.filter((e) => e.level === "error");
    if (pattern) buf = buf.filter((e) => e.text.includes(pattern));
    const out = buf.slice(-limit);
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
