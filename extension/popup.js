const $ = (id) => document.getElementById(id);
const LABELS = {
  connected: "Connected", connecting: "Connecting…", waiting: "Waiting for bridge",
  disconnected: "Not connected", off: "Disconnected", "bad-token": "Wrong token",
  "no-token": "Token needed", replaced: "Taken over elsewhere",
};
let enabled = true;

function render(s) {
  if (!s) return;
  $("dot").className = "dot " + s.status;
  $("status").textContent = LABELS[s.status] || s.status;
  $("detail").textContent = s.detail || "";
  if (s.status === "no-token" || s.status === "bad-token") $("settingsBox").open = true;
}

function renderToggle() {
  $("toggle").textContent = enabled ? "Disconnect" : "Connect";
  $("toggle").className = enabled ? "disconnect" : "connect";
}

(async () => {
  const c = await chrome.storage.local.get(["token", "port", "enabled"]);
  $("token").value = c.token || "";
  $("port").value = c.port || 17345;
  enabled = c.enabled !== false;
  renderToggle();
  render(await chrome.runtime.sendMessage({ type: "getState" }));
})();

chrome.runtime.onMessage.addListener((m) => m?.type === "state" && render(m.state));

$("toggle").onclick = async () => {
  enabled = !enabled;
  renderToggle();
  await chrome.runtime.sendMessage({ type: "setEnabled", enabled });
};

$("save").onclick = async () => {
  await chrome.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value) || 17345,
  });
  $("save").textContent = "Saved";
  setTimeout(() => ($("save").textContent = "Save settings"), 1200);
};
