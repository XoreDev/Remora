// Remora — background script (service worker on Chromium, event page on Firefox/Safari).
// Connects to the local MCP hub (ws://127.0.0.1:PORT), authenticates with a token,
// and executes browser commands it receives.
//
// Input goes through one of two drivers:
//   cdp — chrome.debugger, trusted input (Chromium only)
//   dom — page events + default actions (every browser)
// "auto" picks cdp where it exists. Users can force one in the popup; each call can override it.

import { api, BROWSER, HAS_DEBUGGER, assertScriptable } from "./platform.js";
import { snapshotPage, focusedSensitive, frameProbe, refCenter, refRect, pageText, setValue, scrollRefIntoView, settle, waitForCondition, resolveRef, watchStart, watchCollect, watchStop, rememberSigs, hitCheck } from "./page.js";
import { domInput, runUserCode, readConsole, readNetwork, viewportInfo, putFiles, dragPoints, dragDom } from "./dom.js";
import { clip, shortUrl, tabLine, describeChanges } from "./report.js";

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
    "bad-token": ["KEY", "#b42318"], "no-token": ["KEY", "#b42318"], approval: ["?", "#9a6700"],
  }[status];
  api.action.setBadgeText({ text: badge ? badge[0] : "" });
  if (badge) api.action.setBadgeBackgroundColor({ color: badge[1] });
  api.runtime.sendMessage({ type: "state", state }).catch(() => {});
}

function scheduleReconnect(ms = 3000) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}

// Taken over by another browser or profile: stay off until the user presses Connect here, or the two
// would take the connection from each other on every retry. Kept in storage.session so a restarted
// service worker remembers it; a browser restart clears it.
const REPLACED_DETAIL = "Another browser or profile connected after this one. Press Connect to use this one.";
async function wasReplaced() {
  return !!(await api.storage.session?.get("replaced").catch(() => null))?.replaced;
}

async function connect({ manual = false } = {}) {
  clearTimeout(reconnectTimer);
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  // Several connect() calls can overlap while storage reads are pending (e.g. Reconnect pressed
  // repeatedly, or browser start and a settings change together). Only the newest may go on to open a
  // socket, or a stale one can replace it on the server or leave the state at "connecting".
  const gen = ++connectGen;
  if (manual) await api.storage.session?.remove("replaced").catch(() => {});
  else if (await wasReplaced()) return gen === connectGen && setState("replaced", REPLACED_DETAIL);
  const { token, port, enabled } = await getConfig();
  if (gen !== connectGen) return;
  if (!enabled) return setState("off", "Press Connect to let your AI agent control this browser");
  if (!token) return pairing ? undefined : setState("no-token", "Press Get token to pair with the bridge on this computer");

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
    if (ev.code === 4002) {
      api.storage.session?.set({ replaced: true }).catch(() => {});
      return setState("replaced", REPLACED_DETAIL);
    }
    setState("waiting", "Bridge not running yet. Retrying automatically.");
    scheduleReconnect(retryDelay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY);
  };
  sock.onerror = () => {};
}

api.alarms.create("remora-reconnect", { periodInMinutes: 0.5 });
api.alarms.onAlarm.addListener((a) => a.name === "remora-reconnect" && connect());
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
  connect({ manual: true });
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
// If another extension was approved before, the bridge holds the request until the user approves the
// code shown here (setup/pair.mjs approve <code>, or their AI agent after they confirm it).
let pairing = null;
async function pair() {
  if (pairing) return pairing;
  pairing = pairOnce().finally(() => { pairing = null; });
  return pairing;
}
async function pairOnce() {
  const { port } = await getConfig();
  const before = state;
  const token = await new Promise((resolve, reject) => {
    let sock, settled = false;
    try { sock = new WebSocket(`ws://127.0.0.1:${port}`); } catch (e) { return reject(e); }
    let timer = setTimeout(() => { sock.close(); reject(new Error("The bridge didn't answer. Is your AI tool (or the bridge) running?")); }, 5000);
    sock.onopen = () => sock.send(JSON.stringify({ type: "pair", browser: BROWSER }));
    sock.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "pending" && msg.code) {
        clearTimeout(timer);
        timer = setTimeout(() => sock.close(), 11 * 60_000);
        setState("approval", `Approve this browser on your computer. Code: ${msg.code}. ` +
          `Run "node setup/pair.mjs approve ${msg.code}" in the Remora folder, or tell your AI agent the code.`);
      }
      if (msg.type === "paired" && msg.token) { settled = true; clearTimeout(timer); resolve(msg.token); sock.close(); }
    };
    sock.onclose = (ev) => {
      clearTimeout(timer);
      if (settled) return;
      reject(new Error({
        4004: "The bridge only gives tokens to browser extensions.",
        4005: "Pairing was denied on this computer.",
        4006: "Not approved within 10 minutes. Press Get token to ask again.",
        4007: "A newer request replaced this one.",
      }[ev.code] || (state.status === "approval" ? "The request ended before it was approved. Press Get token to ask again."
        : "Couldn't reach the bridge on this computer. Start your AI tool (or the bridge) and try again.")));
    };
    sock.onerror = () => {};
  }).catch((e) => {
    if (state.status === "approval") setState(before.status, before.detail);
    throw e;
  });
  await api.storage.local.set({ token });
  reconnect(); // storage.onChanged doesn't fire when the key is the same one it had (re-approved after removal)
  return { ok: true, token };
}

// Debug hooks (reachable from the background console / e2e test).
self.remoraReconnect = reconnect;
self.remoraAutoConnect = () => connect(); // what the retry alarm does
self.remoraPair = () => { pair().catch(() => {}); return true; }; // the popup's Get token
self.remoraState = () => state;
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

// The step a command is on, so a command that hangs can say where (see handle()).
let stage = "";
// Every page call is bounded: a background tab the browser froze (or a page stuck in a dialog)
// never answers, and that must not hang the command.
// `where` is a tab id, or { tabId, frameId } for an iframe (see at()).
async function inject(where, func, args = [], world, limitMs = 10_000) {
  stage = `page script ${func.name}`;
  const { tabId, frameId = 0 } = typeof where === "object" ? where : { tabId: where };
  if (dialogs.has(tabId)) throw new Error(dialogText(dialogs.get(tabId)));
  let timer;
  try {
    const target = frameId ? { tabId, frameIds: [frameId] } : { tabId };
    const [r] = await Promise.race([
      api.scripting.executeScript({ target, func, args, ...(world ? { world } : {}) }),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`the page didn't respond within ${limitMs / 1000}s (the browser may have frozen this background tab; bringing it to the front wakes it)`)), limitMs);
      }),
    ]);
    return r?.result;
  } catch (e) {
    throw siteAccessHint(e);
  } finally {
    clearTimeout(timer);
  }
}

