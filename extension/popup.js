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
  if (s.hasDebugger === false) {
    // No debugger in this browser (Firefox, Safari): only page events are available.
    for (const o of $("driver").options) o.disabled = o.value === "cdp";
  }
}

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
  const c = await api.storage.local.get(["token", "port", "enabled", "driver", "autoConnect"]);
  $("autoConnect").checked = c.autoConnect !== false;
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

$("save").onclick = async () => {
  await api.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value) || 17345,
    driver: $("driver").value,
  });
  $("save").textContent = "Saved";
  setTimeout(() => ($("save").textContent = "Save settings"), 1200);
};
