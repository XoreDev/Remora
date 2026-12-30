const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const LABELS = {
  connected: "Connected", connecting: "Connecting…", waiting: "Waiting for bridge",
  disconnected: "Not connected", off: "Disconnected", "bad-token": "Wrong token",
  "no-token": "Token needed", replaced: "Taken over elsewhere", approval: "Waiting for approval",
};
const ALL_SITES = { origins: ["<all_urls>"] };
let enabled = true;
let status = "";

function render(s) {
  if (!s) return;
  status = s.status;
  renderToggle();
  $("dot").className = "dot " + s.status;
  $("status").textContent = LABELS[s.status] || s.status;
  $("detail").textContent = s.detail || "";
  $("pair").hidden = !(s.status === "no-token" || s.status === "bad-token" || s.status === "approval");
  $("pair").disabled = s.status === "approval";
  $("pair").textContent = s.status === "approval" ? "Waiting for approval…" : "Get token";
  renderPause(s);
  renderShare(s);
  renderUpdate(s);
  renderAutopilot(s);
  if ($("nativeFallback") && "nativeFallback" in s) $("nativeFallback").checked = !!s.nativeFallback;
  // The header says what the agent can do right now: nothing while paused, one tab's reads while sharing.
  if (paused && s.status === "connected") { $("dot").className = "dot approval"; $("status").textContent = "Paused"; }
  else if (sharing && s.status === "connected") $("status").textContent = "Connected: one tab, read-only";
  if (s.hasDebugger === false) {
    // No debugger in this browser (Firefox, Safari): only page events are available.
    for (const o of $("driver").options) o.disabled = o.value === "cdp";
  }
}

// Pause hands the browser to the person; only this popup can Resume. Shown while connected or paused.
let paused = false;
function renderPause(s) {
  if ("paused" in s) paused = !!s.paused;
  $("pauseBox").hidden = !paused && s.status !== "connected";
  $("pauseBox").className = paused ? "paused" : "";
  $("pause").textContent = paused ? "Resume" : "Pause: I'll do this part";
  $("pauseNote").textContent = paused
    ? `${s.pausedReason ? s.pausedReason + " " : ""}Paused${s.pausedSince ? " since " + new Date(s.pausedSince).toTimeString().slice(0, 5) : ""}. Your AI agent can't do anything in this browser until you press Resume (all tabs again).`
    : "For a login, captcha or payment: your AI agent stops until you press Resume.";
}
$("pause").onclick = async () => {
  $("pause").disabled = true;
  const r = await api.runtime.sendMessage({ type: "setPaused", paused: !paused }).catch((e) => ({ error: e.message }));
  $("pause").disabled = false;
  if (r?.error) $("pauseNote").textContent = r.error;
  render(await api.runtime.sendMessage({ type: "getState" }));
};

// Share only this tab, read-only, for a while. Ending it (time, Stop, another site) pauses Remora: never wider.
let sharing = null;
async function renderShare(s) {
  if ("share" in s) sharing = s.share || null;
  const tab = diagTab || (await loadDiagTab());
  const usable = tab && /^(https?|file):/.test(tab.url || "");
  $("shareBox").hidden = !sharing && !(usable && (s.status === "connected" || paused));
  $("shareBox").className = sharing ? "on" : "";
  $("shareStart").hidden = !!sharing;
  $("shareOff").hidden = !sharing;
  $("shareNote").textContent = sharing
    ? `Sharing only ${sharing.tabId === tab?.id ? "this tab" : "tab " + sharing.tabId} (${sharing.host}), read-only, until ${new Date(sharing.until).toTimeString().slice(0, 5)}. Every other tab and every click or keystroke is refused.`
    : "Read-only: your AI agent can read this tab and nothing else (no clicks, typing or other tabs).";
}
async function shareMessage(m) {
  const r = await api.runtime.sendMessage({ type: "share", ...m }).catch((e) => ({ error: e.message }));
  render(await api.runtime.sendMessage({ type: "getState" }));
  if (r?.error) $("shareNote").textContent = r.error;
}
$("shareOn").onclick = async () => {
  const tab = diagTab || (await loadDiagTab());
  if (tab) shareMessage({ action: "start", tabId: tab.id, minutes: Number($("shareMinutes").value) });
};
$("shareOff").onclick = () => shareMessage({ action: "stop" });