// Firefox and Safari let the user withhold site access. Their errors don't say how to fix that.
function siteAccessHint(e) {
  const msg = String(e?.message || e);
  if (!/permission|not allowed|cannot access|missing host/i.test(msg)) return e;
  const how = BROWSER === "safari"
    ? "In Safari: Settings > Extensions > Remora > Edit Websites, set Other Websites to Allow (or allow this site from the toolbar)."
    : BROWSER === "firefox"
      ? "In Firefox: open the Remora popup and press Allow access to all sites, or allow this site from the extensions menu."
      : "Check the extension's site access on the browser's extensions page.";
  return new Error(`${msg}. Remora isn't allowed on this site. ${how}`);
}

const normRef = (r) => String(r).replace(/^ref_/, "");

// ------------------------------------------------------------------ iframes
// Elements inside an iframe have refs like "3.12": frame 3, element 12 there. A tab object for such a
// ref carries frameId, and at(tab) is what inject() takes. Input inside frames always uses page events:
// debugger coordinates are for the whole page, and a cross-origin frame can't tell us where it sits.
const at = (tab) => (tab.frameId ? { tabId: tab.id, frameId: tab.frameId } : tab.id);
// Browsers' frame ids can be huge (Firefox: 19327352834), so refs use a short number per tab instead.
const frameAliases = new Map(); // tabId -> { toAlias, toReal, next }
function aliasOf(tabId, frameId) {
  let a = frameAliases.get(tabId);
  if (!a) frameAliases.set(tabId, (a = { toAlias: new Map(), toReal: new Map(), next: 1 }));
  if (!a.toAlias.has(frameId)) { const n = a.next++; a.toAlias.set(frameId, n); a.toReal.set(n, frameId); }
  return a.toAlias.get(frameId);
}
const realFrame = (tabId, alias) => frameAliases.get(tabId)?.toReal.get(alias) ?? alias;
api.tabs.onRemoved.addListener((id) => frameAliases.delete(id));
function splitRef(ref) {
  const m = normRef(ref).match(/^(\d+)\.(\d+)$/);
  return m ? { frameId: Number(m[1]), ref: m[2] } : { frameId: 0, ref: normRef(ref) };
}
// The tab (for that frame) and the frame-local ref.
function refTab(tab, ref) {
  if (ref == null) return { tab, ref };
  const p = splitRef(ref);
  return { tab: p.frameId ? { ...tab, frameId: realFrame(tab.id, p.frameId) } : tab, ref: p.ref };
}
const lbl = (tab, ref) => `${tab.frameId ? aliasOf(tab.id, tab.frameId) + "." : ""}${normRef(ref)}`;
const prefixRefs = (text, frameId) => text.replace(/^\[(\d+)\]/gm, `[${frameId}.$1]`);

// read_page/find over the top page and the iframes that are on screen (every iframe for scope "page").
async function snapshotFrames(tab, opts) {
  const top = await inject(at(tab), snapshotPage, [opts]);
  if (opts.mode === "diff") return top; // diffs cover the top page
  let probes = [];
  try {
    probes = await timeout(api.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: frameProbe }), 3000);
  } catch { return top; }
  const frames = probes.filter((p) => p.frameId && p.result);
  const shown = frames.filter((p) => p.result.visible || opts.scope === "page");
  const parts = [top];
  let budget = Math.max(2000, (opts.maxChars || 12000) / 2);
  for (const p of shown) {
    const out = await timeout(inject({ tabId: tab.id, frameId: p.frameId }, snapshotPage, [{ ...opts, maxChars: Math.min(budget, 6000) }]), 3000).catch(() => null);
    if (!out) continue;
    const body = out.split("\n").slice(2).filter((l) => !/^No (visible elements|elements match)/.test(l));
    if (!body.length) continue;
    const alias = aliasOf(tab.id, p.frameId);
    const text = prefixRefs(body.join("\n"), alias);
    parts.push(`iframe ${alias} ${shortUrl(p.result.url)}:\n${text}`);
    budget -= text.length;
    if (budget <= 0) break;
  }
  const hidden = frames.length - shown.length;
  if (hidden) parts.push(`${hidden} iframe(s) off screen or hidden (scope "page" includes them)`);
  // A query that only matched inside a frame: drop the top page's "no match" line.
  if (opts.query && parts.length > 1 && /No elements match/.test(top)) parts[0] = top.replace(/\nNo elements match "[^"]*"\./, "");
  return parts.join("\n");
}

// auto: the debugger for the tab the user is looking at; page events for background tabs and
// minimized windows, where debugger input waits on rendering that doesn't happen (seconds, or a hang).
async function pickDriver(requested, tab) {
  let want = requested;
  if (!want || want === "auto") want = (await api.storage.local.get("driver")).driver || "auto";
  if (want === "cdp") {
    if (!HAS_DEBUGGER) throw new Error(`The cdp driver needs a debugger API, which ${BROWSER} doesn't give extensions. Use driver "dom".`);
    return "cdp";
  }
  if (want === "dom" || !HAS_DEBUGGER) return "dom";
  if (tab) {
    if (!tab.active) return "dom";
    const w = await api.windows.get(tab.windowId).catch(() => null);
    if (w?.state === "minimized") return "dom";
  }
  return "cdp";
}

