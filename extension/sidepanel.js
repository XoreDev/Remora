// Remora Side Panel v2 controller (v3.1) — Local Agent CLI Chat, Voice Mic,
// Target Lens Thumbnail Chip, Live Action Step Timeline, Inline Shield Approvals, Watchers & Playbooks.
const api = typeof browser !== "undefined" ? browser : chrome;
const $ = (id) => document.getElementById(id);

let pickedElement = null;
let activeRunId = null;
let activeAiBubble = null;
let activeAiTimer = null;
let activeRunStart = 0;
let currentDomain = "";
let activeShieldToken = null;
let speechRec = null;
let lensActive = false;
let selectedSpeed = "fast";
let selectedAgentPref = "";
const SPEED_STORAGE_KEY = "remora_speed_mode";
const AGENT_STORAGE_KEY = "remora_agent_pref";

const SVG_MIC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 10.5a6.5 6.5 0 0 0 13 0"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="8.5" y1="21" x2="15.5" y2="21"/></svg>`;
const SVG_MIC_STOP = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.5"/></svg>`;
const SVG_LENS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg>`;
const SVG_CLOSE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>`;

function setLensUi(active) {
  lensActive = !!active;
  const btn = $("lensBtn");
  btn.classList.toggle("active", lensActive);
  btn.title = lensActive ? "Cancel Target Lens (Esc)" : "Point at an element on this page (Alt+Shift+E)";
  btn.innerHTML = `${lensActive ? SVG_CLOSE : SVG_LENS}<span>${lensActive ? "Cancel Pick" : "Target Lens"}</span>`;
}

async function cancelLens() {
  if (!lensActive) return;
  setLensUi(false);
  await sendBg({ type: "stop_lens" });
}

