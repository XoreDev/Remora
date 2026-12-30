// Remora Side Panel controller (v3.0) — Local Agent CLI Chat, Target Lens, Zero-Token Watchers & Playbooks.
const api = typeof browser !== "undefined" ? browser : chrome;
const $ = (id) => document.getElementById(id);

let pickedElement = null;
let activeRunId = null;
let activeAiBubble = null;
let currentDomain = "";

function sendBg(msg) {
  return new Promise((resolve) => {
    try {
      api.runtime.sendMessage(msg, (res) => resolve(res || { ok: false, error: api.runtime.lastError?.message || "no response" }));
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

// Tab switching
for (const btn of document.querySelectorAll("nav.tabs button")) {
  btn.addEventListener("click", () => {
    for (const b of document.querySelectorAll("nav.tabs button")) b.classList.remove("active");
    for (const p of document.querySelectorAll(".pane")) p.classList.remove("active");
    btn.classList.add("active");
    $(`pane-${btn.dataset.tab}`)?.classList.add("active");
    if (btn.dataset.tab === "watchers") refreshWatchers();
    if (btn.dataset.tab === "playbook") refreshPlaybook();
  });
}

function appendMsg(kind, meta, text) {
  const feed = $("feed");
  const empty = feed.querySelector(".empty");
  if (empty) empty.remove();
  const div = document.createElement("div");
  div.className = `msg ${kind}`;
  if (meta) {
    const m = document.createElement("div");
    m.className = "msg-meta";
    m.textContent = meta;
    div.appendChild(m);
  }
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text || "";
  div.appendChild(body);
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
  return body;
}

function setRunning(runId) {
  activeRunId = runId;
  $("sendBtn").hidden = !!runId;
  $("stopBtn").hidden = !runId;
  $("prompt").disabled = !!runId;
}

function setPicked(el) {
  pickedElement = el || null;
  if (!pickedElement) {
    $("pickedChip").hidden = true;
    $("pickedLabel").textContent = "";
    return;
  }
  $("pickedChip").hidden = false;
  const label = pickedElement.name ? `${pickedElement.role} "${pickedElement.name}"` : `${pickedElement.tag} ${pickedElement.selector}`;
  $("pickedLabel").textContent = `Picked [${pickedElement.ref}]: ${label.slice(0, 64)}`;
}

async function refreshState() {
  const st = await sendBg({ type: "get_state" });
  const dot = $("dot");
  dot.className = "dot" + (st?.paused ? " paused" : st?.status === "connected" ? " on" : "");
  $("brandStatus").textContent = st?.paused ? "Remora (Paused)" : st?.status === "connected" ? `Remora v${st.version || "3.0"}` : "Remora (Offline)";
  $("pauseBtn").textContent = st?.paused ? "Resume" : "Pause";

  const ag = await sendBg({ type: "sp_rpc", method: "__sp_agents", params: {} });
  const sel = $("agentSelect");
  if (ag?.ok && Array.isArray(ag.result)) {
    const prev = sel.value;
    sel.innerHTML = "";
    const autoOpt = document.createElement("option");
    autoOpt.value = "auto";
    const firstAvail = ag.result.find((a) => a.available);
    autoOpt.textContent = firstAvail ? `Auto (${firstAvail.label})` : "Auto (no CLI found)";
    sel.appendChild(autoOpt);
    for (const a of ag.result) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.available ? a.label : `${a.label} (not installed)`;
      opt.disabled = !a.available;
      sel.appendChild(opt);
    }
    if (prev) sel.value = prev;
  }
}

$("pauseBtn").addEventListener("click", async () => {
  const st = await sendBg({ type: "get_state" });
  await sendBg({ type: "set_pause", paused: !st?.paused });
  if (!st?.paused && activeRunId) {
    await sendBg({ type: "sp_rpc", method: "__sp_stop", params: { runId: activeRunId } });
    setRunning(null);
  }
  refreshState();
});

$("pickedClear").addEventListener("click", () => setPicked(null));

$("lensBtn").addEventListener("click", async () => {
  $("lensBtn").disabled = true;
  $("lensBtn").textContent = "Click page...";
  const res = await sendBg({ type: "start_lens" });
  $("lensBtn").disabled = false;
  $("lensBtn").textContent = "Target Lens";
  if (res?.ok && res.picked) setPicked(res.picked);
});

async function sendPrompt() {
  const text = $("prompt").value.trim();
  if (!text || activeRunId) return;
  $("prompt").value = "";
  const picked = pickedElement;
  setPicked(null);
  appendMsg("user", picked ? `You (on [${picked.ref}] ${picked.role})` : "You", text);
  const agent = $("agentSelect").value || "auto";
  const runId = `sp-${Date.now().toString(36)}`;
  activeAiBubble = appendMsg("ai", `Remora · ${agent}`, "Thinking...");
  setRunning(runId);

  const res = await sendBg({
    type: "sp_run",
    runId,
    agent,
    prompt: text,
    pickedElement: picked,
  });
  if (!res?.ok) {
    if (activeAiBubble) activeAiBubble.textContent = res?.error || "Failed to start local agent.";
    activeAiBubble?.parentElement?.classList.add("err");
    setRunning(null);
  }
}

$("sendBtn").addEventListener("click", sendPrompt);
$("prompt").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    sendPrompt();
  }
});