// The tab plus the driver for it (attached to the debugger when that's the one). With a ref inside an
// iframe: the tab for that frame, page events, and the frame-local ref.
async function driverTab(tabId, driver, ref, frameId = 0) {
  const t = await scriptableTab(tabId);
  const r = refTab(frameId ? { ...t, frameId } : t, ref);
  if (r.tab.frameId) return { d: "dom", tab: r.tab, ref: r.ref };
  const d = await pickDriver(driver, t);
  if (d === "cdp") await attach(t.id);
  return { d, tab: t, ref: r.ref };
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
  const r = await inject(at(tab), domInput, [action, args]);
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
    // Installs from before the rename registered the hook under its old id: drop it so pages don't get two.
    const legacy = await api.scripting.getRegisteredContentScripts({ ids: ["agent-bridge-console"] });
    if (legacy.length) await api.scripting.unregisterContentScripts({ ids: ["agent-bridge-console"] });
    const existing = await api.scripting.getRegisteredContentScripts({ ids: ["remora-console"] });
    if (need && !existing.length) {
      await api.scripting.registerContentScripts([{
        id: "remora-console", js: ["console-hook.js"], matches: ["<all_urls>"],
        runAt: "document_start", world: "MAIN", allFrames: false, persistAcrossSessions: true,
      }]);
    } else if (!need && existing.length) {
      await api.scripting.unregisterContentScripts({ ids: ["remora-console"] });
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
  await cdp(tabId, "Page.enable").catch(() => {}); // for javascriptDialogOpening
  await cdp(tabId, "Network.enable", { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 }).catch(() => {});
  // Attaching shows the browser's "debugging this browser" bar, which shifts the page a moment later.
  // Positions taken before it settles miss (the click lands on the row below), so wait it out.
  const height = async () => (await cdp(tabId, "Runtime.evaluate", { expression: "innerHeight", returnByValue: true }).catch(() => null))?.result?.value;
  let h = await height();
  for (let i = 0; i < 8; i++) {
    await sleep(100);
    const now = await height();
    if (now === h && i >= 2) break;
    h = now;
  }
}

function detachAll() {
  if (!HAS_DEBUGGER) return;
  for (const tabId of [...attached]) api.debugger.detach({ tabId }).catch(() => {});
}

// Debugger commands slower than 400 ms, with the tab's state at the time (for diagnosing slow input).
const slowLog = [];
async function cdp(tabId, method, params = {}) {
  stage = `debugger ${method}`;
  // An open dialog blocks the page: input and script wait until it's answered.
  if (dialogs.has(tabId)) throw new Error(dialogText(dialogs.get(tabId)));
  const t0 = Date.now();
  let timer, onDialog;
  try {
    // Bounded like page calls: under heavy load or in a tab that isn't rendering, input can stall.
    return await Promise.race([
      api.debugger.sendCommand({ tabId }, method, params),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`debugger ${method} didn't finish within 10s (the tab may be in the background or the computer very busy); driver "dom" avoids this`)), 10_000); }),
      // The command that opened a dialog only finishes once it's answered: return now instead.
      new Promise((res) => { onDialog = res; dialogWaiters.set(tabId, (dialogWaiters.get(tabId) || new Set()).add(res)); }),
    ]);
  } finally {
    clearTimeout(timer);
    dialogWaiters.get(tabId)?.delete(onDialog);
    const ms = Date.now() - t0;
    if (ms > 400) {
      const t = await api.tabs.get(tabId).catch(() => null);
      const w = t && await api.windows.get(t.windowId).catch(() => null);
      slowLog.push({ method, ms, active: t?.active, window: w?.state, focused: w?.focused, at: new Date().toISOString() });
      if (slowLog.length > 50) slowLog.shift();
    }
  }
}

api.tabs.onRemoved.addListener((id) => { attached.delete(id); consoleBuf.delete(id); dialogs.delete(id); autoAnswer.delete(id); netBuf.delete(id); });

// ------------------------------------------------------------------ network (cdp)
const netBuf = new Map(); // tabId -> Map requestId -> entry (last 300)
const TYPE = { XHR: "xhr", Fetch: "fetch", Document: "document", Script: "script", Stylesheet: "css", Image: "img", Font: "font", Media: "media", WebSocket: "websocket", Other: "other" };
function onNetwork(tabId, method, p) {
  let m = netBuf.get(tabId);
  if (!m) netBuf.set(tabId, (m = new Map()));
  if (method === "Network.requestWillBeSent") {
    if (p.request.url.startsWith("data:")) return;
    m.set(p.requestId, { id: p.requestId, method: p.request.method, url: p.request.url, type: TYPE[p.type] || (p.type || "other").toLowerCase(), t0: p.timestamp });
    if (m.size > 300) m.delete(m.keys().next().value);
    return;
  }
  const e = m.get(p.requestId);
  if (!e) return;
  if (method === "Network.responseReceived") Object.assign(e, { status: p.response.status, mime: p.response.mimeType });
  else if (method === "Network.loadingFinished") Object.assign(e, { size: p.encodedDataLength, ms: Math.round((p.timestamp - e.t0) * 1000) });
  else if (method === "Network.loadingFailed") Object.assign(e, { failed: p.blockedReason || p.errorText || "failed", ms: Math.round((p.timestamp - e.t0) * 1000) });
}
const kb = (n) => (n == null ? "" : n < 1024 ? `${n}B` : n < 1048576 ? `${(n / 1024).toFixed(1)}kB` : `${(n / 1048576).toFixed(1)}MB`);
api.debugger?.onDetach?.addListener((src) => dialogs.delete(src.tabId));

// ------------------------------------------------------------------ page dialogs (alert/confirm/prompt)
// cdp: the dialog stays open for the agent to answer (key Enter/Escape, or type for a prompt), unless
// the action passed dialog:"accept"/"dismiss". dom: console-hook.js answers in the page (see there).
const dialogs = new Map();        // tabId -> { type, message, defaultPrompt }
const dialogWaiters = new Map();  // tabId -> Set of resolvers for debugger commands it blocked
const autoAnswer = new Map();     // tabId -> { accept } for the action in progress
const answered = new Map();       // tabId -> [lines] dialogs answered automatically during the action
const dialogText = (dl) => `A ${dl.type} dialog is open on this tab: "${clip(dl.message, 300)}". Answer it first: ` +
  (dl.type === "prompt" ? "type the answer (it's submitted), or key Escape to cancel." : dl.type === "alert" ? "key Enter." : "key Enter for OK, Escape for Cancel.");
function onDialogOpening(tabId, p) {
  const dl = { type: p.type === "beforeunload" ? "leave-page" : p.type, message: p.message, defaultPrompt: p.defaultPrompt };
  const auto = autoAnswer.get(tabId);
  if (auto) {
    const accept = dl.type === "alert" || auto.accept;
    api.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept }).catch(() => {});
    if (!answered.has(tabId)) answered.set(tabId, []);
    answered.get(tabId).push(`page showed ${dl.type} "${clip(dl.message, 200)}"; answered ${accept ? "OK" : "Cancel"}`);
    return;
  }
  dialogs.set(tabId, dl);
  for (const res of dialogWaiters.get(tabId) || []) res({});
}
async function answerDialog(tabId, accept, promptText) {
  const dl = dialogs.get(tabId);
  await api.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept, ...(promptText != null ? { promptText } : {}) });
  dialogs.delete(tabId);
  // The prompt's answer isn't repeated back: it may be a code or a password.
  return `answered ${dl.type} "${clip(dl.message, 200)}" with ${accept ? (promptText != null ? "OK and the text given" : "OK") : "Cancel"}`;
}
// Sets up the answer before an action; the function it returns reports the dialogs the action caused.
async function armDialogs(tab, d, dialog) {
  const answer = dialog === "accept" || dialog === "dismiss" ? { accept: dialog === "accept" } : null;
  if (d === "dom") {
    // Also covers pages that loaded before the hook was registered.
    await api.scripting.executeScript({ target: { tabId: tab.id }, files: ["console-hook.js"], world: "MAIN" }).catch(() => {});
    await inject(at(tab), (a) => window[Symbol.for("remora.dialog")]?.arm(a), [answer], "MAIN").catch(() => {});
    return async () => {
      const seen = await timeout(inject(at(tab), () => window[Symbol.for("remora.dialog")]?.take() || [], [], "MAIN"), 2000).catch(() => []);
      return seen.map((s) => `\npage showed ${s.type} "${clip(s.message, 200)}"; answered ${s.answered}` +
        (s.type !== "alert" && !answer ? ' (pass dialog:"accept" to answer OK)' : "")).join("");
    };
  }
  if (answer) autoAnswer.set(tab.id, answer); else autoAnswer.delete(tab.id);
  answered.delete(tab.id);
  return async () => {
    autoAnswer.delete(tab.id);
    const auto = (answered.get(tab.id) || []).map((l) => "\n" + l).join("");
    answered.delete(tab.id);
    return auto + (dialogs.has(tab.id) ? "\n" + dialogText(dialogs.get(tab.id)) : "");
  };
}
if (HAS_DEBUGGER) {
  api.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
  api.debugger.onEvent.addListener((src, method, p) => {
    if (method === "Page.javascriptDialogOpening") return onDialogOpening(src.tabId, p);
    if (method.startsWith("Network.")) return onNetwork(src.tabId, method, p);
    if (method === "Page.javascriptDialogClosed") return void dialogs.delete(src.tabId);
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
    const c = await inject(at(tab), refCenter, [normRef(ref), true]);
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


// ------------------------------------------------------------------ change reports
// Actions return what they changed on the page (new or changed elements with refs, new text such as
// toasts and errors, navigation, new tabs, focus), so the agent rarely needs a screenshot to check.
// Bounded: a page blocked by an alert() or busy script must not hang the action itself.
const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("page didn't answer")), ms))]);
// within: a ref whose pane (e.g. the chat around a message box) the report is limited to.
const pageState = (tab, within) => timeout(inject(at(tab), snapshotPage, [{ mode: "state", scope: "page", maxChars: 1e7, within }]), 4000)
  .then((st) => {
    if (!st || !tab.frameId) return st;
    const alias = aliasOf(tab.id, tab.frameId);
    const pre = (l) => prefixRefs(l, alias);
    return { ...st, lines: st.lines.map(pre), focus: pre(st.focus || ""), offscreen: st.offscreen.map((r) => `${alias}.${r}`) };
  });