// Update notice: shown only when Chrome Web Store has a staged update or extension/connector versions differ.
const cmpVer = (a, b) => {
  const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
};
function renderUpdate(s) {
  const box = $("updateBox"), note = $("updateNote"), btn = $("updateApply");
  if (!box) return;
  const extV = s.version || "";
  const bridgeV = s.bridgeVersion || "";
  const pending = s.pendingUpdate || "";
  const isStore = s.storeInstall !== false;
  if (pending && cmpVer(pending, extV) > 0) {
    box.hidden = false;
    btn.hidden = false;
    btn.textContent = "Apply update & reload";
    note.textContent = `Remora v${pending} is ready to install (currently v${extV}). Reload to apply, then ask your AI to update the local connector if needed.`;
  } else if (extV && bridgeV && cmpVer(extV, bridgeV) > 0) {
    box.hidden = false;
    btn.hidden = true;
    note.textContent = `Extension updated to v${extV}, while your local connector is still v${bridgeV}. Ask your AI to update Remora.`;
  } else if (extV && bridgeV && cmpVer(bridgeV, extV) > 0) {
    box.hidden = false;
    btn.hidden = false;
    if (isStore) {
      btn.textContent = "Check for extension update";
      note.textContent = `Local connector is v${bridgeV}, while this extension is v${extV}.`;
    } else {
      btn.textContent = "Reload extension";
      note.textContent = `Local connector is v${bridgeV}, while this manual extension is v${extV}. Update your Remora folder (or ask your AI), then click Reload.`;
    }
  } else {
    box.hidden = true;
  }
}
$("updateApply")?.addEventListener("click", async () => {
  const btn = $("updateApply");
  btn.disabled = true;
  const r = await api.runtime.sendMessage({ type: "applyUpdate" }).catch((e) => ({ error: e.message }));
  if (r?.reloading) {
    $("updateNote").textContent = r.manual ? "Reloading Remora..." : "Applying update and reloading Remora...";
    return;
  }
  btn.disabled = false;
  if (r?.error) $("updateNote").textContent = r.error;
  else if (r?.status === "manual_install") $("updateNote").textContent = "Manual/unpacked install detected. Update your Remora folder (or ask your AI), then click Reload.";
  else if (r?.status === "no_update") $("updateNote").textContent = "No newer store build found yet. Your browser checks automatically in the background.";
  else if (r?.status === "throttled") $("updateNote").textContent = "Your browser rate-limited manual update checks; it will apply automatically soon.";
});

function renderAutopilot(s) {
  const box = $("autopilotBox");
  if (!box) return;
  const ap = s.autopilot;
  if (!ap || !ap.active) { box.hidden = true; return; }
  box.hidden = false;
  $("autopilotNote").textContent = `Autopilot live on tab ${ap.tabId} · ${ap.turns} turn${ap.turns === 1 ? "" : "s"}${ap.avgReplyMs ? ` · avg ${ap.avgReplyMs} ms` : ""} (${ap.model || ap.provider})`;
  $("autopilotStop").dataset.tabId = String(ap.tabId);
}
$("autopilotStop")?.addEventListener("click", async () => {
  const tabId = Number($("autopilotStop").dataset.tabId) || null;
  await api.runtime.sendMessage({ type: "stopAutopilot", tabId }).catch(() => {});
  $("autopilotBox").hidden = true;
});

// Taken over by another browser: Connect takes it back (the setting is still "enabled").
const offNow = () => !enabled || status === "replaced";
function renderToggle() {
  $("toggle").textContent = offNow() ? "Connect" : "Disconnect";
  $("toggle").className = offNow() ? "connect" : "disconnect";
}

// The command that copies the token depends on the OS, not the browser.
const TOKEN_HELP = {
  win: ["Or copy it by hand in PowerShell:", "Get-Content ~/.remora/token | Set-Clipboard"],
  mac: ["Or copy it by hand in Terminal:", "pbcopy < ~/.remora/token"],
  linux: ["Or copy it by hand in a terminal (Wayland: wl-copy instead of xclip):", "xclip -selection clipboard < ~/.remora/token"],
};
async function renderTokenHelp() {
  let os = "";
  try { os = (await api.runtime.getPlatformInfo()).os; } catch {}
  if (!TOKEN_HELP[os]) os = /Mac/.test(navigator.platform) ? "mac" : /Win/.test(navigator.platform) ? "win" : "linux";
  const [label, cmd] = TOKEN_HELP[os];
  $("tokenHelpLabel").textContent = label;
  $("tokenHelpCmd").textContent = cmd;
}
renderTokenHelp();