function sendBg(msg) {
  return new Promise((resolve) => {
    try {
      api.runtime.sendMessage(msg, (res) => resolve(res || { ok: false, error: api.runtime.lastError?.message || "no response" }));
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

// Live browser theme sync
api.storage?.onChanged?.addListener((ch, area) => {
  if (area === "local" && ch.theme && typeof applyTheme === "function") {
    applyTheme(ch.theme.newValue === "auto" ? null : ch.theme.newValue);
  }
});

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

// 1-click starter prompt chips
for (const chip of document.querySelectorAll(".quick-chip")) {
  chip.addEventListener("click", () => {
    $("prompt").value = chip.dataset.prompt || "";
    sendPrompt();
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
    const lbl = document.createElement("span");
    lbl.className = "msg-meta-label";
    lbl.textContent = meta;
    const timer = document.createElement("span");
    timer.className = "msg-timer";
    m.append(lbl, timer);
    div.appendChild(m);
  }
  if (kind === "ai") {
    const steps = document.createElement("div");
    steps.className = "msg-steps";
    div.appendChild(steps);
  }
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text || "";
  div.appendChild(body);
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
  return body;
}

function updateWarmPill(st) {
  const pill = $("warmPill");
  const txt = $("warmText");
  if (!pill || !txt) return;
  const state = st?.state || "idle";
  pill.className = "warm-pill" + (state === "ready" ? " ready" : state === "busy" ? " busy" : (state === "warming" || state === "booting") ? " warming" : "");
  if (state === "ready") {
    txt.textContent = st.cacheWarm ? "Ready · Hot" : "Ready";
    pill.title = `Warm ${st.agent || "agent"} (${st.model || st.speed || "fast"}) ready for instant turns`;
  } else if (state === "warming") {
    txt.textContent = "Warming...";
    pill.title = "Pre-warming local agent cache (zero private info sent)";
  } else if (state === "booting") {
    txt.textContent = "Starting...";
    pill.title = "Starting persistent local agent worker";
  } else if (state === "busy") {
    txt.textContent = "Working";
    pill.title = "Agent is executing your request";
  } else {
    txt.textContent = "Idle";
    pill.title = "Persistent local agent worker idle";
  }
}

function setSpeedUi(speed) {
  selectedSpeed = ["fast", "balanced", "deep"].includes(speed) ? speed : "fast";
  for (const b of document.querySelectorAll(".speed-seg button")) {
    b.classList.toggle("active", b.dataset.speed === selectedSpeed);
  }
}

function triggerAgentWarm(primeCache = true) {
  const agent = $("agentSelect")?.value || selectedAgentPref || "auto";
  sendBg({ type: "sp_rpc", method: "__sp_agent_warm", params: { agent, speed: selectedSpeed, primeCache } }).then((res) => {
    if (res?.ok && res.result) updateWarmPill(res.result);
  });
}

api.storage?.local?.get?.([SPEED_STORAGE_KEY, AGENT_STORAGE_KEY], (res) => {
  if (res?.[SPEED_STORAGE_KEY]) setSpeedUi(res[SPEED_STORAGE_KEY]);
  if (res?.[AGENT_STORAGE_KEY]) selectedAgentPref = res[AGENT_STORAGE_KEY];
});

for (const b of document.querySelectorAll(".speed-seg button")) {
  b.addEventListener("click", () => {
    setSpeedUi(b.dataset.speed);
    api.storage?.local?.set?.({ [SPEED_STORAGE_KEY]: selectedSpeed });
    // Option B warm-on-demand when switching tiers (boots process cleanly, warms cache on first message).
    triggerAgentWarm(false);
  });
}

$("agentSelect")?.addEventListener("change", () => {
  selectedAgentPref = $("agentSelect").value || "auto";
  api.storage?.local?.set?.({ [AGENT_STORAGE_KEY]: selectedAgentPref });
  triggerAgentWarm(false);
});

$("newChatBtn")?.addEventListener("click", async () => {
  if (activeRunId) {
    await sendBg({ type: "sp_rpc", method: "__sp_stop", params: { runId: activeRunId } });
    setRunning(null);
  }
  const feed = $("feed");
  feed.innerHTML = `<div class="empty"><strong>Fresh chat ready</strong><span>Ask Remora to browse, click, summarize, or use instant commands like "open YouTube".</span></div>`;
  const strip = $("stepsStrip");
  if (strip) { strip.innerHTML = ""; strip.hidden = true; }
  const agent = $("agentSelect")?.value || "auto";
  const res = await sendBg({ type: "sp_rpc", method: "__sp_reset", params: { agent, speed: selectedSpeed, rewarm: true } });
  if (res?.ok && res.result) updateWarmPill(res.result);
});

function upsertInlineStep(bubble, { tool, label, ms, ok, instant, active }) {
  const box = bubble?.parentElement?.querySelector(".msg-steps");
  if (!box) return;
  const key = String(tool || label || "step");
  let chip = active ? null : [...box.querySelectorAll(".inline-step.active")].find((el) => el.dataset.tool === key);
  if (!chip) {
    chip = document.createElement("span");
    chip.dataset.tool = key;
    box.appendChild(chip);
  }
  const icon = active ? "⟳" : instant ? "⚡" : ok === false ? "✕" : "✓";
  const cls = active ? "active" : instant ? "instant" : ok === false ? "fail" : "ok";
  chip.className = `inline-step ${cls}`;
  const dur = ms != null ? ` · ${ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`}` : "";
  chip.textContent = `${icon} ${label || tool}${dur}`;
  $("feed").scrollTop = $("feed").scrollHeight;
}

function stopRunTimer(finalMs = null) {
  clearInterval(activeAiTimer);
  activeAiTimer = null;
  if (activeAiBubble) {
    activeAiBubble.classList.remove("thinking");
    const tEl = activeAiBubble.parentElement?.querySelector(".msg-timer");
    if (tEl && (finalMs != null || activeRunStart)) {
      const ms = finalMs != null ? finalMs : (Date.now() - activeRunStart);
      tEl.textContent = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
    }
  }
}

function recordStepPill({ tool, ms, ok }) {
  const strip = $("stepsStrip");
  if (!strip) return;
  strip.hidden = false;
  const pill = document.createElement("span");
  pill.className = `step-pill ${ok ? "ok" : "fail"}`;
  pill.textContent = `${ok ? "OK" : "ERR"} ${tool}${ms != null ? ` ${ms}ms` : ""}`;
  strip.appendChild(pill);
  while (strip.children.length > 14) strip.firstElementChild.remove();
  strip.scrollTop = strip.scrollHeight;
}

function setRunning(runId) {
  activeRunId = runId;
  $("sendBtn").hidden = !!runId;
  $("stopBtn").hidden = !runId;
  $("prompt").disabled = !!runId;
}

function setPicked(el) {
  pickedElement = el || null;
  const thumb = $("pickedThumb");
  if (!pickedElement) {
    $("pickedChip").hidden = true;
    $("pickedLabel").textContent = "";
    thumb.hidden = true;
    thumb.removeAttribute("src");
    return;
  }
  $("pickedChip").hidden = false;
  const label = pickedElement.name ? `${pickedElement.role} "${pickedElement.name}"` : `${pickedElement.tag} ${pickedElement.selector}`;
  $("pickedLabel").textContent = `[${pickedElement.ref}] ${label.slice(0, 56)}`;
  if (pickedElement.thumbnailDataUrl) {
    thumb.src = pickedElement.thumbnailDataUrl;
    thumb.hidden = false;
  } else {
    thumb.hidden = true;
    thumb.removeAttribute("src");
  }
}

function showShieldCard(req) {
  activeShieldToken = req?.token || null;
  if (!activeShieldToken) {
    $("shieldBox").hidden = true;
    return;
  }
  $("shieldBadge").textContent = req.badge || "Shield";
  $("shieldTitle").textContent = req.title || "Needs your approval";
  $("shieldMsg").textContent = req.message || "";
  $("shieldOk").textContent = req.primaryLabel || "Allow once";
  $("shieldNo").textContent = req.secondaryLabel || "Cancel";
  $("shieldBox").hidden = false;
}

async function resolveShield(choice) {
  if (!activeShieldToken) return;
  const tok = activeShieldToken;
  activeShieldToken = null;
  $("shieldBox").hidden = true;
  await sendBg({ type: "sp_shield_reply", token: tok, choice });
}

$("shieldOk").addEventListener("click", () => resolveShield("ok"));
$("shieldNo").addEventListener("click", () => resolveShield("cancel"));

// Voice Mic Dictation (local Whisper live streaming + selected microphone input, with browser SpeechRecognition fallback)
const MIC_STORAGE_KEY = "remora_mic_device_id";
const MIC_LANG_KEY = "remora_mic_lang";
const SpeechRecCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
let sttStatus = { installed: false, cloudConfigured: false };
let selectedMicId = "default";
const defaultBrowserLang = (() => {
  const code = String(navigator.language || "en").toLowerCase().split("-")[0];
  const sel = $("micLangSelect");
  return sel && [...sel.options].some((o) => o.value === code) ? code : "en";
})();
let selectedMicLang = defaultBrowserLang;
let micDevices = [];
let localRec = null;
let micBarHideTimer = null;

if ($("micLangSelect")) $("micLangSelect").value = selectedMicLang;
api.storage?.local?.get?.([MIC_STORAGE_KEY, MIC_LANG_KEY], (res) => {
  if (res?.[MIC_STORAGE_KEY]) selectedMicId = res[MIC_STORAGE_KEY];
  if (res?.[MIC_LANG_KEY]) {
    selectedMicLang = res[MIC_LANG_KEY];
    if ($("micLangSelect")) $("micLangSelect").value = selectedMicLang;
  }
});

$("micLangSelect")?.addEventListener("change", (ev) => {
  selectedMicLang = ev.target.value || "en";
  api.storage?.local?.set?.({ [MIC_LANG_KEY]: selectedMicLang });
});
$("micLangSelect")?.addEventListener("click", (ev) => ev.stopPropagation());

function activeWhisperLang() {
  return selectedMicLang && selectedMicLang !== "auto" ? selectedMicLang : null;
}

function setMicBar(mode, text, showMeter = false) {
  clearTimeout(micBarHideTimer);
  const bar = $("micBar");
  if (!mode) {
    bar.hidden = true;
    bar.className = "mic-bar";
    $("micMeter").hidden = true;
    $("micMeterFill").style.width = "0%";
    return;
  }
  bar.hidden = false;
  bar.className = `mic-bar ${mode}`;
  $("micBarDot").hidden = mode === "err";
  $("micBarText").textContent = text;
  $("micMeter").hidden = !showMeter;
  if (mode === "err") {
    micBarHideTimer = setTimeout(() => { if (!localRec && !speechRec) setMicBar(null); }, 7000);
  }
}

function setMicBtnRecording(active) {
  const btn = $("micBtn");
  btn.classList.toggle("recording", !!active);
  btn.innerHTML = active ? SVG_MIC_STOP : SVG_MIC;
  btn.title = active ? "Stop dictation" : "Dictate with microphone";
  btn.setAttribute("aria-label", active ? "Stop dictation" : "Dictate with microphone");
}

function openMicPermissionTab() {
  try {
    api.tabs.create({ url: api.runtime.getURL("mic-perm.html") });
  } catch {
    window.open(api.runtime.getURL("mic-perm.html"), "_blank");
  }
}

function activeMicLabel() {
  if (!selectedMicId || selectedMicId === "default") return "System Default";
  const found = micDevices.find((d) => d.deviceId === selectedMicId);
  return found?.label || "Selected Mic";
}

function renderMicDevices() {
  const list = $("micDeviceList");
  list.innerHTML = "";
  const hasRealLabels = micDevices.some((d) => d.label && d.label.trim());
  $("micPermBtn").hidden = hasRealLabels;

  const opts = [{ deviceId: "default", label: "System Default" }];
  const seen = new Set(["default"]);
  for (let i = 0; i < micDevices.length; i++) {
    const d = micDevices[i];
    if (!d.deviceId || seen.has(d.deviceId)) continue;
    seen.add(d.deviceId);
    opts.push({ deviceId: d.deviceId, label: d.label?.trim() || `Microphone ${i + 1}` });
  }
  if (!opts.some((o) => o.deviceId === selectedMicId)) selectedMicId = "default";

  for (const o of opts) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mic-opt" + (o.deviceId === selectedMicId ? " selected" : "");
    btn.innerHTML = `<span class="mic-opt-dot"></span><span class="mic-opt-name"></span>`;
    btn.querySelector(".mic-opt-name").textContent = o.label;
    btn.title = o.label;
    btn.addEventListener("click", () => {
      selectedMicId = o.deviceId;
      api.storage?.local?.set?.({ [MIC_STORAGE_KEY]: selectedMicId });
      renderMicDevices();
      $("micPopover").hidden = true;
    });
    list.appendChild(btn);
  }
}

async function loadMicDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    micDevices = all.filter((d) => d.kind === "audioinput");
    renderMicDevices();
  } catch {}
}

navigator.mediaDevices?.addEventListener?.("devicechange", loadMicDevices);

$("micPickerBtn").addEventListener("click", async (ev) => {
  ev.stopPropagation();
  const pop = $("micPopover");
  const opening = pop.hidden;
  pop.hidden = !opening;
  if (opening) await loadMicDevices();
});

$("micRefreshBtn").addEventListener("click", (ev) => {
  ev.stopPropagation();
  loadMicDevices();
});

$("micPermBtn").addEventListener("click", (ev) => {
  ev.stopPropagation();
  $("micPopover").hidden = true;
  openMicPermissionTab();
});

document.addEventListener("click", (ev) => {
  const pop = $("micPopover");
  if (!pop.hidden && !pop.contains(ev.target) && ev.target !== $("micPickerBtn")) {
    pop.hidden = true;
  }
});

function downsampleTo16kInt16(float32, inputRate) {
  if (inputRate === 16000) {
    const out = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / 16000;
  const outLen = Math.max(1, Math.floor(float32.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = float32[idx] || 0;
    const b = float32[Math.min(float32.length - 1, idx + 1)] || a;
    const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function encodeWav16kBase64(chunks, totalSamples) {
  const dataBytes = totalSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true);
  v.setUint32(28, 16000 * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, dataBytes, true);
  const pcm = new Int16Array(buf, 44, totalSamples);
  let offset = 0;
  for (const c of chunks) {
    pcm.set(c, offset);
    offset += c.length;
  }
  const bytes = new Uint8Array(buf);
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function cleanTranscript(raw) {
  const t = String(raw || "").trim();
  if (!t || /^(\[blank_audio\]|\(silence\)|you\.?|\.+)$/i.test(t)) return "";
  return t;
}

function applyDictatedText(baseText, spoken) {
  const clean = cleanTranscript(spoken);
  if (!clean) return;
  const promptEl = $("prompt");
  promptEl.value = baseText ? `${baseText} ${clean}` : clean;
  promptEl.scrollTop = promptEl.scrollHeight;
}

async function stopLocalDictation(transcribeFinal = true) {
  const rec = localRec;
  if (!rec) return;
  localRec = null;
  rec.stopping = true;
  clearInterval(rec.chunkTimer);
  cancelAnimationFrame(rec.meterRaf);
  try { rec.proc?.disconnect(); } catch {}
  try { rec.source?.disconnect(); } catch {}
  try { rec.stream?.getTracks?.().forEach((t) => t.stop()); } catch {}
  try { rec.ctx?.close?.(); } catch {}
  setMicBtnRecording(false);

  if (transcribeFinal && rec.totalSamples >= 4800 && rec.maxPeak >= 0.01) {
    const cold = !sttStatus.modelLoaded && !sttStatus.cloudConfigured;
    setMicBar("live", cold ? "Loading local Whisper (first time ~8s, instant after)..." : "Finishing...", false);
    if (rec.inFlightPromise) {
      await rec.inFlightPromise.catch(() => {});
    }
    // Skip redundant final RPC if the last live chunk already covered within 0.2s of the end.
    const uncovered = rec.totalSamples - rec.lastSentSamples;
    if (uncovered >= 3200 || !rec.lastTranscript) {
      const base64 = encodeWav16kBase64(rec.chunks, rec.totalSamples);
      const res = await sendBg({ type: "sp_rpc", method: "__sp_transcribe", params: { base64, mime: "audio/wav", language: activeWhisperLang(), fast: true } });
      if (res?.ok && res.result?.ok) {
        sttStatus.modelLoaded = true;
        applyDictatedText(rec.baseText, res.result.text);
        if (res.result.sttNote) setMicBar("err", res.result.sttNote, false);
        else setMicBar(null);
      } else {
        setMicBar("err", res?.result?.error || res?.error || "Transcription failed.", false);
      }
    } else {
      applyDictatedText(rec.baseText, rec.lastTranscript);
      setMicBar(null);
    }
  } else {
    setMicBar(null);
  }
  $("prompt").focus();
}

async function startLocalDictation() {
  const baseText = $("prompt").value.trim();
  const audioConstraints = selectedMicId && selectedMicId !== "default"
    ? { deviceId: { exact: selectedMicId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    : { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
  } catch (err) {
    if (err?.name === "OverconstrainedError" || err?.name === "NotFoundError") {
      selectedMicId = "default";
      api.storage?.local?.set?.({ [MIC_STORAGE_KEY]: "default" });
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err2) {
        err = err2;
      }
    }
    if (!stream) {
      if (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError" || err?.name === "SecurityError") {
        setMicBar("err", "Allow microphone in the tab that just opened, then click Mic again.", false);
        openMicPermissionTab();
      } else {
        setMicBar("err", `Mic unavailable: ${err?.message || err?.name || "check audio device"}`, false);
      }
      return;
    }
  }

  await loadMicDevices();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  // Silent sink keeps ScriptProcessor firing without echoing mic audio into speakers.
  const mute = ctx.createGain();
  mute.gain.value = 0;

  const MAX_SAMPLES = 16000 * 60;
  const rec = {
    baseText,
    stream,
    ctx,
    source,
    proc,
    chunks: [],
    totalSamples: 0,
    lastSentSamples: 0,
    maxPeak: 0,
    recentPeak: 0,
    inFlight: false,
    inFlightPromise: null,
    lastTranscript: "",
    stopping: false,
    meterRaf: 0,
    chunkTimer: 0,
  };
  localRec = rec;

  proc.onaudioprocess = (ev) => {
    if (rec.stopping) return;
    const input = ev.inputBuffer.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < input.length; i++) {
      const a = Math.abs(input[i]);
      if (a > peak) peak = a;
    }
    if (peak > rec.maxPeak) rec.maxPeak = peak;
    if (peak > rec.recentPeak) rec.recentPeak = peak;
    const pcm = downsampleTo16kInt16(input, ctx.sampleRate);
    if (rec.totalSamples + pcm.length <= MAX_SAMPLES) {
      rec.chunks.push(pcm);
      rec.totalSamples += pcm.length;
    } else {
      stopLocalDictation(true);
    }
  };

  source.connect(analyser);
  source.connect(proc);
  proc.connect(mute);
  mute.connect(ctx.destination);

  const timeData = new Uint8Array(analyser.fftSize);
  const pumpMeter = () => {
    if (rec.stopping) return;
    analyser.getByteTimeDomainData(timeData);
    let sum = 0;
    for (let i = 0; i < timeData.length; i++) {
      const v = (timeData[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / timeData.length);
    const pct = Math.min(100, Math.round(rms * 380));
    $("micMeterFill").style.width = `${pct}%`;
    rec.meterRaf = requestAnimationFrame(pumpMeter);
  };
  pumpMeter();

  setMicBtnRecording(true);
  setMicBar("live", `Listening (${activeMicLabel()})...`, true);

  // Stream live updates into the chat box every ~1s while speaking!
  rec.chunkTimer = setInterval(() => {
    if (rec.stopping || rec.inFlight) return;
    const newSamples = rec.totalSamples - rec.lastSentSamples;
    if (rec.totalSamples < 8000 || newSamples < 4000 || rec.maxPeak < 0.012) return;
    if (rec.recentPeak < 0.008 && rec.lastSentSamples > 0) return;
    rec.inFlight = true;
    const snapLen = rec.totalSamples;
    const snapChunks = rec.chunks.slice();
    rec.recentPeak = 0;
    const base64 = encodeWav16kBase64(snapChunks, snapLen);
    rec.inFlightPromise = sendBg({ type: "sp_rpc", method: "__sp_transcribe", params: { base64, mime: "audio/wav", language: activeWhisperLang(), fast: true } })
      .then((res) => {
        rec.lastSentSamples = snapLen;
        if (res?.ok && res.result?.ok) {
          sttStatus.modelLoaded = true;
          if (res.result.sttNote) {
            if (!rec.stopping) {
              setMicBar("err", res.result.sttNote, false);
              stopLocalDictation(false);
            }
            return;
          }
          rec.lastTranscript = res.result.text || rec.lastTranscript;
          if (!rec.stopping) applyDictatedText(rec.baseText, res.result.text);
        }
      })
      .finally(() => {
        rec.inFlight = false;
        rec.inFlightPromise = null;
      });
  }, 1000);
}

function startBrowserSpeechFallback() {
  if (!SpeechRecCtor) {
    setMicBar("err", "Install local Whisper STT (npx remora-mcp install-audio) to dictate in this browser.", false);
    return;
  }
  const rec = new SpeechRecCtor();
  rec.lang = selectedMicLang === "auto" ? (navigator.language || "en-US") : selectedMicLang;
  rec.interimResults = true;
  rec.continuous = true;
  const baseText = $("prompt").value.trim();
  speechRec = rec;
  setMicBtnRecording(true);
  setMicBar("live", "Listening (browser speech)...", false);
  rec.onresult = (ev) => {
    const transcript = [...ev.results].map((r) => r[0]?.transcript || "").join(" ").trim();
    applyDictatedText(baseText, transcript);
  };
  rec.onerror = (ev) => {
    const code = ev?.error || "unknown";
    speechRec = null;
    setMicBtnRecording(false);
    if (code === "not-allowed" || code === "service-not-allowed") {
      setMicBar("err", "Browser speech blocked. Allow mic or run npx remora-mcp install-audio for local Whisper.", false);
      openMicPermissionTab();
    } else if (code === "network") {
      setMicBar("err", "Opera/Brave block Google Speech API. Run npx remora-mcp install-audio for local Whisper STT.", false);
    } else if (code !== "aborted") {
      setMicBar("err", `Voice dictation error: ${code}`, false);
    } else {
      setMicBar(null);
    }
  };
  rec.onend = () => {
    if (speechRec === rec) {
      speechRec = null;
      setMicBtnRecording(false);
      if ($("micBar").classList.contains("live")) setMicBar(null);
    }
  };
  try {
    rec.start();
  } catch (err) {
    speechRec = null;
    setMicBtnRecording(false);
    setMicBar("err", err?.message || "Could not start speech recognition.", false);
  }
}

$("micBtn").addEventListener("click", async () => {
  $("micPopover").hidden = true;
  if (localRec) { await stopLocalDictation(true); return; }
  if (speechRec) { try { speechRec.stop(); } catch {} return; }
  // Refresh STT status if not yet warm so we know whether first-run preload is still finishing.
  if (!sttStatus.modelLoaded && !sttStatus.cloudConfigured) {
    const st = await sendBg({ type: "sp_rpc", method: "__sp_stt_status", params: { warmup: true } });
    if (st?.ok && st.result) sttStatus = st.result;
  }
  if (sttStatus.installed || sttStatus.cloudConfigured) {
    await startLocalDictation();
  } else {
    startBrowserSpeechFallback();
  }
});

async function refreshState() {
  const st = await sendBg({ type: "get_state" });
  const dot = $("dot");
  dot.className = "dot" + (st?.paused ? " paused" : st?.status === "connected" ? " on" : "");
  $("brandStatus").textContent = st?.paused ? "Remora (Paused)" : st?.status === "connected" ? `Remora v${st.version || "3.1"}` : "Remora (Offline)";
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
    else if (selectedAgentPref && [...sel.options].some((o) => o.value === selectedAgentPref && !o.disabled)) sel.value = selectedAgentPref;
  }
  // Zero-PII background pre-warm for both Whisper STT and persistent local agent worker!
  const stt = await sendBg({ type: "sp_rpc", method: "__sp_stt_status", params: { warmup: true } });
  if (stt?.ok && stt.result) sttStatus = stt.result;
  triggerAgentWarm(true);
  loadMicDevices();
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
  if (lensActive) {
    await cancelLens();
    return;
  }
  setLensUi(true);
  const res = await sendBg({ type: "start_lens" });
  setLensUi(false);
  if (res?.ok && res.picked) {
    setPicked(res.picked);
  } else if (res?.error) {
    appendMsg("err", "Target Lens", res.error);
  }
});

// Escape inside the Side Panel also cancels Target Lens (even when focus hasn't moved to the page).
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    if (!$("micPopover").hidden) {
      $("micPopover").hidden = true;
      ev.preventDefault();
    }
    if (lensActive) {
      ev.preventDefault();
      cancelLens();
    }
  }
});

window.addEventListener("pagehide", () => {
  if (lensActive) sendBg({ type: "stop_lens" });
  if (localRec) stopLocalDictation(false);
  if (speechRec) { try { speechRec.stop(); } catch {} }
});

async function sendPrompt() {
  const text = $("prompt").value.trim();
  if (!text || activeRunId) return;
  $("prompt").value = "";
  const picked = pickedElement;
  setPicked(null);
  const pickedPayload = picked ? (({ thumbnailDataUrl: _drop, ...rest }) => rest)(picked) : null;
  appendMsg("user", picked ? `You (on [${picked.ref}] ${picked.role})` : "You", text);
  const agent = $("agentSelect").value || "auto";
  const runId = `sp-${Date.now().toString(36)}`;
  activeAiBubble = appendMsg("ai", `Remora · ${agent}`, "Working...");
  activeAiBubble.classList.add("thinking");
  activeRunStart = Date.now();
  clearInterval(activeAiTimer);
  activeAiTimer = setInterval(() => {
    const tEl = activeAiBubble?.parentElement?.querySelector(".msg-timer");
    if (tEl) tEl.textContent = `${((Date.now() - activeRunStart) / 1000).toFixed(1)}s`;
  }, 100);
  setRunning(runId);

  const res = await sendBg({
    type: "sp_run",
    runId,
    agent,
    speed: selectedSpeed,
    prompt: text,
    pickedElement: pickedPayload,
  });
  if (!res?.ok) {
    stopRunTimer();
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
  stopRunTimer();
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

// Live streaming & step timeline events from background -> side panel
api.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === "state") refreshState();
  if (msg.type === "sp_warm" && msg.status) updateWarmPill(msg.status);
  if (msg.type === "mic_perm_granted") { loadMicDevices(); setMicBar(null); }
  if (msg.type === "lens_state") setLensUi(!!msg.active);
  if (msg.type === "lens_picked" && msg.picked) { setLensUi(false); setPicked(msg.picked); }
  if (msg.type === "sp_step") recordStepPill(msg);
  if (msg.type === "sp_shield") showShieldCard(msg);
  if (msg.type === "sp_shield_done" && msg.token === activeShieldToken) showShieldCard(null);
  if (msg.type === "sp_event" && msg.event) {
    const ev = msg.event;
    if (activeRunId && ev.runId && ev.runId !== activeRunId) return;
    if (ev.type === "start" && activeAiBubble) {
      activeAiBubble.dataset.hasDelta = "";
      const metaLbl = activeAiBubble.parentElement?.querySelector(".msg-meta-label");
      if (metaLbl && ev.label) metaLbl.textContent = ev.label.startsWith("Remora") ? ev.label : `Remora · ${ev.label}`;
    } else if (ev.type === "tool_start" && activeAiBubble) {
      upsertInlineStep(activeAiBubble, { tool: ev.tool, label: ev.label || ev.tool, instant: !!ev.instant, active: true });
      if (!activeAiBubble.dataset.hasDelta) activeAiBubble.textContent = ev.label || `Running ${ev.tool}...`;
    } else if (ev.type === "tool_done" && activeAiBubble) {
      upsertInlineStep(activeAiBubble, { tool: ev.tool, label: ev.label || ev.tool, ms: ev.ms, ok: ev.ok !== false, instant: !!ev.instant, active: false });
    } else if (ev.type === "status" && activeAiBubble) {
      if (!activeAiBubble.dataset.hasDelta) {
        activeAiBubble.textContent = ev.text || "Working...";
      }
      $("feed").scrollTop = $("feed").scrollHeight;
    } else if (ev.type === "delta" && activeAiBubble) {
      if (!activeAiBubble.dataset.hasDelta) {
        activeAiBubble.textContent = "";
        activeAiBubble.classList.remove("thinking");
        activeAiBubble.dataset.hasDelta = "1";
      }
      activeAiBubble.textContent += ev.text || "";
      $("feed").scrollTop = $("feed").scrollHeight;
    } else if (ev.type === "done") {
      stopRunTimer(ev.durationMs ?? null);
      if (activeAiBubble && (!activeAiBubble.dataset.hasDelta || !activeAiBubble.textContent.trim())) {
        activeAiBubble.textContent = ev.text || "(done)";
      }
      setRunning(null);
      activeAiBubble = null;
    } else if (ev.type === "error") {
      stopRunTimer();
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