async function withChanges(tab, changes, run, within = null, { d = HAS_DEBUGGER ? "cdp" : "dom", dialog } = {}) {
  const dialogsAfter = await armDialogs(tab, d, dialog);
  if (changes === false) { const r = await run(); return r + await dialogsAfter(); }
  const before = await pageState(tab, within).catch(() => null);
  const created = [];
  const onCreated = (t) => created.push(t);
  api.tabs.onCreated.addListener(onCreated);
  let result;
  try {
    result = await run();
    if (dialogs.has(tab.id)) return result + await dialogsAfter(); // the page is frozen until it's answered
    await sleep(80);
    const t = await api.tabs.get(tab.id).catch(() => null);
    if (t && (t.status === "loading" || (!tab.frameId && before && t.url !== before.url))) await waitForLoad(tab.id, 15_000);
    else await timeout(inject(at(tab), settle, [120, 700]), 2000).catch(() => {});
  } finally {
    api.tabs.onCreated.removeListener(onCreated);
  }
  const after = await pageState(tab, within).catch(() => null);
  const report = describeChanges(before, after, created) + await dialogsAfter();
  // The agent now knows these elements as reported: remember that for the ref check.
  const shown = [...report.matchAll(/^[+~] \[(\d+)\] (\S+) "(.*?)"(?: |$)/gm)].map((m) => [m[1], `${m[2]}|${m[3]}`]);
  if (shown.length) await timeout(inject(at(tab), rememberSigs, [shown]), 2000).catch(() => {});
  return result + report;
}

// ------------------------------------------------------------------ waiting for replies
// The loop runs here, not in the page: background tabs throttle page timers (down to once a minute),
// while script injection and MutationObserver keep working. Waits past "typing…" and lets a burst of
// messages finish (up to 8 s) before returning.
async function awaitNewText(tabId, limitMs, exclude = "") {
  const start = Date.now();
  let firstAt = 0, last = null;
  const mine = (t) => exclude && (exclude.includes(t) || t.includes(exclude));
  for (;;) {
    stage = "waiting for new text";
    const r = await timeout(inject(tabId, watchCollect), 3000).catch(() => ({ lost: true }));
    if (r.lost) await timeout(inject(tabId, watchStart), 3000).catch(() => {}); // page reloaded or navigated
    else {
      const real = r.real.filter((t) => !mine(t));
      if (real.length) {
        last = real;
        if (!firstAt) firstAt = Date.now();
        const quiet = Date.now() - firstAt >= 700 && !r.typing && !r.pending.length;
        if (quiet || Date.now() - firstAt >= 8000) break;
      }
    }
    if (Date.now() - start >= limitMs) break;
    await sleep(300);
  }
  inject(tabId, watchStop).catch(() => {});
  return { added: last || [], ms: Date.now() - start };
}

function newTextReport(r, limitMs, what) {
  if (!r.added.length) return `no ${what} in ${Math.round(limitMs / 1000)}s`;
  let out = "", budget = 900;
  for (const t of r.added) { if (budget <= 0) break; out += `\n+ "${clip(t, Math.min(400, budget))}"`; budget -= t.length; }
  return `${what} after ${(r.ms / 1000).toFixed(1)}s:${out}`;
}

// ------------------------------------------------------------------ screenshots
// Default 1024 px wide: ~700 image tokens instead of ~1,900 for a full-HD viewport. Coordinates the
// agent reads off the image are converted back to CSS pixels, so clicking at them still works.
const shotScale = new Map(); // tabId -> image px per CSS px of the last full screenshot
const lastShot = new Map();  // tabId -> hash of the last image sent
let lastCaptureAt = 0;
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 7) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `${s.length}:${h >>> 0}`;
}
// Makes sure a ref still points at what the agent saw (see resolveRef in page.js).
async function checkRef(tab, ref) {
  const r = await inject(at(tab), resolveRef, [normRef(ref)]);
  if (!r?.ok) throw new Error(r?.error || `ref ${ref} not found`);
  return { ref: r.ref, note: r.note ? ` (note: ${r.note})` : "" };
}

function toCss(tab, x, y, coords) {
  if (x == null || y == null) return null;
  const s = coords === "css" ? 1 : (shotScale.get(tab.id) || 1);
  return { x: x / s, y: y / s };
}
api.tabs.onRemoved.addListener((id) => { shotScale.delete(id); lastShot.delete(id); });