// Firefox (and Safari) treat host permissions as opt-in, so ask for them once.
async function renderGrant() {
  const has = await api.permissions.contains(ALL_SITES).catch(() => true);
  $("grant").hidden = has;
}

(async () => {
  const c = await api.storage.local.get(["token", "port", "enabled", "driver", "autoConnect", "ghostHalo", "actionShield", "nativeFallback", "blockedDomains"]);
  $("autoConnect").checked = c.autoConnect !== false;
  $("ghostHalo").checked = c.ghostHalo !== false;
  $("actionShield").checked = !!c.actionShield;
  if ($("nativeFallback")) $("nativeFallback").checked = !!c.nativeFallback;
  if ($("blockedDomains")) $("blockedDomains").value = Array.isArray(c.blockedDomains) ? c.blockedDomains.join(", ") : "";
  $("token").value = c.token || "";
  $("port").value = c.port || 17345;
  $("driver").value = c.driver || "auto";
  enabled = c.enabled !== false;
  renderToggle();
  renderGrant();
  render(await api.runtime.sendMessage({ type: "getState" }));
})();

api.runtime.onMessage.addListener((m) => m?.type === "state" && render(m.state));

// Asks the bridge on this computer for the extension key over localhost and saves it.
$("pair").onclick = async () => {
  $("pair").disabled = true;
  $("pair").textContent = "Getting token…";
  const r = await api.runtime.sendMessage({ type: "pair" }).catch((e) => ({ ok: false, error: e.message }));
  $("pair").disabled = false;
  $("pair").textContent = "Get token";
  if (!r?.ok) render(await api.runtime.sendMessage({ type: "getState" }));
  if (r?.ok) {
    $("token").value = r.token;
    $("detail").textContent = enabled ? "Token saved. Connecting…" : "Token saved. Press Connect.";
  } else {
    $("detail").textContent = r?.error || "Couldn't get the token.";
  }
};

$("grant").onclick = async () => {
  await api.permissions.request(ALL_SITES).catch(() => false);
  renderGrant();
};

if ($("openSidePanel") && api.sidePanel?.open) {
  $("openSidePanel").hidden = false;
  $("openSidePanel").onclick = async () => {
    const [t] = await api.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (t?.windowId) {
      await api.sidePanel.open({ windowId: t.windowId }).catch(() => {});
      window.close();
    }
  };
}

// Theme picker (THEMES, applyTheme and detectBrowserTheme come from theme.js). Applies and saves right away.
{
  const sel = $("theme");
  sel.append(new Option(`Match browser (${THEMES[detectBrowserTheme()]})`, "auto"));
  for (const [id, name] of Object.entries(THEMES)) sel.append(new Option(name, id));
  api.storage.local.get("theme").then((c) => (sel.value = THEMES[c.theme] ? c.theme : "auto"));
  sel.onchange = () => {
    applyTheme(sel.value === "auto" ? null : sel.value);
    api.storage.local.set({ theme: sel.value });
  };
}

// Takes effect the next time the browser opens; saved right away.
$("autoConnect").onchange = () => api.storage.local.set({ autoConnect: $("autoConnect").checked });
$("ghostHalo").onchange = () => api.storage.local.set({ ghostHalo: $("ghostHalo").checked });
$("actionShield").onchange = () => api.storage.local.set({ actionShield: $("actionShield").checked });
if ($("nativeFallback")) $("nativeFallback").onchange = () => api.storage.local.set({ nativeFallback: $("nativeFallback").checked });
$("groupTabs").onchange = () => api.storage.local.set({ groupTabs: $("groupTabs").checked });
api.storage.local.get("groupTabs").then((c) => ($("groupTabs").checked = c.groupTabs !== false));
// Browsers without tab groups (Safari, Firefox before 138): nothing to switch.
if (!api.tabs.group) $("groupTabs").closest("label").hidden = true;

$("toggle").onclick = async () => {
  if (enabled && status === "replaced") return api.runtime.sendMessage({ type: "reconnect" });
  enabled = !enabled;
  renderToggle();
  await api.runtime.sendMessage({ type: "setEnabled", enabled });
};

