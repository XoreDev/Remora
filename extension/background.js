// Remora — background script (service worker on Chromium, event page on Firefox/Safari).
// Connects to the local MCP hub (ws://127.0.0.1:PORT), authenticates with a token,
// and executes browser commands it receives.
//
// Input goes through one of two drivers:
//   cdp — chrome.debugger, trusted input (Chromium only)
//   dom — page events + default actions (every browser)
// "auto" picks cdp where it exists. Users can force one in the popup; each call can override it.

import { api, BROWSER, HAS_DEBUGGER, assertScriptable } from "./platform.js";
import { snapshotPage, findTarget, focusedSensitive, dialogArm, dialogDisarm, dialogDisarmAll, restoreDialogs, frameProbe, markTmpRef, clearTmpRef, refCenter, refRect, pageText, setValue, scrollRefIntoView, settle, waitForCondition, resolveRef, watchStart, watchCollect, watchStop, rememberSigs, hitCheck } from "./page.js";
import { domInput, runUserCode, viewportInfo, putFiles, dragPoints, dragDom } from "./dom.js";
import { clip, shortUrl, tabLine, describeChanges } from "./report.js";

const DEFAULT_PORT = 17345;
const CONFIG_KEYS = ["token", "port", "enabled"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ connection
let ws = null;
let state = { status: "disconnected", detail: "", since: Date.now() };
// The user's Pause (see "pause" below for what it does).
let pause = { paused: false, since: 0, stale: false, fresh: [] };
const running = new Set(); // { rej, method, params, tabId, stage, started } of each active/queued call
const tabQueues = new Map(); // tabId -> Promise tail for serializing mutating calls per tab
const tabStages = new Map(); // tabId -> latest stage text for timeout diagnostics
function setStage(tabId, text) {
  if (tabId != null) tabStages.set(tabId, text);
  for (const e of running) {
    if (tabId == null ? e.tabId == null : e.tabId === tabId) e.stage = text;
  }
}
const pauseLoaded = (api.storage.session?.get("pause").catch(() => null) ?? Promise.resolve(null))
  .then((c) => { if (c?.pause) pause = c.pause; renderBadge(); });
const savePause = () => api.storage.session?.set({ pause }).catch(() => {});
// Extension/connector update state: driven natively by Chrome Web Store lifecycle (onUpdateAvailable,
// onInstalled) plus the bridge's version from welcome. No external network calls from the extension.
const EXT_VERSION = api.runtime.getManifest().version;
let pendingUpdate = null; // version string staged by Chrome Web Store waiting to apply on reload
let justUpdated = null; // { from, to, at } after Chrome auto-updates the extension
let bridgeVersion = null; // reported by local bridge in welcome
const cmpVer = (a, b) => {
  const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
};
const updateLoaded = Promise.all([
  api.storage.session?.get("pendingUpdate").catch(() => null) ?? Promise.resolve(null),
  api.storage.local.get("justUpdated").catch(() => null),
]).then(([s, l]) => {
  if (s?.pendingUpdate && cmpVer(s.pendingUpdate, EXT_VERSION) > 0) pendingUpdate = s.pendingUpdate;
  if (l?.justUpdated && l.justUpdated.to === EXT_VERSION) justUpdated = l.justUpdated;
  else if (l?.justUpdated) api.storage.local.remove("justUpdated").catch(() => {});
});
const updatePayload = () => ({ version: EXT_VERSION, bridgeVersion, pendingUpdate, justUpdated });
const pushPopupState = () => api.runtime.sendMessage({
  type: "state",
  state: { ...state, paused: pause.paused, pausedSince: pause.since, pausedReason: pause.reason, share: shareInfo(), ...updatePayload() },
}).catch(() => {});
// The user's "Share only this tab" (see "share just this tab" below). In storage.local: a restart can't widen it.
let share = null; // { tabId, origin, until, startedAt }
const shareLoaded = api.storage.local.get("share").catch(() => ({})).then(async (c) => { share = c.share || null; renderBadge(); if (share) await checkShare(); });
// Value-free Site Memory: remembers structural UI selectors & SPA scroll panes per host so repeat visits
// skip full DOM scans (<1 ms) and auto-heal when a site redesigns. Never stores secrets, values or URL paths.
const MAX_SITES = 50, MAX_TARGETS_PER_SITE = 25;
let siteMemory = {}; // host -> { lastUsed, hits, misses, targets: { q -> { sel, role, name, shadow, hits, updatedAt } }, scrollSel }
const siteMemLoaded = api.storage.local.get("siteMemory").catch(() => ({})).then((c) => {
  if (c?.siteMemory && typeof c.siteMemory === "object") siteMemory = c.siteMemory;
});
let siteMemTimer = null;
function saveSiteMem(immediate = false) {
  if (immediate) {
    clearTimeout(siteMemTimer);
    siteMemTimer = null;
    return api.storage.local.set({ siteMemory }).catch(() => {});
  }
  if (siteMemTimer) return;
  siteMemTimer = setTimeout(() => { siteMemTimer = null; api.storage.local.set({ siteMemory }).catch(() => {}); }, 250);
}
function siteHostOf(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.host.toLowerCase() : ""; } catch { return ""; }
}
const normTargetKey = (q) => String(q || "").trim().toLowerCase().slice(0, 64);
function ensureSite(host) {
  let s = siteMemory[host];
  if (!s) {
    const hosts = Object.keys(siteMemory);
    if (hosts.length >= MAX_SITES) {
      hosts.sort((a, b) => (siteMemory[a]?.lastUsed || 0) - (siteMemory[b]?.lastUsed || 0));
      delete siteMemory[hosts[0]];
    }
    s = siteMemory[host] = { lastUsed: Date.now(), hits: 0, misses: 0, targets: {}, scrollSel: null };
  }
  s.lastUsed = Date.now();
  return s;
}
function getCachedTarget(host, query) {
  if (!host) return null;
  const e = siteMemory[host]?.targets?.[normTargetKey(query)];
  return e?.sel ? e : null;
}
function recordTargetLearn(host, query, res, hadCached) {
  if (!host) return;
  const key = normTargetKey(query);
  if (!key) return;
  if (res.fromCache) {
    const s = ensureSite(host);
    s.hits = (s.hits || 0) + 1;
    const e = s.targets[key];
    if (e) { e.hits = (e.hits || 0) + 1; e.updatedAt = Date.now(); }
    saveSiteMem();
    return;
  }
  if (res.sel) {
    const s = ensureSite(host);
    if (hadCached) s.misses = (s.misses || 0) + 1;
    const keys = Object.keys(s.targets);
    if (!s.targets[key] && keys.length >= MAX_TARGETS_PER_SITE) {
      keys.sort((a, b) => (s.targets[a]?.updatedAt || 0) - (s.targets[b]?.updatedAt || 0));
      delete s.targets[keys[0]];
    }
    s.targets[key] = { sel: res.sel, role: res.role || "", name: res.name || "", shadow: !!res.shadow, hits: 0, updatedAt: Date.now() };
    saveSiteMem();
  } else if (hadCached && siteMemory[host]?.targets?.[key]) {
    siteMemory[host].misses = (siteMemory[host].misses || 0) + 1;
    delete siteMemory[host].targets[key];
    saveSiteMem();
  }
}
function getScrollSel(host) { return (host && siteMemory[host]?.scrollSel) || null; }
function rememberScrollSel(host, sel) {
  if (!host || !sel) return;
  const s = ensureSite(host);
  if (s.scrollSel !== sel) { s.scrollSel = sel; saveSiteMem(); }
}
function siteMemoryStats() {
  const hosts = Object.keys(siteMemory);
  let controls = 0, hits = 0, misses = 0;
  for (const h of hosts) {
    const s = siteMemory[h];
    controls += Object.keys(s?.targets || {}).length + (s?.scrollSel ? 1 : 0);
    hits += s?.hits || 0;
    misses += s?.misses || 0;
  }
  return { sites: hosts.length, controls, hits, misses };
}
async function clearSiteMemory() {
  await siteMemLoaded;
  siteMemory = {};
  clearTimeout(siteMemTimer);
  siteMemTimer = null;
  await api.storage.local.remove("siteMemory").catch(() => {});
  return siteMemoryStats();
}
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
  renderBadge();
  pushPopupState();
}
function renderBadge() {
  const badge = pause?.paused ? ["II", "#9a6700"] : share ? ["TAB", "#0b6bcb"] : {
    connected: ["ON", "#1a7f37"], waiting: ["…", "#9a6700"],
    "bad-token": ["KEY", "#b42318"], "no-token": ["KEY", "#b42318"], approval: ["?", "#9a6700"],
  }[state.status];
  api.action.setBadgeText({ text: badge ? badge[0] : "" });
  if (badge) api.action.setBadgeBackgroundColor({ color: badge[1] });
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
      version: EXT_VERSION, userAgent: navigator.userAgent,
      browser: BROWSER, drivers: HAS_DEBUGGER ? ["cdp", "dom"] : ["dom"],
      ...(pendingUpdate ? { pendingUpdate } : {}),
      ...(justUpdated ? { justUpdated } : {}),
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
      bridgeVersion = msg.bridgeVersion || null;
      if (justUpdated && bridgeVersion && cmpVer(bridgeVersion, EXT_VERSION) >= 0) {
        justUpdated = null;
        api.storage.local.remove("justUpdated").catch(() => {});
      }
      Promise.all([pauseLoaded, updateLoaded]).then(sendPauseState);
      setState("connected");
      pushPopupState();
      return;
    }
    if (msg.type === "pong" || msg.id == null || !msg.method) return;
    let reply;
    try {
      reply = { id: msg.id, result: await handle(msg.method, msg.params || {}) };
    } catch (e) {
      reply = { id: msg.id, error: String(e?.message || e), ...(e?.unknown ? { unknown: true } : {}) };
    }
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
  };
  sock.onclose = (ev) => {
    // A socket we already replaced (e.g. Reconnect pressed repeatedly) must not touch current state.
    if (ws !== sock) return;
    clearInterval(pingTimer);
    ws = null;
    disarmAllDialogs();
    if (ev.code === 4001) { endAgentSession("pairing removed"); return setState("bad-token", "Token rejected by the bridge server"); }
    if (ev.code === 4002) {
      api.storage.session?.set({ replaced: true }).catch(() => {});
      endAgentSession("another browser took over");
      return setState("replaced", REPLACED_DETAIL);
    }
    setState("waiting", "Bridge not running yet. Retrying automatically.");
    scheduleReconnect(retryDelay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY);
  };
  sock.onerror = () => {};
}