// ------------------------------------------------------------------ the agent's tabs
// Tabs the agent opens go into a "Remora" tab group per window (where the browser has tab groups), and
// are remembered for tabs close_mine. Kept in storage.session: a restarted service worker still knows them.
const groupOf = new Map(); // windowId -> groupId
// Opera has tabs.group() but ignores it (it has "tab islands" instead): checked once, then left alone.
let groupsWork = null;
async function agentTabs() {
  return new Set((await api.storage.session?.get("agentTabs").catch(() => null))?.agentTabs || []);
}
async function rememberAgentTab(tab) {
  const mine = await agentTabs();
  mine.add(tab.id);
  await api.storage.session?.set({ agentTabs: [...mine] }).catch(() => {});
  if (!api.tabs.group || groupsWork === false) return;
  const { groupTabs } = await api.storage.local.get("groupTabs");
  if (groupTabs === false) return;
  try {
    const existing = groupOf.get(tab.windowId);
    const groupId = await api.tabs.group({ tabIds: [tab.id], ...(existing != null ? { groupId: existing } : { createProperties: { windowId: tab.windowId } }) });
    if (groupsWork === null) {
      groupsWork = (await api.tabs.get(tab.id)).groupId > -1;
      if (!groupsWork) return;
    }
    if (existing == null) {
      groupOf.set(tab.windowId, groupId);
      await api.tabGroups?.update(groupId, { title: "Remora", color: "cyan" }).catch(() => {});
    }
  } catch {
    // The group was closed or ungrouped by the user: start a new one next time.
    if (groupOf.has(tab.windowId)) {
      groupOf.delete(tab.windowId);
      return rememberAgentTab(tab);
    }
  }
}
api.tabs.onRemoved.addListener(async (id) => {
  const mine = await agentTabs();
  if (mine.delete(id)) await api.storage.session?.set({ agentTabs: [...mine] }).catch(() => {});
});