// Console and network recording: only for the tab the user picks here, only for the time they pick.
// (?tab=<id> picks the tab when this page is opened as a tab, e.g. by tests.)
let diagTab = null;
async function loadDiagTab() {
  const want = Number(new URLSearchParams(location.search).get("tab"));
  if (want) return api.tabs.get(want).catch(() => null);
  const [t] = await api.tabs.query({ active: true, currentWindow: true });
  return t || null;
}
const minutesLeft = (until) => Math.max(1, Math.ceil((until - Date.now()) / 60_000));
async function renderDiag() {
  diagTab = diagTab || (await loadDiagTab());
  const usable = diagTab && /^(https?|file):/.test(diagTab.url || "");
  const st = usable ? await api.runtime.sendMessage({ type: "diag", action: "get", tabId: diagTab.id }).catch(() => null) : null;
  const on = !!st?.on;
  $("diagStart").hidden = $("diagBodiesRow").hidden = !usable || on;
  $("diagOff").hidden = !on;
  $("diagState").className = on ? "on" : "";
  $("diagState").textContent = !usable ? "Open this popup from the web page you want to record."
    : on ? `Recording this tab: ${minutesLeft(st.until)} min left${st.bodies ? ", with response bodies" : ""}.`
    : "Off for this tab.";
}
$("diagOn").onclick = async () => {
  if (!diagTab) return;
  const r = await api.runtime.sendMessage({
    type: "diag", action: "start", tabId: diagTab.id,
    minutes: Number($("diagMinutes").value) || 15, bodies: $("diagBodies").checked,
  }).catch((e) => ({ error: e.message }));
  if (r?.error) $("diagState").textContent = r.error;
  else renderDiag();
};
$("diagOff").onclick = async () => {
  if (!diagTab) return;
  await api.runtime.sendMessage({ type: "diag", action: "stop", tabId: diagTab.id }).catch(() => {});
  renderDiag();
};
renderDiag();
setInterval(renderDiag, 5000);

// Live tab audio listening: explicit timed grant using synchronous MV3 tabCapture user gesture.
async function renderListen() {
  diagTab = diagTab || (await loadDiagTab());
  const supported = !!api.tabCapture?.getMediaStreamId;
  $("listenBox").hidden = !supported;
  if (!supported) return;
  const usable = diagTab && /^(https?|file):/.test(diagTab.url || "");
  const st = usable ? await api.runtime.sendMessage({ type: "listen", action: "get", tabId: diagTab.id }).catch(() => null) : null;
  const on = !!st?.on;
  $("listenStart").hidden = !usable || on;
  $("listenOff").hidden = !on;
  $("listenState").className = on ? "on" : "";
  $("listenState").textContent = !usable ? "Open this popup from the web page you want Remora to listen to."
    : on ? `Listening to this tab: ${minutesLeft(st.until)} min left.`
    : "Off for this tab.";
}
$("listenOn").onclick = () => {
  if (!diagTab || !api.tabCapture?.getMediaStreamId) return;
  const tabId = diagTab.id;
  const minutes = Number($("listenMinutes").value) || 15;
  api.tabCapture.getMediaStreamId({ targetTabId: tabId }, async (streamId) => {
    if (api.runtime.lastError || !streamId) {
      $("listenState").textContent = api.runtime.lastError?.message || "Could not capture tab audio.";
      return;
    }
    const r = await api.runtime.sendMessage({ type: "listen", action: "start", tabId, streamId, minutes })
      .catch((e) => ({ error: e.message }));
    if (r?.error) $("listenState").textContent = r.error;
    else renderListen();
  });
};
$("listenOff").onclick = async () => {
  if (!diagTab) return;
  await api.runtime.sendMessage({ type: "listen", action: "stop", tabId: diagTab.id }).catch(() => {});
  renderListen();
};
renderListen();
setInterval(renderListen, 5000);

$("save").onclick = async () => {
  await api.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value) || 17345,
    driver: $("driver").value,
  });
  if ($("blockedDomains")) {
    await api.runtime.sendMessage({ type: "blocklist", action: "set", domains: $("blockedDomains").value }).catch(() => {});
    renderBlockSite();
  }
  $("save").textContent = "Saved";
  setTimeout(() => ($("save").textContent = "Save settings"), 1200);
};