$("stopBtn").addEventListener("click", async () => {
  if (!activeRunId) return;
  await sendBg({ type: "sp_rpc", method: "__sp_stop", params: { runId: activeRunId } });
  setRunning(null);
});

// Watchers tab
async function refreshWatchers() {
  const tab = await sendBg({ type: "active_tab" });
  if (tab?.url && /^https?:\/\//i.test(tab.url) && !$("wUrl").value) {
    $("wUrl").value = tab.url;
  }
  const res = await sendBg({ type: "sp_rpc", method: "__sp_watchers", params: { action: "list" } });
  const box = $("wList");
  for (const old of box.querySelectorAll(".w-item")) old.remove();
  const list = res?.ok && Array.isArray(res.result) ? res.result : [];
  $("wEmpty").hidden = list.length > 0;
  for (const w of list) {
    const item = document.createElement("div");
    item.className = "w-item";
    const title = document.createElement("div");
    title.className = "w-title";
    title.innerHTML = `<span>${w.name}</span><span class="pill">${w.mode} · ${w.intervalSec}s</span>`;
    const meta = document.createElement("p");
    meta.className = "muted";
    meta.textContent = `${w.url.slice(0, 56)} | checks: ${w.checks || 0}, changes: ${w.changes || 0}, saved ~${w.tokensSaved || 0} tok`;
    const row = document.createElement("div");
    row.className = "row";
    const chk = document.createElement("button");
    chk.className = "btn-ghost";
    chk.textContent = "Check now";
    chk.addEventListener("click", async () => {
      chk.disabled = true;
      await sendBg({ type: "sp_rpc", method: "__sp_watchers", params: { action: "check", id: w.id } });
      refreshWatchers();
    });
    const del = document.createElement("button");
    del.className = "btn-ghost";
    del.textContent = "Remove";
    del.addEventListener("click", async () => {
      await sendBg({ type: "sp_rpc", method: "__sp_watchers", params: { action: "remove", id: w.id } });
      refreshWatchers();
    });
    row.append(chk, del);
    item.append(title, meta, row);
    box.appendChild(item);
  }
}

$("wAddBtn").addEventListener("click", async () => {
  const url = $("wUrl").value.trim();
  const name = $("wName").value.trim() || "watcher";
  const intervalSec = Number($("wInterval").value) || 300;
  const mode = $("wMode").value || "text";
  if (!url) return;
  await sendBg({ type: "sp_rpc", method: "__sp_watchers", params: { action: "add", name, url, intervalSec, mode } });
  $("wName").value = "";
  refreshWatchers();
});

// Playbooks tab
async function refreshPlaybook() {
  const tab = await sendBg({ type: "active_tab" });
  try {
    currentDomain = new URL(tab?.url || "").hostname.replace(/^www\./, "");
  } catch {
    currentDomain = "";
  }
  $("pbDomain").textContent = currentDomain ? `Playbook: ${currentDomain}` : "Domain Playbook (open an http/https tab)";
  $("pbSave").disabled = !currentDomain;
  if (!currentDomain) {
    $("pbEditor").value = "";
    return;
  }
  const res = await sendBg({ type: "sp_rpc", method: "__sp_playbook", params: { action: "get", domain: currentDomain } });
  $("pbEditor").value = res?.ok && res.result?.content ? res.result.content : `# Playbook: ${currentDomain}\n\n## Notes\n- `;
  $("pbStatus").textContent = res?.result?.exists ? `Loaded ~/.remora/playbooks/${currentDomain}.md` : "Not saved yet.";
}

$("pbReload").addEventListener("click", refreshPlaybook);
$("pbSave").addEventListener("click", async () => {
  if (!currentDomain) return;
  const res = await sendBg({ type: "sp_rpc", method: "__sp_playbook", params: { action: "save", domain: currentDomain, raw: $("pbEditor").value } });
  $("pbStatus").textContent = res?.ok ? `Saved (${res.result?.bytes || 0} bytes)` : (res?.error || "Save failed");
});

// Live streaming events from background -> side panel
api.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "state") refreshState();
  if (msg.type === "lens_picked" && msg.picked) setPicked(msg.picked);
  if (msg.type === "sp_event" && msg.event) {
    const ev = msg.event;
    if (activeRunId && ev.runId && ev.runId !== activeRunId) return;
    if (ev.type === "start" && activeAiBubble) {
      activeAiBubble.textContent = "";
      const meta = activeAiBubble.parentElement?.querySelector(".msg-meta");
      if (meta && ev.label) meta.textContent = `Remora · ${ev.label}`;
    } else if (ev.type === "delta" && activeAiBubble) {
      if (activeAiBubble.textContent === "Thinking...") activeAiBubble.textContent = "";
      activeAiBubble.textContent += ev.text || "";
      $("feed").scrollTop = $("feed").scrollHeight;
    } else if (ev.type === "done") {
      if (activeAiBubble && (!activeAiBubble.textContent || activeAiBubble.textContent === "Thinking...")) {
        activeAiBubble.textContent = ev.text || "(done)";
      }
      setRunning(null);
      activeAiBubble = null;
    } else if (ev.type === "error") {
      if (activeAiBubble) {
        activeAiBubble.textContent = ev.error || "Agent error";
        activeAiBubble.parentElement?.classList.add("err");
      }
      setRunning(null);
      activeAiBubble = null;
    }
  }
});

refreshState();
