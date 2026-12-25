// Remora Engine B — Universal MV3 Offscreen Tab Audio Capture.
// Runs only while the user has an active "Listen to this tab" grant. Always loops tab audio back
// to AudioContext.destination so the tab never goes silent for the user.
const streams = new Map(); // tabId -> { stream, ctx, analyser, data, liveRec, liveChunks, liveSeq }

const toBase64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
};

function pickMime() {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

function measureRmsDb(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  const rms = Math.sqrt(sum / buf.length);
  return rms > 1e-6 ? 20 * Math.log10(rms) : -100;
}

async function startStream(tabId, streamId) {
  stopStream(tabId);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });
  // Keep tab audio audible to the user (tabCapture otherwise reroutes audio silently).
  const ctx = new AudioContext();
  const src = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  src.connect(analyser);
  src.connect(ctx.destination);

  const entry = {
    stream,
    ctx,
    analyser,
    buf: new Float32Array(analyser.fftSize),
    liveTimer: null,
    liveActive: false,
    liveSegments: [],
    liveSeq: 0,
    startedAt: Date.now(),
  };
  streams.set(tabId, entry);

  for (const track of stream.getTracks()) {
    track.addEventListener("ended", () => {
      if (streams.get(tabId) === entry) {
        stopStream(tabId);
        chrome.runtime.sendMessage({ type: "offscreen-audio-ended", tabId }).catch(() => {});
      }
    });
  }
  return { ok: true, tabId, mime: pickMime() || "audio/webm" };
}

function stopStream(tabId) {
  const entry = streams.get(tabId);
  if (!entry) return { ok: true, wasActive: false };
  streams.delete(tabId);
  entry.liveActive = false;
  clearTimeout(entry.liveTimer);
  try { for (const t of entry.stream.getTracks()) t.stop(); } catch {}
  try { entry.ctx.close(); } catch {}
  return { ok: true, wasActive: true };
}

function startLiveBuffer(tabId, segmentSec = 3.5) {
  const entry = streams.get(tabId);
  if (!entry) throw new Error(`Tab ${tabId} has no active audio stream.`);
  if (entry.liveActive) return { ok: true, alreadyActive: true, queued: entry.liveSegments.length };
  entry.liveActive = true;
  entry.liveSegments = [];
  const segMs = Math.min(Math.max(Number(segmentSec) || 3.5, 2), 8) * 1000;
  const loop = async () => {
    while (entry.liveActive && streams.get(tabId) === entry) {
      try {
        const clip = await captureClip(tabId, { durationSec: segMs / 1000, stopOnSilence: false });
        if (!entry.liveActive) break;
        if (clip?.ok && clip.peakDb >= -48 && clip.size > 400) {
          entry.liveSegments.push({ ...clip, seq: ++entry.liveSeq, at: Date.now() });
          if (entry.liveSegments.length > 12) entry.liveSegments.shift();
        }
      } catch {
        break;
      }
    }
  };
  loop();
  return { ok: true, started: true, segmentSec: segMs / 1000 };
}

function drainLiveBuffer(tabId) {
  const entry = streams.get(tabId);
  if (!entry) throw new Error(`Tab ${tabId} has no active audio stream.`);
  const segs = entry.liveSegments.splice(0, entry.liveSegments.length);
  return { ok: true, active: entry.liveActive, count: segs.length, segments: segs };
}

function stopLiveBuffer(tabId) {
  const entry = streams.get(tabId);
  if (!entry) return { ok: true, stopped: false };
  entry.liveActive = false;
  clearTimeout(entry.liveTimer);
  return { ok: true, stopped: true };
}

async function captureClip(tabId, { durationSec = 10, stopOnSilence = true, silenceMs = 1200, voiceThresholdDb = -46 } = {}) {
  const entry = streams.get(tabId);
  if (!entry) throw new Error(`Tab ${tabId} has no active audio stream.`);
  const maxMs = Math.min(Math.max(Number(durationSec) || 10, 1), 60) * 1000;
  const mimeType = pickMime();
  const cloned = new MediaStream(entry.stream.getAudioTracks().map((t) => t.clone()));
  const rec = mimeType ? new MediaRecorder(cloned, { mimeType }) : new MediaRecorder(cloned);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };

  const startedAt = Date.now();
  let peakDb = -100;
  let samples = 0;
  let voiceSamples = 0;
  let heardVoice = false;
  let lastVoiceAt = startedAt;

  const done = new Promise((resolve) => {
    rec.onstop = async () => {
      for (const t of cloned.getTracks()) t.stop();
      const blob = new Blob(chunks, { type: mimeType || "audio/webm" });
      const buf = await blob.arrayBuffer();
      const elapsedSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
      resolve({
        ok: true,
        engine: "tab_capture",
        mime: (mimeType || "audio/webm").split(";")[0],
        size: buf.byteLength,
        durationSec: elapsedSec,
        peakDb: Math.round(peakDb * 10) / 10,
        speechRatio: samples ? Math.round((voiceSamples / samples) * 100) / 100 : 0,
        base64: toBase64(buf),
      });
    };
  });

  rec.start(250);
  const poll = setInterval(() => {
    const db = measureRmsDb(entry.analyser, entry.buf);
    samples++;
    if (db > peakDb) peakDb = db;
    if (db >= voiceThresholdDb) {
      heardVoice = true;
      voiceSamples++;
      lastVoiceAt = Date.now();
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= maxMs || (stopOnSilence && heardVoice && Date.now() - lastVoiceAt >= silenceMs && elapsed >= 1200)) {
      clearInterval(poll);
      if (rec.state !== "inactive") rec.stop();
    }
  }, 100);

  return done;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen") return;
  const run = async () => {
    if (msg.type === "start-tab-audio") return startStream(msg.tabId, msg.streamId);
    if (msg.type === "stop-tab-audio") return stopStream(msg.tabId);
    if (msg.type === "capture-tab-audio") return captureClip(msg.tabId, msg.opts || {});
    if (msg.type === "start-live-stream") return startLiveBuffer(msg.tabId, msg.segmentSec);
    if (msg.type === "drain-live-stream") return drainLiveBuffer(msg.tabId);
    if (msg.type === "stop-live-stream") return stopLiveBuffer(msg.tabId);
    if (msg.type === "status-tab-audio") {
      const e = streams.get(msg.tabId);
      return { active: !!e, tabs: [...streams.keys()], activeCount: streams.size };
    }
    return { error: `Unknown offscreen message ${msg.type}` };
  };
  run().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