async function renderBlockSite() {
  const btn = $("blockSiteBtn");
  if (!btn) return;
  const tab = diagTab || (await loadDiagTab());
  let host = "";
  try { host = tab?.url && /^https?:/.test(tab.url) ? new URL(tab.url).hostname.toLowerCase() : ""; } catch {}
  if (!host) { btn.hidden = true; return; }
  const r = await api.runtime.sendMessage({ type: "blocklist", action: "get" }).catch(() => null);
  const domains = r?.domains || [];
  if ($("blockedDomains") && document.activeElement !== $("blockedDomains")) {
    $("blockedDomains").value = domains.join(", ");
  }
  const blocked = domains.includes(host);
  btn.hidden = false;
  btn.textContent = blocked ? `Unblock ${host}` : `Block ${host}`;
  btn.onclick = async () => {
    await api.runtime.sendMessage({ type: "blocklist", action: "toggle", host }).catch(() => {});
    renderBlockSite();
  };
}
renderBlockSite();

async function renderSiteMem() {
  const st = await api.runtime.sendMessage({ type: "siteMemory", action: "stats" }).catch(() => null);
  if (!st || st.error) return;
  $("siteMemState").textContent = st.sites
    ? `Site memory: ${st.sites} site${st.sites === 1 ? "" : "s"}, ${st.controls} cached control${st.controls === 1 ? "" : "s"} (${st.hits} fast hit${st.hits === 1 ? "" : "s"}).`
    : "Site memory: 0 sites learned (UI selectors only, never text or passwords).";
  $("clearSites").disabled = !st.sites;
}
$("clearSites").onclick = async () => {
  await api.runtime.sendMessage({ type: "siteMemory", action: "clear" }).catch(() => {});
  renderSiteMem();
};
renderSiteMem();

async function renderActivity() {
  const list = $("activityList");
  if (!list) return;
  const rows = await api.runtime.sendMessage({ type: "activity", action: "list", limit: 30 }).catch(() => []);
  list.textContent = "";
  if (!Array.isArray(rows) || !rows.length) {
    const li = document.createElement("li");
    li.textContent = "No actions recorded this session.";
    list.appendChild(li);
    return;
  }
  for (const r of rows) {
    const li = document.createElement("li");
    if (!r.ok) li.className = "fail";
    const t = new Date(r.ts).toTimeString().slice(0, 8);
    const left = document.createElement("span");
    left.textContent = `${t} ${r.tool}${r.host ? " · " + r.host : ""}`;
    const right = document.createElement("span");
    right.textContent = `${r.ok ? "" : "ERR "}${r.ms}ms`;
    li.append(left, right);
    list.appendChild(li);
  }
}
$("activityBox")?.addEventListener("toggle", () => { if ($("activityBox").open) renderActivity(); });
$("activityClear")?.addEventListener("click", async () => {
  await api.runtime.sendMessage({ type: "activity", action: "clear" }).catch(() => {});
  renderActivity();
});

async function renderWfRecord() {
  if (!$("wfStart")) return;
  const st = await api.runtime.sendMessage({ type: "wfRecord", action: "status" }).catch(() => ({ active: false }));
  const on = !!st?.active;
  $("wfStart").hidden = on;
  $("wfStop").hidden = !on;
  if (on) {
    $("wfState").textContent = `Recording on tab ${st.tabId}: ${st.count} step${st.count === 1 ? "" : "s"} captured (passwords never recorded).`;
  }
}
$("wfStart")?.addEventListener("click", async () => {
  const tab = diagTab || (await loadDiagTab());
  if (!tab) return;
  const r = await api.runtime.sendMessage({ type: "wfRecord", action: "start", tabId: tab.id }).catch((e) => ({ error: e.message }));
  if (r?.error) $("wfState").textContent = r.error;
  else renderWfRecord();
});
$("wfStop")?.addEventListener("click", async () => {
  const name = ($("wfName")?.value || "").trim();
  const r = await api.runtime.sendMessage({ type: "wfRecord", action: "stop", name }).catch((e) => ({ error: e.message }));
  if (r?.error) $("wfState").textContent = r.error;
  else $("wfState").textContent = `Saved "${r.name}" (${r.count} steps${r.vars?.length ? `, vars: ${r.vars.join(", ")}` : ""}).`;
  renderWfRecord();
});
renderWfRecord();