// ------------------------------------------------------------------ commands
const handlers = {
  __diag: async () => ({ slowDebuggerCommands: slowLog }),
  async __reload() {
    setTimeout(() => api.runtime.reload(), 200);
    return "extension reloading";
  },

  async tabs({ action = "list", tabId, url, query, active = true }) {
    if (action === "list") {
      let all = await api.tabs.query({});
      if (query) {
        const q = query.toLowerCase();
        all = all.filter((t) => (t.title || "").toLowerCase().includes(q) || (t.url || "").toLowerCase().includes(q));
      }
      all.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
      const lines = [];
      let win = null;
      const windows = new Set(all.map((t) => t.windowId)).size;
      const mine = await agentTabs();
      for (const t of all) {
        if (windows > 1 && t.windowId !== win) { win = t.windowId; lines.push(`window ${win}:`); }
        lines.push(tabLine(t) + (mine.has(t.id) ? "  (yours)" : ""));
      }
      return `${all.length} tabs${query ? ` matching "${query}"` : ""} (* = active; id title | url)\n${lines.join("\n")}`;
    }
    if (action === "create") {
      const t = await api.tabs.create({ url: url ? fixUrl(url) : undefined, active });
      await rememberAgentTab(t);
      return tabLine(url ? await waitForLoad(t.id) : t);
    }
    if (action === "close_mine") {
      const ids = [...await agentTabs()];
      const open = (await api.tabs.query({})).filter((t) => ids.includes(t.id)).map((t) => t.id);
      if (open.length) await api.tabs.remove(open);
      await api.storage.session?.set({ agentTabs: [] }).catch(() => {});
      return `closed ${open.length} tab(s) the agent opened`;
    }
    if (tabId == null) throw new Error(`tabs ${action} needs tabId`);
    if (action === "close") { await api.tabs.remove(tabId); return `closed tab ${tabId}`; }
    if (action === "select") {
      const t = await api.tabs.update(tabId, { active: true });
      await api.windows.update(t.windowId, { focused: true }).catch(() => {});
      return tabLine({ ...t, active: true });
    }
    throw new Error(`Unknown tabs action "${action}" (list, create, close, select, close_mine)`);
  },
  // Names used by bridge copies from before the tabs tool existed.
  tabs_list: (p) => handlers.tabs({ ...p, action: "list" }),
  tabs_create: (p) => handlers.tabs({ ...p, action: "create" }),
  tabs_close: (p) => handlers.tabs({ ...p, action: "close" }),
  tabs_select: (p) => handlers.tabs({ ...p, action: "select" }),

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    if (url === "back" || url === "forward") {
      const native = url === "back" ? api.tabs.goBack : api.tabs.goForward;
      const viaPage = () => inject(at(tab), (dir) => (dir === "back" ? history.back() : history.forward()), [url]);
      // Chromium's back button skips entries a page left without user activation, which is
      // every page driven only by page events. The page's own history.back() doesn't skip them.
      if (native) await native.call(api.tabs, tab.id).catch(viaPage);
      else await viaPage();
    } else await api.tabs.update(tab.id, { url: fixUrl(url) });
    await sleep(150);
    return tabLine(await waitForLoad(tab.id));
  },

  async get_page_text({ tabId, maxChars = 6000, offset = 0, from = "start" }) {
    const tab = await scriptableTab(tabId);
    return inject(at(tab), pageText, [maxChars, offset, from === "end"]);
  },

  async read_page({ tabId, filter = "interactive", scope = "viewport", diff = false, maxChars = 12_000 }) {
    const tab = await scriptableTab(tabId);
    return snapshotFrames(tab, { filter, scope, maxChars, mode: diff ? "diff" : "text" });
  },

  async find({ query, tabId }) {
    const tab = await scriptableTab(tabId);
    return snapshotFrames(tab, { filter: "all", query, maxChars: 4000, scope: "page" });
  },

  async screenshot({ tabId, quality = 70, maxWidth = 1024, ref, force = false, driver }) {
    const d = await pickDriver(driver);
    let tab = await scriptableTab(tabId);
    if (!tab.active) {
      tab = await api.tabs.update(tab.id, { active: true });
      await sleep(300);
    }
    let rect = null;
    if (ref != null && splitRef(ref).frameId) throw new Error(`Element screenshots inside iframes aren't supported; take a screenshot without ref.`);
    if (ref != null) {
      ({ ref } = await checkRef(tab, ref));
      rect = await inject(at(tab), refRect, [normRef(ref)]);
      if (!rect) throw new Error(`ref ${ref} not found on the page; call read_page or find again`);
    }
    const vp = await inject(at(tab), viewportInfo);
    // Region in viewport CSS px (an element plus a little margin, or the whole viewport).
    const region = rect
      ? (() => {
          const x = Math.max(0, rect.x - 8), y = Math.max(0, rect.y - 8);
          return { x, y, width: Math.min(vp.w - x, rect.width + 16), height: Math.min(vp.h - y, rect.height + 16) };
        })()
      : { x: 0, y: 0, width: vp.w, height: vp.h };
    let data, cssW = region.width, cssH = region.height;
    if (d === "cdp") {
      await attach(tab.id);
      const vv = (await cdp(tab.id, "Page.getLayoutMetrics")).cssVisualViewport;
      if (!rect) { cssW = vv.clientWidth; cssH = vv.clientHeight; } // excludes scrollbars
      const s = maxWidth > 0 ? Math.min(1, maxWidth / cssW) : 1;
      const shot = await cdp(tab.id, "Page.captureScreenshot", {
        format: "jpeg", quality,
        // scale s/dpr => s image pixels per CSS pixel.
        clip: { x: vv.pageX + region.x, y: vv.pageY + region.y, width: cssW, height: cssH, scale: s / vp.dpr },
      });
      data = shot.data;
    } else {
      // Every browser: capture the visible tab, then crop/scale on a canvas. Chromium allows about two
      // captures per second, so space them out instead of failing.
      const wait = lastCaptureAt + 550 - Date.now();
      if (wait > 0) await sleep(wait);
      lastCaptureAt = Date.now();
      const dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality });
      const s = maxWidth > 0 ? Math.min(1, maxWidth / cssW) : 1;
      if (!rect && s === 1 && Math.abs(vp.dpr - 1) < 0.01) data = dataUrl.slice(dataUrl.indexOf(",") + 1);
      else if (typeof OffscreenCanvas !== "undefined") {
        // Decoded by hand: fetch(dataUrl) is blocked by the Firefox/Safari builds' connect-src policy.
        const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
        const k = bmp.width / vp.w; // image px per CSS px in the capture
        const canvas = new OffscreenCanvas(Math.round(cssW * s), Math.round(cssH * s));
        canvas.getContext("2d").drawImage(bmp, region.x * k, region.y * k, cssW * k, cssH * k, 0, 0, canvas.width, canvas.height);
        data = toBase64(await (await canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 })).arrayBuffer());
      } else data = dataUrl.slice(dataUrl.indexOf(",") + 1);
    }
    const s = maxWidth > 0 ? Math.min(1, maxWidth / cssW) : 1;
    const width = Math.round(cssW * s), height = Math.round(cssH * s);
    if (!rect) shotScale.set(tab.id, s);
    const key = `${rect ? "ref" + ref : "full"}:${hash(data)}`;
    const unchanged = !force && lastShot.get(tab.id) === key;
    lastShot.set(tab.id, key);
    return {
      tabId: tab.id, url: tab.url, data: unchanged ? null : data, unchanged, width, height,
      cssWidth: Math.round(cssW), cssHeight: Math.round(cssH), scale: s, element: rect ? String(ref) : null, driver: d,
    };
  },

  async click({ tabId, ref, x, y, coords, button = "left", clickCount = 1, modifiers, driver, changes, dialog }) {
    const dt = await driverTab(tabId, driver, ref);
    const { d, tab } = dt;
    ref = dt.ref;
    const p0 = ref == null ? toCss(tab, x, y, coords) : null;
    if (ref == null && !p0) throw new Error("Pass either ref or both x and y");
    let note = "";
    return withChanges(tab, changes, async () => {
      // Checked right before the click: in a list that recycles rows, the row under a ref can change
      // between any two steps, so nothing may run between this check and the input events.
      if (ref != null) ({ ref, note } = await checkRef(tab, ref));
      if (d === "dom") {
        const r = await dom(tab, "click", { ref: ref != null ? normRef(ref) : null, x: p0?.x, y: p0?.y, button, clickCount, mods: modsObj(modifiers) });
        return `clicked ${ref != null ? `[${lbl(tab, ref)}] ` : ""}${r.target} at (${Math.round(r.x)}, ${Math.round(r.y)}) via dom${noteText(r)}${note}`;
      }
      const mods = parseMods(modifiers);
      let p = p0;
      if (ref != null) {
        // Debugger clicks go to screen positions, and a moving list can put another row there between
        // measuring and pressing. Check what's under the pointer right before pressing; re-measure if needed.
        for (let attempt = 1; ; attempt++) {
          p = await point(tab, { ref });
          await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, modifiers: mods });
          const hit = await inject(at(tab), hitCheck, [normRef(ref), p.x, p.y]);
          if (hit?.ok) break;
          if (attempt === 2) throw new Error(`[${normRef(ref)}] keeps moving under the pointer (${hit?.why || "unknown"}); try again or use driver "dom"`);
          ({ ref, note } = await checkRef(tab, ref));
        }
      } else {
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, modifiers: mods });
      }
      for (let i = 1; i <= clickCount; i++) {
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button, clickCount: i, modifiers: mods });
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, clickCount: i, modifiers: mods });
      }
      return `clicked ${ref != null ? `[${normRef(ref)}] ` : ""}at (${Math.round(p.x)}, ${Math.round(p.y)}) via cdp${note}`;
    }, null, { d, dialog });
  },

  async hover({ tabId, ref, x, y, coords, driver, changes }) {
    const dt = await driverTab(tabId, driver, ref);
    const { d, tab } = dt;
    ref = dt.ref;
    const p0 = ref == null ? toCss(tab, x, y, coords) : null;
    if (ref == null && !p0) throw new Error("Pass either ref or both x and y");
    if (ref != null) ({ ref } = await checkRef(tab, ref));
    return withChanges(tab, changes, async () => {
      if (d === "dom") {
        const r = await dom(tab, "hover", { ref: ref != null ? normRef(ref) : null, x: p0?.x, y: p0?.y });
        return `hovering over ${r.target} via dom${noteText(r)}`;
      }
      const p = ref != null ? await point(tab, { ref }) : p0;
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
      return `hovering at (${Math.round(p.x)}, ${Math.round(p.y)}) via cdp`;
    }, null, { d });
  },

  // One call for the usual sequence: focus a field (ref), clear it, type, press Enter (submit).
  async type({ text, ref, clear = false, submit = false, waitReply = 0, tabId, driver, changes, dialog }) {
    const tab0 = await scriptableTab(tabId);
    // A prompt() is open: the text is its answer.
    if (dialogs.get(tab0.id)?.type === "prompt") return answerDialog(tab0.id, true, text);
    const dt = await driverTab(tab0.id, driver, ref);
    const { d, tab } = dt;
    const full = ref != null ? lbl(tab, dt.ref) : null; // the ref as the agent wrote it
    ref = dt.ref;
    if (waitReply > 0) {
      // Watch from before sending; our own message is excluded by its text.
      await timeout(inject(at(tab), watchStart, [ref != null ? normRef(ref) : null]), 3000).catch(() => {});
      const sent = await handlers.type({ text, ref: full, clear, submit, tabId: tab.id, driver: d, changes, dialog });
      const limit = Math.min(waitReply, 600) * 1000;
      return `${sent}\n${newTextReport(await awaitNewText(tab.id, limit, text), limit, "reply")}`;
    }
    return withChanges(tab, changes, async () => {
      const parts = [];
      if (ref != null) {
        const r = await handlers.click({ tabId: tab.id, ref: full, driver: d, changes: false });
        parts.push(`focused [${r.match(/\[([\d.]+)\]/)?.[1] ?? full}]${r.includes("(note:") ? r.slice(r.indexOf(" (note:")) : ""}`);
      }
      if (clear) await handlers.key({ tabId: tab.id, keys: "ctrl+a Backspace", driver: d, changes: false, frameId: tab.frameId });
      // Into a password, one-time-code or card field: not even the length goes back.
      const secret = await timeout(inject(at(tab), focusedSensitive, [ref != null ? normRef(ref) : null]), 2000).catch(() => false);
      const what = secret ? "typed into a hidden-value field" : `typed ${text.length} chars`;
      if (d === "dom") {
        const r = await dom(tab, "type", { text, ref: ref != null ? normRef(ref) : null });
        parts.push(`${what} via dom${noteText(r)}`);
      } else {
        await cdp(tab.id, "Input.insertText", { text });
        parts.push(`${what} via cdp`);
      }
      if (submit) {
        await handlers.key({ tabId: tab.id, keys: "Enter", driver: d, changes: false, frameId: tab.frameId });
        parts.push("pressed Enter");
      }
      return parts.join(", ");
    }, ref != null ? normRef(ref) : null, { d, dialog });
  },

  async key({ keys, repeat = 1, tabId, driver, changes, dialog, frameId = 0 }) {
    const tab0 = await scriptableTab(tabId);
    const combos = keys.trim().split(/\s+/);
    // A dialog is open: Enter answers OK, Escape Cancel.
    if (dialogs.has(tab0.id) && /^(enter|return|escape|esc)$/i.test(combos[0])) {
      const said = await answerDialog(tab0.id, /^(enter|return)$/i.test(combos[0]));
      if (combos.length === 1) return withChanges(tab0, changes, async () => said, null, { d: "cdp" });
      return `${said}\n${await handlers.key({ keys: combos.slice(1).join(" "), repeat, tabId: tab0.id, driver, changes, dialog })}`;
    }
    const { d, tab } = await driverTab(tab0.id, driver, null, frameId);
    return withChanges(tab, changes, async () => {
      if (d === "dom") return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""} via dom${noteText(await dom(tab, "key", { combos, repeat }))}`;
      for (let r = 0; r < repeat; r++) for (const c of combos) await pressCombo(tab.id, c);
      return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""} via cdp`;
    }, null, { d, dialog });
  },

  async scroll({ tabId, direction = "down", amount = 3, x, y, coords, ref, driver }) {
    const tab0 = await scriptableTab(tabId);
    const where = async () => { const v = await inject(at(tab0), viewportInfo); return ` → ${v.scrollY}/${v.height}`; };
    if (ref != null) {
      const ft = refTab(tab0, ref);
      ({ ref } = await checkRef(ft.tab, ft.ref));
      if (!await inject(at(ft.tab), scrollRefIntoView, [normRef(ref)])) throw new Error(`ref ${lbl(ft.tab, ref)} not found`);
      const v = await inject(at(ft.tab), viewportInfo);
      return `scrolled [${lbl(ft.tab, ref)}] into view → ${v.scrollY}/${v.height}`;
    }
    const dist = amount * 100;
    const [dx, dy] = { up: [0, -dist], down: [0, dist], left: [-dist, 0], right: [dist, 0] }[direction];
    const d = await pickDriver(driver, tab0);
    let p = toCss(tab0, x, y, coords);
    if (!p) { const vp = await inject(at(tab0), viewportInfo); p = { x: vp.w / 2, y: vp.h / 2 }; }
    if (d === "dom") {
      const r = await dom(tab0, "scroll", { x: p.x, y: p.y, dx, dy });
      return `scrolled ${direction} ${amount}${await where()} via dom${noteText(r)}`;
    }
    const tab = await controlledTab(tabId);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseWheel", x: p.x, y: p.y, deltaX: dx, deltaY: dy });
    await sleep(250); // wheel scrolling is applied asynchronously; return once the page has moved
    return `scrolled ${direction} ${amount}${await where()} via cdp`;
  },

  async drag({ tabId, ref, to, x, y, coords, driver, changes }) {
    if (ref == null) throw new Error("drag needs ref (what to drag)");
    const dt = await driverTab(tabId, driver, ref);
    const { tab } = dt;
    let d = dt.d;
    ref = dt.ref;
    let toRef = null, p = null;
    if (to != null) {
      const tp = splitRef(to);
      if ((tp.frameId ? realFrame(tab.id, tp.frameId) : 0) !== (tab.frameId || 0)) throw new Error("drag works within one frame: ref and to must be in the same one");
      toRef = tp.ref;
    } else {
      if (tab.frameId) throw new Error("inside an iframe, drag to a ref (to), not to x/y");
      p = toCss(tab, x, y, coords);
      if (!p) throw new Error("Pass to (a ref) or both x and y");
    }
    ({ ref } = await checkRef(tab, ref));
    if (toRef != null) toRef = (await checkRef(tab, toRef)).ref;
    const where = toRef != null ? `[${lbl(tab, toRef)}]` : `(${Math.round(p.x)}, ${Math.round(p.y)})`;
    return withChanges(tab, changes, async () => {
      const pts = await inject(at(tab), dragPoints, [normRef(ref), toRef, p ? p.x : null, p ? p.y : null]);
      if (!pts?.ok) throw new Error(pts?.error || "drag failed");
      // Native HTML drag sources: synthesized drag events (real mouse input would start a browser drag).
      if (d === "dom" || pts.html5) {
        const r = await inject(at(tab), dragDom, [normRef(ref), toRef, p ? p.x : null, p ? p.y : null], "MAIN", 15_000);
        if (!r?.ok) throw new Error(r?.error || "drag failed");
        return `dragged [${lbl(tab, ref)}] to ${where} via dom (${r.how}${r.accepted === false ? "; the target didn't accept the drop" : ""})`;
      }
      const { from: a, to: b } = pts;
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y });
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 12; i++) {
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x + ((b.x - a.x) * i) / 12, y: a.y + ((b.y - a.y) * i) / 12, button: "left", buttons: 1 });
        await sleep(16);
      }
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", buttons: 0, clickCount: 1 });
      return `dragged [${lbl(tab, ref)}] to ${where} via cdp`;
    }, null, { d });
  },

  async upload({ ref, files, tabId, changes }) {
    if (!Array.isArray(files) || !files.length) throw new Error("upload needs at least one file");
    const ft = refTab(await scriptableTab(tabId), ref);
    const tab = ft.tab;
    ({ ref } = await checkRef(tab, ft.ref));
    return withChanges(tab, changes, async () => {
      const r = await inject(at(tab), putFiles, [normRef(ref), files], "MAIN", 30_000);
      if (!r?.ok) throw new Error(r?.error || "upload failed");
      const names = files.map((f) => `${f.name} (${f.size} B)`).join(", ");
      return `${names} ${r.how} [${lbl(tab, ref)}]`;
    });
  },

  async form_input({ ref, value, tabId, changes }) {
    const ft = refTab(await scriptableTab(tabId), ref);
    const tab = ft.tab;
    ({ ref } = await checkRef(tab, ft.ref));
    return withChanges(tab, changes, async () => {
      const r = await inject(at(tab), setValue, [normRef(ref), value]);
      if (!r?.ok) throw new Error(r?.error || "form_input failed");
      return `set [${lbl(tab, ref)}]`;
    });
  },

  async javascript({ code, tabId, driver }) {
    const d = await pickDriver(driver);
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      const r = await inject(at(tab), runUserCode, [code], "MAIN");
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

  async console_messages({ tabId, onlyErrors, pattern, limit = 30, clear, driver }) {
    const d = await pickDriver(driver);
    let buf;
    if (d === "dom") {
      const tab = await scriptableTab(tabId);
      buf = await inject(at(tab), readConsole, [!!clear], "MAIN");
      if (buf == null) return "No console capture on this page yet. It starts with the next page load (reload the tab to start it now).";
    } else {
      const tab = await controlledTab(tabId);
      buf = consoleBuf.get(tab.id) || [];
      if (clear) consoleBuf.set(tab.id, []);
    }
    if (onlyErrors) buf = buf.filter((e) => e.level === "error");
    if (pattern) buf = buf.filter((e) => e.text.includes(pattern));
    const out = buf.slice(-limit);
    if (!out.length) return "No console messages captured yet (capture starts when the bridge first attaches to the tab).";
    return (buf.length > out.length ? `last ${out.length} of ${buf.length}\n` : "") +
      out.map((e) => `[${e.level}] ${clip(e.text, 300)}${e.url && e.level === "error" ? ` @ ${shortUrl(e.url)}` : ""}`).join("\n");
  },

  // Requests the page made: [id] METHOD status type size time url. id: one response body.
  async network({ tabId, filter, onlyErrors, types, limit = 40, clear, id, driver }) {
    const d = await pickDriver(driver);
    const tab = d === "dom" ? await scriptableTab(tabId) : await controlledTab(tabId);
    if (id != null) {
      if (d === "dom" || String(id).startsWith("p")) {
        const e = (await inject(at(tab), readNetwork, [false], "MAIN"))?.find((x) => x.id === String(id));
        if (!e) throw new Error(`No request ${id}; call network again`);
        if (e.body == null) return `${e.method} ${e.status ?? ""} ${e.url}\n(no body kept: only text responses up to 20 kB from fetch/XHR)`;
        return `${e.method} ${e.status} ${e.url} (${e.mime || "?"})\n${clip(e.body, 8000)}`;
      }
      const e = netBuf.get(tab.id)?.get(String(id));
      const r = await cdp(tab.id, "Network.getResponseBody", { requestId: String(id) }).catch((err) => ({ err: err.message }));
      if (r.err) throw new Error(`No body for ${id}: ${r.err}`);
      const body = r.base64Encoded ? `(binary, ${kb(Math.round(r.body.length * 0.75))})` : clip(r.body, 8000);
      return `${e ? `${e.method} ${e.status ?? ""} ${e.url} (${e.mime || "?"})\n` : ""}${body}`;
    }
    let list;
    if (d === "dom") {
      list = await inject(at(tab), readNetwork, [!!clear], "MAIN");
      if (list == null) return "No network capture on this page yet. It starts with the next page load (reload the tab to start it now).";
    } else {
      list = [...(netBuf.get(tab.id)?.values() || [])];
      if (clear) netBuf.set(tab.id, new Map());
    }
    if (filter) list = list.filter((e) => e.url.includes(filter));
    if (types) { const want = String(types).split(/[,\s]+/); list = list.filter((e) => want.includes(e.type)); }
    if (onlyErrors) list = list.filter((e) => e.failed || e.status >= 400);
    const out = list.slice(-limit);
    if (!out.length) return list.length ? "No requests match." : `No requests captured yet${d === "cdp" ? " (capture starts when Remora first attaches to the tab: reload it to see its loading requests)" : ""}.`;
    return (list.length > out.length ? `last ${out.length} of ${list.length}\n` : "") + out.map((e) =>
      `[${e.id}] ${e.method} ${e.failed ? "FAILED " + clip(e.failed, 60) : e.status ?? "…"} ${e.type || ""} ${kb(e.size)} ${e.ms != null ? e.ms + "ms" : ""} ${shortUrl(e.url)}`.replace(/ +/g, " ")).join("\n");
  },

  // Seconds, or until text/selector appears (or is gone with gone: true), or the URL contains `url`.
  async wait({ tabId, seconds, text, selector, url, gone = false, change = false, timeout = 10 }) {
    if (change) {
      // New text in the viewport (a reply, a result, an error), returned as it appears.
      const tab = await scriptableTab(tabId);
      const limit = Math.min(Math.max(timeout, 0.5), 600) * 1000;
      await inject(at(tab), watchStart, [], undefined, 3000); // (`timeout` is a parameter here)
      return newTextReport(await awaitNewText(tab.id, limit), limit, "new text");
    }
    if (text == null && selector == null && url == null) {
      const s = Math.min(Math.max(seconds ?? 1, 0), 30);
      await sleep(s * 1000);
      return `waited ${s}s`;
    }
    const tab = await scriptableTab(tabId);
    const start = Date.now(), limit = Math.min(Math.max(timeout, 0.5), 600) * 1000;
    const what = [text != null && `text "${clip(text, 40)}"`, selector && `selector ${selector}`, url && `url ~ ${url}`].filter(Boolean).join(", ");
    while (Date.now() - start < limit) {
      const t = await api.tabs.get(tab.id);
      const urlOk = url == null || ((t.url || "").includes(url) !== gone);
      let pageOk = true;
      if (urlOk && (text != null || selector != null)) {
        const r = await inject(at(tab), waitForCondition, [{ text, selector, gone }, 0], undefined, 3000).catch(() => -2); // -2: page navigating
        pageOk = r >= 0;
      }
      if (urlOk && pageOk) return `ok: ${gone ? "gone" : "found"} ${what} after ${((Date.now() - start) / 1000).toFixed(1)}s`;
      await sleep(200);
    }
    return `timed out after ${limit / 1000}s waiting for ${gone ? "no " : ""}${what}`;
  },
};

function fixUrl(url) {
  return /^[a-z][a-z\d+.-]*:/i.test(url) ? url : "https://" + url;
}

// No command may hang silently: after 45s (the bridge gives up at 60s) report where it stopped.
async function handle(method, params) {
  const h = handlers[method];
  if (!h) throw new Error(`Unknown method ${method}`);
  stage = "start";
  let timer;
  const waitS = method === "wait" ? (params.change || params.text != null || params.selector != null || params.url != null ? params.timeout ?? 10 : params.seconds ?? 1)
    : method === "type" ? params.waitReply || 0 : 0;
  const limit = 45_000 + Math.min(Math.max(Number(waitS) || 0, 0), 600) * 1000;
  try {
    return await Promise.race([
      h(params),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${method} took over ${limit / 1000}s; stuck at: ${stage}`)), limit); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