api.alarms.create("remora-reconnect", { periodInMinutes: 0.5 });
api.alarms.onAlarm.addListener((a) => { if (a.name === "remora-reconnect") { connect(); expireGrants(); } });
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
api.runtime.onUpdateAvailable?.addListener((details) => {
  const next = details?.version || null;
  if (next && cmpVer(next, EXT_VERSION) > 0) {
    pendingUpdate = next;
    api.storage.session?.set({ pendingUpdate }).catch(() => {});
    sendPauseState();
    pushPopupState();
  }
});
api.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  if (reason === "update" && previousVersion && previousVersion !== EXT_VERSION) {
    pendingUpdate = null;
    api.storage.session?.remove("pendingUpdate").catch(() => {});
    justUpdated = { from: previousVersion, to: EXT_VERSION, at: Date.now() };
    await api.storage.local.set({ justUpdated }).catch(() => {});
  }
  connect();
  retireOldHook();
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
  // Disconnect however it was set (popup, settings sync): recordings end and the debugger lets go.
  if (changes.enabled && changes.enabled.newValue === false) { endAgentSession("Disconnect pressed"); detachAll(); }
  if (CONFIG_KEYS.some((k) => k in changes)) reconnect();
});
api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "getState") {
    Promise.all([pauseLoaded, shareLoaded, updateLoaded]).then(() => sendResponse({
      ...state, browser: BROWSER, hasDebugger: HAS_DEBUGGER, paused: pause.paused, pausedSince: pause.since, pausedReason: pause.reason, share: shareInfo(), ...updatePayload(),
    }));
    return true;
  }
  if (msg?.type === "share") {
    if (!String(_sender?.url || "").startsWith(api.runtime.getURL(""))) return sendResponse({ error: "only Remora's popup can share a tab" });
    const run = msg.action === "start" ? startShare(Number(msg.tabId), msg.minutes) : endShare("the user stopped it");
    run.then(() => sendResponse({ share: shareInfo(), paused: pause.paused }), (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "setPaused") {
    if (!String(_sender?.url || "").startsWith(api.runtime.getURL(""))) return sendResponse({ error: "only Remora's popup can pause" });
    setPaused(!!msg.paused).then((p) => sendResponse({ paused: p.paused }), (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "reconnect") { reconnect(); sendResponse(true); }
  if (msg?.type === "pair") {
    pair().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "diag") {
    diagMessage(msg).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "retireOldHook") {
    retireOldHook().then(sendResponse, () => sendResponse(0));
    return true;
  }
  if (msg?.type === "setEnabled") {
    setEnabled(msg.enabled).then(() => sendResponse(true));
    return true;
  }
  if (msg?.type === "siteMemory") {
    if (!String(_sender?.url || "").startsWith(api.runtime.getURL(""))) return sendResponse({ error: "only Remora's popup can manage site memory" });
    const run = msg.action === "clear" ? clearSiteMemory() : siteMemLoaded.then(siteMemoryStats);
    run.then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "applyUpdate") {
    if (!String(_sender?.url || "").startsWith(api.runtime.getURL(""))) return sendResponse({ error: "only Remora's popup can apply updates" });
    if (pendingUpdate) {
      setTimeout(() => api.runtime.reload(), 120);
      sendResponse({ reloading: true, version: pendingUpdate });
      return false;
    }
    handlers.__check_update().then((r) => {
      if (r.status === "update_available") setTimeout(() => api.runtime.reload(), 120);
      sendResponse(r);
    }, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
});
// The popup's Connect / Disconnect. Persisted: Disconnect survives browser restarts until Connect is pressed.
// Disconnect also ends every recording and releases the debugger.
async function setEnabled(enabled) {
  if (!enabled) { endAgentSession("Disconnect pressed"); detachAll(); } // (storage.onChanged repeats it: harmless)
  await api.storage.local.set({ enabled: !!enabled });
}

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
        4008: "The list of approved browsers on this computer is damaged. Run \"node setup/pair.mjs\" in the Remora folder: it says how to fix it.",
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
self.remoraRecord = (tabId, opts = {}) => startDiag(tabId, opts); // the popup's Record this tab
self.remoraStopRecording = (tabId) => endDiag(tabId, "the user stopped it"); // what the popup's Stop says
self.remoraRetireOldHook = () => retireOldHook();
self.remoraReloadOwners = () => { ownersLoaded = null; return true; }; // tests: re-read storage, as after an update
self.remoraShotCache = () => [...lastShot.keys()]; // tests: which tabs have an "unchanged" cache entry
self.remoraSetEnabled = (on) => setEnabled(on).then(() => true);
self.remoraSiteMemory = () => siteMemLoaded.then(() => ({ stats: siteMemoryStats(), data: siteMemory }));
self.remoraClearSiteMemory = () => clearSiteMemory();
self.remoraDiagDebug = () => ({
  grants, ended,
  net: [...netBuf].map(([t, m]) => [t, m.size]), console: [...consoleBuf].map(([t, b]) => [t, b.length]),
  armedTabs: [...armedTabs], cdpArms: [...cdpArms].map(([t, a]) => [t, a.length]),
});
// Without storage.session (older browsers) only onStartup marks a new browser session.
(api.storage.session ? applyStartupPolicy() : Promise.resolve()).catch(() => {}).finally(connect);
loadGrants().catch(() => {});
retireOldHook();

// ------------------------------------------------------------------ helpers
async function resolveTab(tabId, tabQuery) {
  if (tabId != null) return api.tabs.get(tabId);
  if (tabQuery) {
    const q = String(tabQuery).toLowerCase();
    let all = await api.tabs.query({});
    if (share) all = all.filter((t) => t.id === share.tabId);
    const hits = all.filter((t) => (t.title || "").toLowerCase().includes(q) || (t.url || "").toLowerCase().includes(q));
    if (!hits.length) throw new Error(`No open tab matches "${clip(tabQuery, 60)}"${share ? " (only one tab is shared)" : ""}`);
    return hits.find((t) => t.active && !t.discarded) || hits.find((t) => !t.discarded) || hits[0];
  }
  const [t] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  if (t) return t;
  const [any] = await api.tabs.query({ active: true });
  if (!any) throw new Error("No active tab found");
  return any;
}

async function scriptableTab(tabId, tabQuery) {
  let tab = await resolveTab(tabId, tabQuery);
  assertScriptable(tab);
  if (tab.discarded) {
    // Browser memory saver / Opera GX snoozed this tab: wake it quietly without stealing focus.
    setStage(tab.id, "waking sleeping tab");
    await api.tabs.reload(tab.id).catch(() => {});
    tab = (await waitForLoad(tab.id, 15_000)) || (await api.tabs.get(tab.id));
    if (tab.discarded) throw new Error(`Tab ${tab.id} is sleeping/discarded; call tabs select to wake it.`);
  }
  return tab;
}

// Resolves a ref-less semantic target ("Search", "Alex", "Send a chat") inside the page,
// checking Site Memory's cached structural selector first (<1 ms) and auto-healing on redesigns,
// optionally polling up to waitMs for dynamic menus/chats to appear in a single batch call.
async function resolveTarget(tab, target, { prefer = null, waitMs = 0 } = {}) {
  await siteMemLoaded;
  const host = siteHostOf(tab.url || "");
  const cached = getCachedTarget(host, target);
  const limit = Math.min(Math.max(Number(waitMs) || 0, 0), 15_000);
  const end = Date.now() + limit;
  for (;;) {
    if (pause.paused) throw pausedError("target", true);
    setStage(tab.id, `finding target "${clip(target, 30)}"`);
    const r = await inject(at(tab), findTarget, [target, { prefer, cached }], undefined, 4000).catch(() => null);
    if (r?.ok) {
      recordTargetLearn(host, target, r, !!cached);
      return r.ref;
    }
    if (Date.now() >= end) {
      throw new Error(`No visible element matches target "${clip(target, 60)}"${limit ? ` within ${limit}ms` : ""}; try read_page or find.`);
    }
    await sleep(100);
  }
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

// Every page call is bounded: a background tab the browser froze (or a page stuck in a dialog)
// never answers, and that must not hang the command.
// `where` is a tab id, or { tabId, frameId } for an iframe (see at()).
async function inject(where, func, args = [], world, limitMs = 10_000) {
  const { tabId, frameId = 0 } = typeof where === "object" ? where : { tabId: where };
  setStage(tabId, `page script ${func.name}`);
  if (dialogs.has(tabId)) throw new Error(dialogText(dialogs.get(tabId)));
  let timer;
  try {
    const target = frameId ? { tabId, frameIds: [frameId] } : { tabId };
    const [r] = await Promise.race([
      api.scripting.executeScript({ target, func, args, ...(world ? { world } : {}) }),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`the page didn't respond within ${limitMs / 1000}s. It may be showing an alert or confirm box: answer it in the browser (the user can), then try again. Or the browser froze this background tab: bringing it to the front wakes it`)), limitMs);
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
  let shown = frames.filter((p) => p.result.visible || opts.scope === "page");
  const foreign = share ? shown.filter((p) => originOf(p.result.url) !== share.origin).length : 0;
  if (foreign) shown = shown.filter((p) => originOf(p.result.url) === share.origin);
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
  if (foreign) parts.push(`${foreign} iframe(s) from other sites left out (only ${hostOf(share.origin)} is shared)`);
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

// One-shot MAIN-world bridge for WeakMap refs (upload, HTML5 drag): stamps a temporary attribute in the
// ISOLATED world that the MAIN-world function deletes immediately on entry, with guaranteed cleanup.
async function withTmpRefs(tab, refs, fn) {
  const tokens = [];
  try {
    for (const r of refs) {
      if (r == null) { tokens.push(null); continue; }
      const tok = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const ok = await inject(at(tab), markTmpRef, [normRef(r), tok]);
      if (!ok) throw new Error(`ref ${lbl(tab, r)} not found on the page; call read_page or find again`);
      tokens.push(tok);
    }
    return await fn(tokens);
  } finally {
    for (const tok of tokens) if (tok) await inject(at(tab), clearTmpRef, [tok]).catch(() => {});
  }
}

async function isAutoDriver(requested) {
  if (requested === "cdp" || requested === "dom") return false;
  return ((await api.storage.local.get("driver")).driver || "auto") === "auto";
}

// The tab plus the driver for it (attached to the debugger when that's the one). With a ref inside an
// iframe: the tab for that frame, page events, and the frame-local ref. If auto picks CDP but DevTools
// is already open on the tab, gracefully falls back to page events with a note.
async function driverTab(tabId, driver, ref, frameId = 0) {
  const t = await scriptableTab(tabId);
  const r = refTab(frameId ? { ...t, frameId } : t, ref);
  if (r.tab.frameId) return { d: "dom", tab: r.tab, ref: r.ref, fallbackNote: "" };
  const d = await pickDriver(driver, t);
  if (d === "cdp") {
    try {
      await attach(t.id);
    } catch (e) {
      if (e?.devtoolsConflict && await isAutoDriver(driver)) {
        return { d: "dom", tab: t, ref: r.ref, fallbackNote: ` (note: DevTools is open on tab ${t.id}; used page events instead)` };
      }
      throw e;
    }
  }
  return { d, tab: t, ref: r.ref, fallbackNote: "" };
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

// ------------------------------------------------------------------ the 0.3.0 page hook, retired
// Remora 0.3.0 registered console-hook.js in every page: it answered alert/confirm/prompt by itself even
// while nobody used Remora, and recorded console and network traffic. Its registration is removed, and pages
// that already ran it get their real dialogs back (restoreDialogs). Its passive recording in those pages
// stays until they're reloaded, but nothing reads it any more.
async function retireOldHook() {
  if (api.scripting.getRegisteredContentScripts) {
    for (const id of ["remora-console", "agent-bridge-console"]) {
      try {
        if ((await api.scripting.getRegisteredContentScripts({ ids: [id] })).length) await api.scripting.unregisterContentScripts({ ids: [id] });
      } catch {}
    }
  }
  let repaired = 0;
  for (const t of await api.tabs.query({}).catch(() => [])) {
    if (!/^(https?|file):/.test(t.url || "")) continue;
    const r = await timeout(api.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, func: restoreDialogs, world: "MAIN" }), 3000).catch(() => []);
    repaired += r.filter((x) => x?.result).length;
  }
  return repaired;
}

// ------------------------------------------------------------------ debugger (CDP, Chromium only)
const attached = new Set();
const consoleBuf = new Map(); // tabId -> [{level, text, ts, url}]

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    if (self.__remoraTestAttachError) throw new Error(self.__remoraTestAttachError);
    await api.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    // After a service-worker restart we may still be attached from before.
    const targets = self.__remoraTestAttachError ? [] : await api.debugger.getTargets();
    const ours = targets.find((t) => t.tabId === tabId && t.attached && t.extensionId === api.runtime.id);
    if (!ours) {
      const msg = String(e?.message || e);
      const conflict = /another debugger is already attached/i.test(msg);
      const err = new Error(conflict
        ? `Could not attach debugger to tab ${tabId}: DevTools (or another debugger) is already open on it. Close DevTools or use driver "dom".`
        : `Could not attach to tab ${tabId}: ${msg}`);
      if (conflict) err.devtoolsConflict = true;
      throw err;
    }
  }
  attached.add(tabId);
  await cdp(tabId, "Page.enable").catch(() => {}); // for javascriptDialogOpening
  // Console and network: only for a tab the user chose to record (see "diagnostics" below).
  if (grantFor(tabId)?.backend === "cdp") await enableCdpRecording(tabId);
  // Attaching shows the browser's "debugging this browser" bar, which shifts the page a moment later.
  // Positions taken before it settles miss (the click lands on the row below), so wait it out.
  // Measuring right as the bar appears can stall the page for seconds (Opera GX, 2026-11): give it a moment
  // first. (Until 0.3.0 the Runtime and Network enables here happened to provide that pause.)
  await sleep(100);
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
  // onDetach doesn't fire for our own detach, so forget the tab here: the next action attaches again.
  for (const tabId of [...attached]) { attached.delete(tabId); api.debugger.detach({ tabId }).catch(() => {}); }
}

// Debugger commands slower than 400 ms, with the tab's state at the time (for diagnosing slow input).
const slowLog = [];
async function cdp(tabId, method, params = {}) {
  setStage(tabId, `debugger ${method}`);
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

api.tabs.onRemoved.addListener((id) => { attached.delete(id); consoleBuf.delete(id); dialogs.delete(id); cdpArms.delete(id); armedTabs.delete(id); netBuf.delete(id); tabStages.delete(id); tabQueues.delete(id); dropGrant(id); });

// ------------------------------------------------------------------ network (cdp)
const netBuf = new Map(); // tabId -> Map requestId -> entry (last 300)
const TYPE = { XHR: "xhr", Fetch: "fetch", Document: "document", Script: "script", Stylesheet: "css", Image: "img", Font: "font", Media: "media", WebSocket: "websocket", Other: "other" };
function onNetwork(tabId, method, p) {
  if (grantFor(tabId)?.backend !== "cdp") return;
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
// Remora answers a dialog only while an action of its own runs, and only in the tab (cdp) or document (dom)
// that action works on. Outside that the page has its real dialogs and the user answers them.
//   cdp: the dialog stays open for the agent to answer (key Enter/Escape, or type for a prompt), unless the
//        action passed dialog:"accept"/"dismiss".
//   dom: dialogArm() in page.js answers in the page for the length of the action (Cancel unless the action
//        passed dialog:"accept"), because without a debugger nothing could answer a real one.
// Nested actions (type -> click -> key) each arm with their own token; the innermost explicit answer wins and
// every level reports what it saw. Disarming is idempotent and happens in finally, on Disconnect and on
// takeover; the page side also expires on its own after a minute.
const dialogs = new Map();       // tabId -> { type, message, defaultPrompt, native }
const dialogWaiters = new Map(); // tabId -> Set of resolvers for debugger commands it blocked
const cdpArms = new Map();       // tabId -> [{ token, answer, seen: [] }] actions in progress (cdp)
const armedTabs = new Set();     // tabs with dom arms in progress, for disarmAllDialogs()
const DIALOG_ARM_MS = 60_000;
const dialogText = (dl) => `A ${dl.type} dialog is open on this tab: "${clip(dl.message, 300)}". Answer it first: ` +
  (dl.type === "prompt" ? "type the answer (it's submitted), or key Escape to cancel." : dl.type === "alert" ? "key Enter." : "key Enter for OK, Escape for Cancel.") +
  " (The user can also answer it in the browser.)";
const explicitAnswer = (arms) => { for (let i = (arms || []).length - 1; i >= 0; i--) if (arms[i].answer) return arms[i].answer; return null; };
function onDialogOpening(tabId, p) {
  const dl = { type: p.type === "beforeunload" ? "leave-page" : p.type, message: p.message, defaultPrompt: p.defaultPrompt, native: p.hasBrowserHandler !== false };
  const arms = cdpArms.get(tabId);
  const ans = arms?.length ? explicitAnswer(arms) : null;
  if (ans) {
    const accept = dl.type === "alert" || ans.accept;
    api.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept }).catch(() => {});
    for (const a of arms) a.seen.push(`page showed ${dl.type} "${clip(dl.message, 200)}"; answered ${accept ? "OK" : "Cancel"}`);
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
let armSeq = 0;
// Arms dialog handling for one action. The function it returns disarms and reports what the action caused;
// calling it again does nothing (it runs in finally too).
async function armDialogs(tab, d, dialog) {
  const answer = dialog === "accept" || dialog === "dismiss" ? { accept: dialog === "accept" } : null;
  const token = `a${++armSeq}`;
  let done = false;
  if (d === "dom") {
    armedTabs.add(tab.id);
    await timeout(inject(at(tab), dialogArm, [token, answer, DIALOG_ARM_MS], "MAIN"), 3000).catch(() => {});
    return async () => {
      if (done) return "";
      done = true;
      const seen = await timeout(inject(at(tab), dialogDisarm, [token], "MAIN"), 2000).catch(() => []);
      return (seen || []).map((x) => `\npage showed ${x.type} "${clip(x.message, 200)}"; answered ${x.answered}` +
        (x.type !== "alert" && !answer ? ' (pass dialog:"accept" to answer OK)' : "")).join("");
    };
  }
  const entry = { token, answer, seen: [] };
  if (!cdpArms.has(tab.id)) cdpArms.set(tab.id, []);
  cdpArms.get(tab.id).push(entry);
  return async () => {
    if (done) return "";
    done = true;
    const list = cdpArms.get(tab.id) || [];
    const i = list.indexOf(entry);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) cdpArms.delete(tab.id);
    return entry.seen.map((l) => "\n" + l).join("") + (dialogs.has(tab.id) ? "\n" + dialogText(dialogs.get(tab.id)) : "");
  };
}
// Disconnect, takeover, a dropped bridge: no action is running any more, so nothing may answer for the user.
function disarmAllDialogs() {
  cdpArms.clear();
  for (const tabId of armedTabs) {
    api.scripting.executeScript({ target: { tabId, allFrames: true }, func: dialogDisarmAll, world: "MAIN" }).catch(() => {});
  }
  armedTabs.clear();
}

// ------------------------------------------------------------------ diagnostics (console and network)
// Off by default. The user turns it on for one tab, for a limited time, in the popup ("Record this tab");
// nothing the agent does can turn it on, and reading while it's off records nothing. Metadata by default
// (request lines, console messages); response bodies only if the user also chose them.
//   cdp backend (Chromium with the debugger): Runtime and Network events for that tab only.
//   dom backend (Firefox, Safari, "Page events"): diagnostics.js injected into that tab's pages only.
// It ends when the time is up, when the user stops it, on Disconnect, on takeover by another browser, and
// when the tab closes. Grants live in storage.session (a browser restart ends them).
let grants = {};  // tabId -> { until, bodies, backend, startedAt }
let ended = {};   // tabId -> { at, why } the last recording that ended, for the tools' "off" message
async function loadGrants() {
  const c = await api.storage.session?.get(["diagGrants", "diagEnded"]).catch(() => null);
  grants = c?.diagGrants || {};
  ended = c?.diagEnded || {};
  expireGrants();
}
const saveGrants = () => api.storage.session?.set({ diagGrants: grants, diagEnded: ended }).catch(() => {});
function grantFor(tabId) {
  const g = grants[tabId];
  if (!g) return null;
  if (Date.now() >= g.until) { endDiag(tabId, "its time ran out"); return null; }
  return g;
}
function expireGrants() { for (const id of Object.keys(grants)) grantFor(Number(id)); }
function dropGrant(tabId) { if (grants[tabId]) { delete grants[tabId]; saveGrants(); } }
const expiryTimers = new Map();
async function startDiag(tabId, { minutes = 15, bodies = false } = {}) {
  const tab = await scriptableTab(tabId);
  const mins = Math.min(Math.max(Number(minutes) || 15, 0.01), 60);
  const backend = HAS_DEBUGGER && (await api.storage.local.get("driver")).driver !== "dom" ? "cdp" : "dom";
  if (grants[tab.id]) await endDiag(tab.id, "restarted");
  grants[tab.id] = { until: Date.now() + mins * 60_000, bodies: !!bodies, backend, startedAt: Date.now() };
  delete ended[tab.id];
  await saveGrants();
  clearTimeout(expiryTimers.get(tab.id));
  expiryTimers.set(tab.id, setTimeout(() => grantFor(tab.id), mins * 60_000 + 50));
  if (backend === "cdp") { await attach(tab.id); await enableCdpRecording(tab.id); }
  else await injectRecording(tab.id);
  return diagInfo(tab.id);
}
async function enableCdpRecording(tabId) {
  await cdp(tabId, "Runtime.enable").catch(() => {});
  await cdp(tabId, "Network.enable", { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 }).catch(() => {});
}
async function injectRecording(tabId) {
  const g = grantFor(tabId);
  if (!g || g.backend !== "dom") return;
  await api.scripting.executeScript({ target: { tabId }, files: ["diagnostics.js"], world: "MAIN" });
  await api.scripting.executeScript({
    target: { tabId }, world: "MAIN", args: [g.until, g.bodies],
    func: (until, bodies) => window[Symbol.for("remora.diag")]?.start({ until, bodies }),
  });
}
async function endDiag(tabId, why) {
  const g = grants[tabId];
  if (!g) return;
  delete grants[tabId];
  ended[tabId] = { at: Date.now(), why };
  clearTimeout(expiryTimers.get(tabId));
  expiryTimers.delete(tabId);
  netBuf.delete(tabId);
  consoleBuf.delete(tabId);
  saveGrants();
  if (g.backend === "cdp" && attached.has(tabId)) {
    await api.debugger.sendCommand({ tabId }, "Network.disable").catch(() => {});
    await api.debugger.sendCommand({ tabId }, "Runtime.disable").catch(() => {});
  }
  await timeout(api.scripting.executeScript({
    target: { tabId }, world: "MAIN", func: () => window[Symbol.for("remora.diag")]?.stop(),
  }), 3000).catch(() => {});
}
// A new page in a recorded tab (dom backend): record there too. The page's first few milliseconds can be
// missed; Resource Timing still lists what it loaded.
api.tabs.onUpdated.addListener((id, info) => {
  if (info.status === "loading" && grants[id]?.backend === "dom") injectRecording(id).catch(() => {});
});
function endAgentSession(why) {
  disarmAllDialogs();
  for (const id of Object.keys(grants)) endDiag(Number(id), why);
}
function diagInfo(tabId) {
  const g = grantFor(tabId);
  return g ? { on: true, until: g.until, bodies: g.bodies, backend: g.backend } : { on: false, ended: ended[tabId] || null };
}
async function diagMessage(msg) {
  if (msg.action === "start") return startDiag(msg.tabId, msg);
  if (msg.action === "stop") { await endDiag(msg.tabId, "the user stopped it"); return diagInfo(msg.tabId); }
  return diagInfo(msg.tabId);
}
const clock = (t) => new Date(t).toTimeString().slice(0, 5);
function recordingOff(tabId, what) {
  const e = ended[tabId];
  return `${what} isn't recorded for tab ${tabId}` + (e ? ` (recording ended at ${clock(e.at)}: ${e.why})` : "") +
    `. Only the user can turn it on: in the Remora popup on that tab, "Record this tab". Reading this doesn't start it.`;
}

if (HAS_DEBUGGER) {
  api.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
  api.debugger.onEvent.addListener((src, method, p) => {
    if (method === "Page.javascriptDialogOpening") return onDialogOpening(src.tabId, p);
    if (method.startsWith("Network.")) return onNetwork(src.tabId, method, p);
    if (method === "Page.javascriptDialogClosed") return void dialogs.delete(src.tabId);
    if (grantFor(src.tabId)?.backend !== "cdp") return;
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
// Viewport + 300px margin matches what describeChanges reports and avoids scanning 10k offscreen nodes twice per click.
const pageState = (tab, within) => timeout(inject(at(tab), snapshotPage, [{ mode: "state", scope: "viewport", margin: 300, maxChars: 1e5, within }]), 4000)
  .then((st) => {
    if (!st || !tab.frameId) return st;
    const alias = aliasOf(tab.id, tab.frameId);
    const pre = (l) => prefixRefs(l, alias);
    return { ...st, lines: st.lines.map(pre), focus: pre(st.focus || ""), offscreen: st.offscreen.map((r) => `${alias}.${r}`) };
  });

async function withChanges(tab, changes, run, within = null, { d = HAS_DEBUGGER ? "cdp" : "dom", dialog } = {}) {
  const dialogsAfter = await armDialogs(tab, d, dialog);
  try {
    return await changesAround(tab, changes, run, within, dialogsAfter);
  } finally {
    await dialogsAfter(); // no-op when already reported; disarms after an error or a timeout
  }
}
async function changesAround(tab, changes, run, within, dialogsAfter) {
  if (changes === false) { const r = await run(); return r + await dialogsAfter(); }
  const before = await pageState(tab, within).catch(() => null);
  const created = [];
  // Only tabs this page opened (its window.open or a target=_blank link): a tab the user or another AI session
  // opens meanwhile isn't this action's doing.
  const onCreated = (t) => { if (t.openerTabId === tab.id) created.push(t); };
  api.tabs.onCreated.addListener(onCreated);
  let result;
  try {
    result = await run();
    if (dialogs.has(tab.id)) return result + await dialogsAfter(); // the page is frozen until it's answered
    await sleep(40);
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
async function awaitNewText(tabId, limitMs, exclude = "", quietMs = 450) {
  const start = Date.now();
  let firstAt = 0, lastAt = 0, lastCount = 0, last = null;
  const mine = (t) => exclude && (exclude.includes(t) || t.includes(exclude));
  for (;;) {
    if (pause.paused) break; // the call itself was already stopped; stop watching the page too
    setStage(tabId, "waiting for new text");
    const r = await timeout(inject(tabId, watchCollect), 3000).catch(() => ({ lost: true }));
    if (r.lost) await timeout(inject(tabId, watchStart), 3000).catch(() => {}); // page reloaded or navigated
    else {
      const real = r.real.filter((t) => !mine(t));
      if (real.length) {
        if (real.length !== lastCount) { lastCount = real.length; lastAt = Date.now(); }
        last = real;
        if (!firstAt) firstAt = Date.now();
        const quiet = Date.now() - lastAt >= quietMs && !r.typing && !r.pending.length;
        if (quiet || Date.now() - firstAt >= 8000) break;
      }
    }
    if (Date.now() - start >= limitMs) break;
    await sleep(120);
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
// Who opened each agent tab: tabId -> the MCP session's id (__owner, from the bridge). "" = a bridge from
// before session ids; "?" = recorded by Remora 0.3.0, owner unknown (close_mine leaves those alone).
// Kept in memory and written to storage.session in order, so two sessions opening tabs at once can't lose one.
let ownersLoaded = null;
let ownersWrite = Promise.resolve();
function agentTabs() {
  ownersLoaded ||= api.storage.session?.get("agentTabs").catch(() => null).then((c) => {
    const v = c?.agentTabs;
    if (Array.isArray(v)) return new Map(v.map((id) => [id, "?"]));
    return new Map(Object.entries(v || {}).map(([id, o]) => [Number(id), o]));
  }) || Promise.resolve(new Map());
  return ownersLoaded;
}
async function saveOwners() {
  const m = await agentTabs();
  const snapshot = Object.fromEntries(m);
  ownersWrite = ownersWrite.then(() => api.storage.session?.set({ agentTabs: snapshot })).catch(() => {});
  return ownersWrite;
}
const ownerLabel = (o, me) => (o == null ? "" : o === me ? "  (yours)" : o === "?" ? "  (an AI's, owner unknown)" : "  (another AI session's)");
async function rememberAgentTab(tab, owner = "") {
  (await agentTabs()).set(tab.id, owner);
  await saveOwners();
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
      return rememberAgentTab(tab, owner);
    }
  }
}
api.tabs.onRemoved.addListener(async (id) => {
  if ((await agentTabs()).delete(id)) await saveOwners();
});

// ------------------------------------------------------------------ commands
const handlers = {
  __diag: async () => ({ slowDebuggerCommands: slowLog }),
  async __reload() {
    setTimeout(() => api.runtime.reload(), 200);
    return "extension reloading";
  },
  async __check_update() {
    if (typeof api.runtime.requestUpdateCheck !== "function") {
      return { status: "unsupported", currentVersion: EXT_VERSION, pendingUpdate };
    }
    const r = await new Promise((resolve) => {
      try {
        const ret = api.runtime.requestUpdateCheck((status, details) => resolve({ status, version: details?.version || null }));
        if (ret && typeof ret.then === "function") ret.then((v) => resolve({ status: v?.status || "no_update", version: v?.version || null }), () => resolve({ status: "error", version: null }));
      } catch {
        resolve({ status: "error", version: null });
      }
    });
    if (r.status === "update_available" && r.version && cmpVer(r.version, EXT_VERSION) > 0) {
      pendingUpdate = r.version;
      api.storage.session?.set({ pendingUpdate }).catch(() => {});
      sendPauseState();
      pushPopupState();
    }
    return { status: r.status, version: r.version || pendingUpdate, currentVersion: EXT_VERSION, pendingUpdate };
  },
  async __apply_update() {
    setTimeout(() => api.runtime.reload(), 200);
    return { reloading: true, currentVersion: EXT_VERSION, pendingUpdate };
  },

  async tabs({ action = "list", tabId, url, query, active = true, __owner: me = "" }) {
    if (action === "list") {
      let all = await api.tabs.query({});
      if (share) all = all.filter((t) => t.id === share.tabId);
      if (query) {
        const q = query.toLowerCase();
        all = all.filter((t) => (t.title || "").toLowerCase().includes(q) || (t.url || "").toLowerCase().includes(q));
      }
      all.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
      const lines = [];
      let win = null;
      const windows = new Set(all.map((t) => t.windowId)).size;
      const owners = await agentTabs();
      for (const t of all) {
        if (windows > 1 && t.windowId !== win) { win = t.windowId; lines.push(`window ${win}:`); }
        lines.push(tabLine(t) + ownerLabel(owners.get(t.id), me) + (grants[t.id] && grantFor(t.id) ? "  (recording)" : ""));
      }
      return `${all.length} tabs${query ? ` matching "${query}"` : ""} (* = active; id title | url)\n${lines.join("\n")}`;
    }
    if (action === "create") {
      const t = await api.tabs.create({ url: url ? fixUrl(url) : undefined, active });
      await rememberAgentTab(t, me);
      return tabLine(url ? await waitForLoad(t.id) : t);
    }
    if (action === "close_mine") {
      // Only this session's tabs: never another session's, the user's, or ones whose owner is unknown.
      const owners = await agentTabs();
      const ids = [...owners].filter(([, o]) => o === me).map(([id]) => id);
      const open = (await api.tabs.query({})).filter((t) => ids.includes(t.id)).map((t) => t.id);
      if (open.length) await api.tabs.remove(open);
      for (const id of ids) owners.delete(id);
      await saveOwners();
      return `closed ${open.length} tab(s) this session opened`;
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
  // For setup/check.mjs: what this browser lets Remora do, each part on its own.
  async readiness() {
    const siteAccess = await api.permissions.contains({ origins: ["<all_urls>"] }).catch(() => null);
    const { driver = "auto" } = await api.storage.local.get(["driver"]);
    return {
      browser: BROWSER, version: api.runtime.getManifest().version,
      siteAccess, // false: the user hasn't allowed all sites (Firefox and Safari ask; Chromium can be limited too)
      input: { drivers: HAS_DEBUGGER ? ["cdp", "dom"] : ["dom"], chosen: driver },
      tabGroups: !!(api.tabGroups && api.tabs.group),
      dialogs: HAS_DEBUGGER ? "debugger" : "page hook",
      scripting: !!api.scripting?.executeScript,
      paused: pause.paused,
      share: shareInfo(),
    };
  },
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

  // Only the tab the user can see is captured, and the user's focus is left alone: a background tab (or a
  // minimized window) gets a clear answer instead of a switch, unless the call passes focus:true. Arguments
  // are checked before anything changes. If the visible tab changes while capturing (the user switched),
  // the image is thrown away and the "unchanged" cache isn't touched, so another tab's pixels never come
  // back under this tab's id.
  async screenshot({ tabId, quality = 70, maxWidth = 1024, ref, target, waitMs = 0, force = false, focus = false, driver }) {
    if (ref != null && splitRef(ref).frameId) throw new Error(`Element screenshots inside iframes aren't supported; take a screenshot without ref.`);
    if (!(Number(quality) >= 1 && Number(quality) <= 100)) throw new Error("quality is 1-100");
    if (!(Number(maxWidth) >= 0)) throw new Error("maxWidth is a number of pixels (0: full size)");
    const d = await pickDriver(driver);
    let tab = await scriptableTab(tabId);
    if (ref == null && target) ref = await resolveTarget(tab, target, { waitMs });
    const shown = async (t) => {
      const w = await api.windows.get(t.windowId).catch(() => null);
      const [front] = await api.tabs.query({ active: true, windowId: t.windowId });
      return front?.id === t.id && w?.state !== "minimized";
    };
    let switched = "";
    if (!(await shown(tab))) {
      if (!focus) {
        throw new Error(`Tab ${tab.id} isn't on screen (it's a background tab or its window is minimized), so it wasn't captured ` +
          `and the user's view wasn't changed. Pass focus:true to bring it to the front first, or tabs select it.`);
      }
      tab = await api.tabs.update(tab.id, { active: true });
      const w = await api.windows.get(tab.windowId).catch(() => null);
      if (w?.state === "minimized") await api.windows.update(tab.windowId, { state: "normal" }).catch(() => {});
      switched = `brought tab ${tab.id} to the front; `;
      await sleep(300);
    }
    let rect = null;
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
    let data, cssW = region.width, cssH = region.height, usedDriver = d;
    if (usedDriver === "cdp") {
      try {
        await attach(tab.id);
      } catch (e) {
        if (e?.devtoolsConflict && await isAutoDriver(driver)) usedDriver = "dom";
        else throw e;
      }
    }
    if (usedDriver === "cdp") {
      const vv = (await cdp(tab.id, "Page.getLayoutMetrics")).cssVisualViewport;
      if (!rect) { cssW = vv.clientWidth; cssH = vv.clientHeight; } // excludes scrollbars
      const s = maxWidth > 0 ? Math.min(1, maxWidth / cssW) : 1;
      if (self.__remoraTestShotDelay) await sleep(self.__remoraTestShotDelay); // tests: time to switch tabs here
      const capture = cdp(tab.id, "Page.captureScreenshot", {
        format: "jpeg", quality,
        // scale s/dpr => s image pixels per CSS pixel.
        clip: { x: vv.pageX + region.x, y: vv.pageY + region.y, width: cssW, height: cssH, scale: s / vp.dpr },
      });
      capture.catch(() => {});
      // A tab that goes to the background mid-capture can stop rendering, and the capture then waits. Watch
      // for that and give up at once with the real reason.
      let watching = true;
      const watch = (async () => {
        while (watching) {
          await sleep(200);
          if (watching && !(await shown(tab))) throw new Error(`Tab ${tab.id} stopped being the visible tab while it was captured (the user switched tabs), so the image was discarded. Try again.`);
        }
      })();
      let shot;
      try { shot = await Promise.race([capture, watch]); } finally { watching = false; }
      data = shot.data;
    } else {
      // Every browser: capture the visible tab, then crop/scale on a canvas. Chromium allows about two
      // captures per second, so space them out instead of failing.
      const wait = lastCaptureAt + 550 - Date.now();
      if (wait > 0) await sleep(wait);
      lastCaptureAt = Date.now();
      if (self.__remoraTestShotDelay) await sleep(self.__remoraTestShotDelay); // tests: time to switch tabs here
      const dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality });
      if (!(await shown(tab))) throw new Error(`The visible tab changed while capturing tab ${tab.id} (the user switched tabs), so the image was discarded. Try again.`);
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
    if (!(await shown(tab))) throw new Error(`Tab ${tab.id} stopped being the visible tab while it was captured (the user switched tabs), so the image was discarded. Try again.`);
    const s = maxWidth > 0 ? Math.min(1, maxWidth / cssW) : 1;
    const width = Math.round(cssW * s), height = Math.round(cssH * s);
    if (!rect) shotScale.set(tab.id, s);
    const key = `${rect ? "ref" + ref : "full"}:${hash(data)}`;
    const unchanged = !force && lastShot.get(tab.id) === key;
    lastShot.set(tab.id, key);
    return {
      tabId: tab.id, url: tab.url, data: unchanged ? null : data, unchanged, width, height,
      cssWidth: Math.round(cssW), cssHeight: Math.round(cssH), scale: s, element: rect ? String(ref) : null, driver: usedDriver, switched,
    };
  },

  async click({ tabId, ref, target, waitMs = 0, x, y, coords, button = "left", clickCount = 1, modifiers, driver, changes, dialog }) {
    if (ref == null && target) {
      const t0 = await scriptableTab(tabId);
      ref = await resolveTarget(t0, target, { prefer: "click", waitMs });
      tabId = t0.id;
    }
    const dt = await driverTab(tabId, driver, ref);
    const { d, tab, fallbackNote } = dt;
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
        return `clicked ${ref != null ? `[${lbl(tab, ref)}] ` : ""}${r.target} at (${Math.round(r.x)}, ${Math.round(r.y)}) via dom${noteText(r)}${note}${fallbackNote}`;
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

  async hover({ tabId, ref, target, waitMs = 0, x, y, coords, driver, changes }) {
    if (ref == null && target) {
      const t0 = await scriptableTab(tabId);
      ref = await resolveTarget(t0, target, { prefer: "click", waitMs });
      tabId = t0.id;
    }
    const dt = await driverTab(tabId, driver, ref);
    const { d, tab, fallbackNote } = dt;
    ref = dt.ref;
    const p0 = ref == null ? toCss(tab, x, y, coords) : null;
    if (ref == null && !p0) throw new Error("Pass either ref or both x and y");
    if (ref != null) ({ ref } = await checkRef(tab, ref));
    return withChanges(tab, changes, async () => {
      if (d === "dom") {
        const r = await dom(tab, "hover", { ref: ref != null ? normRef(ref) : null, x: p0?.x, y: p0?.y });
        return `hovering over ${r.target} via dom${noteText(r)}${fallbackNote}`;
      }
      const p = ref != null ? await point(tab, { ref }) : p0;
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
      return `hovering at (${Math.round(p.x)}, ${Math.round(p.y)}) via cdp`;
    }, null, { d });
  },

  // One call for the usual sequence: focus a field (ref or target), clear it, type, press Enter (submit).
  async type({ text, ref, target, waitMs = 0, clear = false, submit = false, waitReply = 0, tabId, driver, changes, dialog }) {
    const tab0 = await scriptableTab(tabId);
    // A prompt() is open: the text is its answer.
    if (dialogs.get(tab0.id)?.type === "prompt") return answerDialog(tab0.id, true, text);
    if (ref == null && target) ref = await resolveTarget(tab0, target, { prefer: "input", waitMs });
    const dt = await driverTab(tab0.id, driver, ref);
    const { d, tab, fallbackNote } = dt;
    const full = ref != null ? lbl(tab, dt.ref) : null; // the ref as the agent wrote it
    ref = dt.ref;
    if (waitReply > 0) {
      // Watch from before sending; our own message is excluded by its text.
      // Default changes:false during waitReply so we don't burn 400-800ms snapshotting our own message before listening.
      await timeout(inject(at(tab), watchStart, [ref != null ? normRef(ref) : null]), 3000).catch(() => {});
      const sent = await handlers.type({ text, ref: full, clear, submit, tabId: tab.id, driver: d, changes: changes ?? false, dialog });
      const limit = Math.min(waitReply, 600) * 1000;
      return `${sent}\n${newTextReport(await awaitNewText(tab.id, limit, text), limit, "reply")}`;
    }
    return withChanges(tab, changes, async () => {
      const parts = [];
      if (d === "dom") {
        // Fused single-injection path: focus + clear + sensitivity check + insertText + Enter in one IPC call.
        let note = "";
        if (ref != null) {
          ({ ref, note } = await checkRef(tab, ref));
          parts.push(`focused [${lbl(tab, ref)}]${note}`);
        }
        const r = await dom(tab, "type", { text, ref: ref != null ? normRef(ref) : null, clear, submit });
        const what = r.secret ? "typed into a hidden-value field" : `typed ${text.length} chars`;
        parts.push(`${what} via dom${noteText(r)}${fallbackNote}`);
        if (submit) parts.push("pressed Enter");
        return parts.join(", ");
      }
      if (ref != null) {
        const r = await handlers.click({ tabId: tab.id, ref: full, driver: d, changes: false });
        parts.push(`focused [${r.match(/\[([\d.]+)\]/)?.[1] ?? full}]${r.includes("(note:") ? r.slice(r.indexOf(" (note:")) : ""}`);
      }
      if (clear) await handlers.key({ tabId: tab.id, keys: "ctrl+a Backspace", driver: d, changes: false, frameId: tab.frameId });
      // Into a password, one-time-code or card field: not even the length goes back.
      const secret = await timeout(inject(at(tab), focusedSensitive, [ref != null ? normRef(ref) : null]), 2000).catch(() => false);
      const what = secret ? "typed into a hidden-value field" : `typed ${text.length} chars`;
      await cdp(tab.id, "Input.insertText", { text });
      parts.push(`${what} via cdp`);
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
    const { d, tab, fallbackNote } = await driverTab(tab0.id, driver, null, frameId);
    return withChanges(tab, changes, async () => {
      if (d === "dom") return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""} via dom${noteText(await dom(tab, "key", { combos, repeat }))}${fallbackNote}`;
      for (let r = 0; r < repeat; r++) for (const c of combos) await pressCombo(tab.id, c);
      return `pressed ${keys}${repeat > 1 ? ` x${repeat}` : ""} via cdp`;
    }, null, { d, dialog });
  },

  async scroll({ tabId, direction = "down", amount = 3, x, y, coords, ref, target, waitMs = 0, driver }) {
    const tab0 = await scriptableTab(tabId);
    if (ref == null && target) ref = await resolveTarget(tab0, target, { waitMs });
    const where = async (pos) => {
      if (pos) return ` → ${pos.y}/${pos.h}`;
      const v = await inject(at(tab0), viewportInfo);
      return ` → ${v.scrollY}/${v.height}`;
    };
    if (ref != null) {
      const ft = refTab(tab0, ref);
      ({ ref } = await checkRef(ft.tab, ft.ref));
      if (!await inject(at(ft.tab), scrollRefIntoView, [normRef(ref)])) throw new Error(`ref ${lbl(ft.tab, ref)} not found`);
      const v = await inject(at(ft.tab), viewportInfo);
      return `scrolled [${lbl(ft.tab, ref)}] into view → ${v.scrollY}/${v.height}`;
    }
    let p = toCss(tab0, x, y, coords);
    if (!p) { const vp = await inject(at(tab0), viewportInfo); p = { x: vp.w / 2, y: vp.h / 2 }; }
    await siteMemLoaded;
    const host = siteHostOf(tab0.url || "");
    const scrollSel = getScrollSel(host);
    if (direction === "top" || direction === "bottom") {
      const r = await dom(tab0, "scroll", { x: p.x, y: p.y, jump: direction, scrollSel });
      if (r.pos?.scrollSel) rememberScrollSel(host, r.pos.scrollSel);
      return `scrolled to ${direction}${await where(r.pos)} via dom${noteText(r)}`;
    }
    const dist = amount * 100;
    const [dx, dy] = { up: [0, -dist], down: [0, dist], left: [-dist, 0], right: [dist, 0] }[direction];
    let d = await pickDriver(driver, tab0);
    // CDP mouseWheel stalls on unfocused Chromium/Opera windows; route auto directly to dom there.
    if (d === "cdp" && await isAutoDriver(driver)) {
      const w = await api.windows.get(tab0.windowId).catch(() => null);
      if (w && !w.focused) d = "dom";
    }
    if (d === "dom") {
      const r = await dom(tab0, "scroll", { x: p.x, y: p.y, dx, dy, scrollSel });
      if (r.pos?.scrollSel) rememberScrollSel(host, r.pos.scrollSel);
      return `scrolled ${direction} ${amount}${await where(r.pos)} via dom${noteText(r)}`;
    }
    let tab;
    try {
      tab = await controlledTab(tabId);
    } catch (e) {
      if (e?.devtoolsConflict && await isAutoDriver(driver)) {
        const r = await dom(tab0, "scroll", { x: p.x, y: p.y, dx, dy });
        return `scrolled ${direction} ${amount}${await where()} via dom${noteText(r)} (note: DevTools is open on tab ${tab0.id}; used page events instead)`;
      }
      throw e;
    }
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
        const r = await withTmpRefs(tab, [ref, toRef], ([tmpFrom, tmpTo]) =>
          inject(at(tab), dragDom, [normRef(ref), toRef, p ? p.x : null, p ? p.y : null, tmpFrom, tmpTo], "MAIN", 15_000));
        if (!r?.ok) throw new Error(r?.error || "drag failed");
        return `dragged [${lbl(tab, ref)}] to ${where} via dom (${r.how}${r.accepted === false ? "; the target didn't accept the drop" : ""})${dt.fallbackNote || ""}`;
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

  async upload({ ref, target, waitMs = 0, files, tabId, changes }) {
    if (!Array.isArray(files) || !files.length) throw new Error("upload needs at least one file");
    const t0 = await scriptableTab(tabId);
    if (ref == null && target) ref = await resolveTarget(t0, target, { prefer: "click", waitMs });
    const ft = refTab(t0, ref);
    const tab = ft.tab;
    ({ ref } = await checkRef(tab, ft.ref));
    return withChanges(tab, changes, async () => {
      const r = await withTmpRefs(tab, [ref], ([tmpTok]) => inject(at(tab), putFiles, [normRef(ref), files, tmpTok], "MAIN", 30_000));
      if (!r?.ok) throw new Error(r?.error || "upload failed");
      const names = files.map((f) => `${f.name} (${f.size} B)`).join(", ");
      return `${names} ${r.how} [${lbl(tab, ref)}]`;
    });
  },

  async form_input({ ref, target, waitMs = 0, value, tabId, changes }) {
    const t0 = await scriptableTab(tabId);
    if (ref == null && target) ref = await resolveTarget(t0, target, { prefer: "form", waitMs });
    const ft = refTab(t0, ref);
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
    const runDom = async () => {
      const tab = await scriptableTab(tabId);
      const r = await inject(at(tab), runUserCode, [code], "MAIN");
      if (!r?.ok) throw new Error(r?.error || "javascript failed");
      return r.undef ? "undefined" : r.value;
    };
    if (d === "dom") return runDom();
    let tab;
    try {
      tab = await controlledTab(tabId);
    } catch (e) {
      if (e?.devtoolsConflict && await isAutoDriver(driver)) return runDom();
      throw e;
    }
    const fail = (x) => { throw new Error(x.exceptionDetails.exception?.description || x.exceptionDetails.text); };
    const r = await cdp(tab.id, "Runtime.evaluate", { expression: code, awaitPromise: true, replMode: true, userGesture: true, timeout: 30_000 });
    if (r.exceptionDetails) fail(r);
    let obj = r.result;
    // REPL mode awaits top-level await but hands back a returned promise as is; the dom driver waits for it,
    // so this does too (otherwise the result is "{}").
    if (obj.subtype === "promise" && obj.objectId) {
      const p = await cdp(tab.id, "Runtime.awaitPromise", { promiseObjectId: obj.objectId, returnByValue: true });
      if (p.exceptionDetails) fail(p);
      obj = p.result;
    } else if (obj.objectId && obj.subtype !== "node") {
      const v = await cdp(tab.id, "Runtime.callFunctionOn", { objectId: obj.objectId, functionDeclaration: "function () { return this; }", returnByValue: true });
      api.debugger.sendCommand({ tabId: tab.id }, "Runtime.releaseObject", { objectId: obj.objectId }).catch(() => {});
      obj = v.exceptionDetails ? obj : v.result;
    }
    if (obj.type === "undefined") return "undefined";
    return obj.value !== undefined ? obj.value : (obj.description ?? obj.type);
  },

  async console_messages({ tabId, onlyErrors, pattern, limit = 30, clear }) {
    const tab = await scriptableTab(tabId);
    const g = grantFor(tab.id);
    if (!g) return recordingOff(tab.id, "The console");
    let buf, total;
    if (g.backend === "dom") {
      const r = await inject(at(tab), (f) => window[Symbol.for("remora.diag")]?.console(f) ?? null, [{ onlyErrors, pattern, limit }], "MAIN");
      if (!r) return "Recording is on, but this page hasn't loaded the recorder yet (it starts as the page loads). Try again in a moment.";
      ({ list: buf, total } = r);
      if (clear) await inject(at(tab), () => window[Symbol.for("remora.diag")]?.clear("console"), [], "MAIN");
    } else {
      buf = consoleBuf.get(tab.id) || [];
      if (onlyErrors) buf = buf.filter((e) => e.level === "error");
      if (pattern) buf = buf.filter((e) => e.text.includes(pattern));
      total = buf.length;
      buf = buf.slice(-limit);
      if (clear) consoleBuf.set(tab.id, []);
    }
    if (!buf.length) return "No console messages since recording began.";
    return (total > buf.length ? `last ${buf.length} of ${total}\n` : "") +
      buf.map((e) => `[${e.level}] ${clip(e.text, 300)}${e.url && e.level === "error" ? ` @ ${shortUrl(e.url)}` : ""}`).join("\n");
  },

  // Requests the page made: [id] METHOD status type size time url. id: one response body (if the user
  // chose to keep bodies).
  async network({ tabId, filter, onlyErrors, types, limit = 40, clear, id }) {
    const tab = await scriptableTab(tabId);
    const g = grantFor(tab.id);
    if (!g) return recordingOff(tab.id, "Network traffic");
    const noBodies = "Response bodies aren't part of this recording. The user can restart it in the Remora popup with \"Also keep response bodies\".";
    const typeList = types ? String(types).split(/[,\s]+/).filter(Boolean) : null;
    if (id != null) {
      if (!g.bodies) return noBodies;
      if (g.backend === "dom") {
        const e = await inject(at(tab), (x) => window[Symbol.for("remora.diag")]?.body(x) ?? null, [String(id)], "MAIN");
        if (!e) throw new Error(`No request ${id}; call network again`);
        if (e.body == null) return `${e.method} ${e.status ?? ""} ${e.url}\n(no body kept: only text responses from fetch/XHR, up to 20 kB each${e.dropped ? "; this one was dropped to stay under 1 MB" : ""})`;
        return `${e.method} ${e.status} ${e.url} (${e.mime || "?"})${e.truncated ? " [first 20 kB]" : ""}\n${clip(e.body, 8000)}`;
      }
      const e = netBuf.get(tab.id)?.get(String(id));
      const r = await cdp(tab.id, "Network.getResponseBody", { requestId: String(id) }).catch((err) => ({ err: err.message }));
      if (r.err && /evicted/i.test(r.err)) return `${e ? `${e.method} ${e.status ?? ""} ${e.url}
` : ""}(the browser didn't keep this body: it keeps at most 2 MB per response and 10 MB per tab)`;
      if (r.err) throw new Error(`No body for ${id}: ${r.err}`);
      const body = r.base64Encoded ? `(binary, ${kb(Math.round(r.body.length * 0.75))})` : clip(r.body, 8000);
      return `${e ? `${e.method} ${e.status ?? ""} ${e.url} (${e.mime || "?"})\n` : ""}${body}`;
    }
    let list, total;
    if (g.backend === "dom") {
      const r = await inject(at(tab), (f) => window[Symbol.for("remora.diag")]?.requests(f) ?? null, [{ filter, onlyErrors, types: typeList, limit }], "MAIN");
      if (!r) return "Recording is on, but this page hasn't loaded the recorder yet (it starts as the page loads). Try again in a moment.";
      ({ list, total } = r);
      if (clear) await inject(at(tab), () => window[Symbol.for("remora.diag")]?.clear("network"), [], "MAIN");
    } else {
      list = [...(netBuf.get(tab.id)?.values() || [])];
      if (filter) list = list.filter((e) => e.url.includes(filter));
      if (typeList) list = list.filter((e) => typeList.includes(e.type));
      if (onlyErrors) list = list.filter((e) => e.failed || e.status >= 400);
      total = list.length;
      list = list.slice(-limit);
      if (clear) netBuf.set(tab.id, new Map());
    }
    if (!list.length) return total ? "No requests match." : "No requests since recording began.";
    return (total > list.length ? `last ${list.length} of ${total}\n` : "") + list.map((e) =>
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
      if (pause.paused) throw pausedError("wait", true);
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
// ------------------------------------------------------------------ pause
// The popup's Pause hands the browser back to the person (a login, a captcha, a payment). Until they press Resume
// there, every call fails, and calls already running stop. Pausing also ends recordings, stops answering dialogs
// and releases the debugger, like Disconnect. After Resume, a tab's refs and x/y from before are refused, and so
// is typing or pressing keys, until that tab is read again (read_page, find or screenshot): the page, and which
// field has focus, may have changed. Only the popup can pause or resume, never a call. Kept in storage.session,
// so a restarted background still knows; a browser restart ends it.
const PAUSE_EXEMPT = new Set(["readiness", "__check_update", "__apply_update", "__reload"]); // setup/check.mjs & updater may still run
const PAUSE_READS = new Set(["readiness", "read_page", "find", "get_page_text", "console_messages", "network", "wait"]);
const isRead = (method, p) => PAUSE_READS.has(method) || (method === "screenshot" && !p.focus) || (method === "tabs" && (p.action ?? "list") === "list");
const FRESHENS = new Set(["read_page", "find", "screenshot"]); // reads that give the agent current refs or pixels
const POSITIONAL = new Set(["click", "hover", "type", "key", "form_input", "scroll", "drag", "upload"]);

function pausedError(method, wasRunning, p = {}) {
  const e = new Error(wasRunning && !isRead(method, p)
    ? `${method}: outcome unknown. Paused by the user while it was running, so it may or may not have happened. ` +
      "Nothing runs until they press Resume in Remora's popup; then read the page again before acting."
    : "Paused by the user: they're doing something in the browser themselves (signing in, a captcha or a payment, " +
      "for example). Nothing runs until they press Resume in Remora's popup. Wait for them, or ask them; don't try " +
      "to work around it.");
  e.unknown = wasRunning && !isRead(method, p);
  return e;
}

async function setPaused(on, reason = "") {
  await pauseLoaded;
  if (on === pause.paused) return pause;
  if (on) {
    if (share) await clearShare();
    pause = { paused: true, since: Date.now(), stale: true, fresh: [], reason };
    endAgentSession("Pause pressed");
    detachAll();
    for (const e of running) e.rej(pausedError(e.method, e.started, e.params));
    running.clear();
  } else {
    pause = { ...pause, paused: false, since: Date.now(), reason: "" };
  }
  await savePause();
  announce();
  return pause;
}
const shareInfo = () => share && { tabId: share.tabId, host: hostOf(share.origin), until: share.until };
const sendPauseState = () => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({
  type: "state", paused: pause.paused, share: shareInfo(), pendingUpdate, justUpdated,
}));
self.remoraSetUpdate = (v) => { pendingUpdate = v || null; sendPauseState(); pushPopupState(); return pendingUpdate; };

// ------------------------------------------------------------------ share just this tab
// The popup's "Share only this tab (read-only)": until it ends, the agent may only read that one tab (read_page,
// find, get_page_text, screenshot, wait, and its console and network if the user records it). Every other tab and
// every other tool is refused in handle(), so batch steps are too; tabs list shows only that tab, and reads leave out
// iframes from other sites. Calls without a tabId go to the shared tab, not whichever tab is in front. It ends when its
// time is up, the user stops it or presses Pause, the tab closes, or the tab goes to another site (origin). Ending
// never widens access: Remora pauses with the reason, and the person chooses (Resume for all tabs, or share again).
// Kept in storage.local, so a reconnect or a browser restart can't widen it either (the tab is gone after a restart).
const SHARE_READS = new Set(["read_page", "find", "get_page_text", "console_messages", "network", "wait", "screenshot"]);
const originOf = (url) => { try { return new URL(url).origin; } catch { return ""; } };
const hostOf = (origin) => origin.replace(/^[a-z]+:\/\//, "");
const saveShare = () => (share ? api.storage.local.set({ share }) : api.storage.local.remove("share")).catch(() => {});

async function startShare(tabId, minutes = 15) {
  await Promise.all([pauseLoaded, shareLoaded]);
  const tab = await api.tabs.get(tabId);
  assertScriptable(tab);
  if (!/^(https?|file):/.test(tab.url || "")) throw new Error("Only a normal web page can be shared.");
  const m = Math.min(Math.max(Number(minutes) || 15, 1), 120);
  share = { tabId, origin: originOf(tab.url), startedAt: Date.now(), until: Date.now() + m * 60_000 };
  await saveShare();
  api.alarms.create("remora-share-end", { when: share.until });
  // Nothing from before keeps running: calls stop, dialogs aren't answered, the debugger lets go of every tab.
  for (const e of running) e.rej(new Error("Stopped: the user now shares only one tab, read-only."));
  running.clear();
  disarmAllDialogs();
  detachAll();
  if (pause.paused) { pause = { ...pause, paused: false, since: Date.now(), reason: "" }; await savePause(); }
  announce();
  return share;
}
async function clearShare() {
  share = null;
  await saveShare();
  api.alarms.clear("remora-share-end").catch?.(() => {});
}
async function endShare(why) {
  if (!share) return;
  const was = share;
  await clearShare();
  await setPaused(true, `Sharing ${hostOf(was.origin)} ended: ${why}.`);
}
// Ends the share if its time is up, its tab is gone, or the tab is on another site now.
async function checkShare() {
  if (!share) return;
  if (Date.now() >= share.until) return endShare("its time was up");
  const tab = await api.tabs.get(share.tabId).catch(() => null);
  if (!tab) return endShare("the tab was closed");
  const now = originOf(tab.pendingUrl || tab.url || "");
  if (now && now !== share.origin) return endShare(`the tab went to ${hostOf(now)}`);
}
api.tabs.onUpdated.addListener((id, info) => { if (share && id === share.tabId && info.url) checkShare(); });
api.tabs.onRemoved.addListener((id) => { if (share && id === share.tabId) endShare("the tab was closed"); });
api.alarms.onAlarm.addListener((a) => { if (a.name === "remora-share-end") checkShare(); });

// What one call may do while a tab is shared: reads of that tab only. Returns the params to run with.
function shareGate(method, params) {
  const until = new Date(share.until).toTimeString().slice(0, 5);
  const what = `the user shares only tab ${share.tabId} (${hostOf(share.origin)}), read-only, until ${until}`;
  if (method === "tabs" && (params.action ?? "list") === "list") return params;
  if (!SHARE_READS.has(method)) {
    throw new Error(`${method} isn't allowed: ${what}. Reading it works (read_page, find, get_page_text, screenshot, wait); ` +
      "for anything else, ask the user.");
  }
  if (method === "screenshot" && params.focus) throw new Error(`screenshot focus isn't allowed: ${what}. Ask the user to show that tab.`);
  if (params.tabId != null && Number(params.tabId) !== share.tabId) throw new Error(`Tab ${params.tabId} isn't shared: ${what}.`);
  return { ...params, tabId: share.tabId };
}
function announce() {
  renderBadge();
  sendPauseState();
  api.runtime.sendMessage({ type: "state", state: { ...state, paused: pause.paused, pausedSince: pause.since, pausedReason: pause.reason, share: shareInfo() } }).catch(() => {});
}
self.remoraPause = setPaused; // debug hook for the e2e test (the popup is the only real caller)
self.remoraTriggerCommand = (cmd) => (cmd === "pause-remora" ? setPaused(true, "Paused via keyboard shortcut.") : Promise.resolve(null));
// Global panic-pause hotkey (Alt+Shift+P): strictly pauses, never accidentally resumes/widens access.
api.commands?.onCommand?.addListener((cmd) => {
  if (cmd === "pause-remora") setPaused(true, "Paused via keyboard shortcut.").catch(() => {});
});

// Mutating commands targeting a specific tab are serialized per tab so concurrent AI sessions never
// interleave input events, clobber dialogs or race change reports. Reads and different tabs run freely.
const TAB_MUTATIONS = new Set(["click", "hover", "type", "key", "scroll", "form_input", "drag", "upload", "navigate", "javascript"]);
function needsTabLock(method, params) {
  return TAB_MUTATIONS.has(method) || (method === "screenshot" && !!params.focus);
}

async function handle(method, params0) {
  let params = params0;
  const h = handlers[method];
  if (!h) throw new Error(`Unknown method ${method}`);
  await pauseLoaded;
  if (pause.paused && !PAUSE_EXEMPT.has(method)) throw pausedError(method, false, params);
  await shareLoaded;
  if (share && !PAUSE_EXEMPT.has(method)) {
    await checkShare(); // may end it: then Remora is paused
    if (!share) throw pausedError(method, false, params);
    if (params.tab) {
      const matched = await resolveTab(null, params.tab); // share-filtered inside resolveTab
      params = { ...params, tabId: matched.id };
    }
    params = shareGate(method, params);
  }
  if (params.tab && params.tabId == null && method !== "tabs") {
    const matched = await resolveTab(null, params.tab);
    params = { ...params, tabId: matched.id };
  }
  const staleCheck = pause.stale && (POSITIONAL.has(method) || FRESHENS.has(method) || params.ref != null || typeof params.to === "number" || typeof params.to === "string");
  const resolvedTab = (params.tabId != null || needsTabLock(method, params) || staleCheck)
    ? await resolveTab(params.tabId).catch(() => null)
    : null;
  const targetTabId = resolvedTab?.id ?? (params.tabId != null ? Number(params.tabId) : null);
  // After a pause: no acting on what the agent saw before it, in this tab, until it reads the tab again.
  let tabForFresh = null;
  if (staleCheck) {
    if (resolvedTab && FRESHENS.has(method) && params.ref == null && !params.target) tabForFresh = resolvedTab.id;
    else if (resolvedTab && !pause.fresh.includes(resolvedTab.id)) {
      throw new Error(`Remora was paused, and the page in tab ${resolvedTab.id} may have changed since (focus too). ` +
        `Read it again first (read_page, find or screenshot of tab ${resolvedTab.id}), then act on the new refs.`);
    }
  }
  let timer, entry;
  const stopped = new Promise((_, rej) => { entry = { rej, method, params, tabId: targetTabId, stage: "queued", started: false }; });
  stopped.catch(() => {});
  running.add(entry);
  const waitS = method === "wait" ? (params.change || params.text != null || params.selector != null || params.url != null ? params.timeout ?? 10 : params.seconds ?? 1)
    : method === "type" ? params.waitReply || 0 : 0;
  const limit = 45_000 + Math.min(Math.max(Number(waitS) || 0, 0), 600) * 1000;
  const deadline = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${method} took over ${limit / 1000}s; stuck at: ${entry.stage}`)), limit);
  });
  deadline.catch(() => {});
  const serialize = needsTabLock(method, params) && targetTabId != null;
  let releaseLock = null;
  let lockTail = null;
  try {
    if (serialize) {
      const prev = tabQueues.get(targetTabId) || Promise.resolve();
      const mine = new Promise((res) => { releaseLock = res; });
      lockTail = prev.then(() => mine);
      tabQueues.set(targetTabId, lockTail);
      await Promise.race([prev, stopped, deadline]);
    }
    // Re-check Pause/Share after waiting in queue so nothing runs if state changed while queued.
    if (pause.paused && !PAUSE_EXEMPT.has(method)) throw pausedError(method, false, params);
    if (share && !PAUSE_EXEMPT.has(method)) {
      await checkShare();
      if (!share) throw pausedError(method, false, params);
      params = shareGate(method, params);
    }
    entry.stage = "start";
    entry.started = true;
    const result = await Promise.race([h(params), stopped, deadline]);
    if (tabForFresh != null && !pause.paused && !pause.fresh.includes(tabForFresh)) { pause.fresh.push(tabForFresh); savePause(); }
    return result;
  } finally {
    clearTimeout(timer);
    running.delete(entry);
    if (releaseLock) {
      releaseLock();
      if (tabQueues.get(targetTabId) === lockTail) tabQueues.delete(targetTabId);
    }
  }
}
