// Remora local audio pipeline: normalizes browser-captured audio (voice notes & tabCapture) via
// ffmpeg and transcribes locally using the warm faster-whisper Python worker (or optional cloud STT).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getNative } from "./native.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(HERE, "stt_worker.py");
const INSTALL_SCRIPT = path.resolve(HERE, "..", "setup", "install-audio.mjs");
const IDLE_UNLOAD_MS = 15 * 60_000;
const MAX_SAVED_CLIPS = 20;
const MAX_SAVED_AGE_MS = 60 * 60_000;

function readConfig(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

function extForMime(mime = "") {
  const m = String(mime).toLowerCase();
  if (m.includes("ogg") || m.includes("opus")) return ".ogg";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return ".m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  if (m.includes("wav")) return ".wav";
  if (m.includes("flac")) return ".flac";
  return ".webm";
}

function findSttPython(dir) {
  if (process.env.REMORA_STT_PYTHON && fs.existsSync(process.env.REMORA_STT_PYTHON)) {
    return process.env.REMORA_STT_PYTHON;
  }
  const venvPy = process.platform === "win32"
    ? path.join(dir, "stt-venv", "Scripts", "python.exe")
    : path.join(dir, "stt-venv", "bin", "python");
  return fs.existsSync(venvPy) ? venvPy : null;
}

export function resolveFfmpeg() {
  if (process.env.REMORA_FFMPEG && fs.existsSync(process.env.REMORA_FFMPEG)) {
    return process.env.REMORA_FFMPEG;
  }
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) {
    const candidate = path.join(d, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (process.platform === "darwin" || process.platform === "linux") {
    for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "ffmpeg";
}

function runFfmpeg(args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const bin = resolveFfmpeg();
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("ffmpeg timed out")); }, timeoutMs);
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`ffmpeg not found or failed (${bin}): ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`));
    });
  });
}

// Fast check for already-normalized 16 kHz mono 16-bit PCM WAV (e.g. Side Panel live mic dictation).
function isPcm16kMonoWav(buf) {
  if (!buf || buf.length < 44) return false;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return false;
  if (buf.toString("ascii", 12, 16) !== "fmt ") return false;
  const audioFmt = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  return audioFmt === 1 && channels === 1 && sampleRate === 16000 && bitsPerSample === 16;
}

// Compute duration and peak dB directly from a 16-bit PCM mono 16kHz WAV file.
function inspectWav(wavPath) {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44) return { durationSec: 0, peakDb: -100, rmsDb: -100 };
  let dataOffset = 44;
  let dataSize = buf.length - 44;
  // Locate the "data" subchunk cleanly in case ffmpeg wrote metadata chunks before it.
  for (let i = 12; i + 8 <= buf.length;) {
    const id = buf.toString("ascii", i, i + 4);
    const sz = buf.readUInt32LE(i + 4);
    if (id === "data") { dataOffset = i + 8; dataSize = Math.min(sz, buf.length - dataOffset); break; }
    i += 8 + sz + (sz % 2);
  }
  const samples = Math.floor(dataSize / 2);
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(dataOffset + i * 2) / 32768;
    const a = Math.abs(s);
    if (a > peak) peak = a;
    sumSq += s * s;
  }
  const rms = samples ? Math.sqrt(sumSq / samples) : 0;
  return {
    durationSec: Math.round((samples / 16000) * 100) / 100,
    peakDb: peak > 1e-6 ? Math.round(20 * Math.log10(peak) * 10) / 10 : -100,
    rmsDb: rms > 1e-6 ? Math.round(20 * Math.log10(rms) * 10) / 10 : -100,
  };
}

function pruneSavedAudio(audioDir) {
  try {
    const now = Date.now();
    const files = fs.readdirSync(audioDir)
      .filter((f) => f.endsWith(".wav"))
      .map((f) => { const p = path.join(audioDir, f); return { p, mtime: fs.statSync(p).mtimeMs }; })
      .sort((a, b) => b.mtime - a.mtime);
    for (let i = 0; i < files.length; i++) {
      if (i >= MAX_SAVED_CLIPS || now - files[i].mtime > MAX_SAVED_AGE_MS) {
        try { fs.unlinkSync(files[i].p); } catch {}
      }
    }
  } catch {}
}

export function createAudioEngine({ dir, log = () => {} }) {
  let worker = null;
  let workerBuf = "";
  let workerReady = null;
  let modelLoaded = false;
  let warming = false;
  let idleTimer = null;
  let nextReqId = 1;
  const inflight = new Map();

  function touchIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => shutdown(), IDLE_UNLOAD_MS);
    idleTimer.unref?.();
  }

  function shutdown() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (worker) {
      try { worker.stdin.write(JSON.stringify({ id: 0, cmd: "quit" }) + "\n"); } catch {}
      const w = worker;
      setTimeout(() => { try { w.kill(); } catch {} }, 400).unref?.();
      worker = null;
      workerReady = null;
      modelLoaded = false;
      warming = false;
    }
    for (const [id, p] of inflight) {
      clearTimeout(p.timer);
      p.reject(new Error("STT worker stopped"));
      inflight.delete(id);
    }
  }

  function ensureWorker(pyPath, modelOverride) {
    if (worker && workerReady) { touchIdle(); return workerReady; }
    const env = { ...process.env };
    if (modelOverride) env.REMORA_STT_MODEL = modelOverride;
    const child = spawn(pyPath, [WORKER_SCRIPT], { stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });
    worker = child;
    workerBuf = "";
    let resolveReady, rejectReady;
    workerReady = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    const readyTimer = setTimeout(() => rejectReady(new Error("STT worker startup timed out")), 30_000);

    child.stdout.on("data", (chunk) => {
      workerBuf += chunk.toString("utf8");
      for (;;) {
        const nl = workerBuf.indexOf("\n");
        if (nl === -1) break;
        const line = workerBuf.slice(0, nl).trim();
        workerBuf = workerBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.ready) {
          clearTimeout(readyTimer);
          resolveReady(msg);
          continue;
        }
        const p = inflight.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          inflight.delete(msg.id);
          if (msg.ok) p.resolve(msg);
          else p.reject(new Error(msg.error || "STT error"));
        }
      }
    });
    child.stderr.on("data", (d) => {
      const s = d.toString("utf8").trim();
      if (s) log("stt:", s.slice(0, 200));
    });
    child.on("close", () => {
      clearTimeout(readyTimer);
      if (worker === child) { worker = null; workerReady = null; modelLoaded = false; warming = false; }
      for (const [id, p] of inflight) {
        clearTimeout(p.timer);
        p.reject(new Error("STT worker exited unexpectedly"));
        inflight.delete(id);
      }
    });
    touchIdle();
    return workerReady;
  }

  function sendWorkerCmd(payload, timeoutMs = 45_000) {
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(new Error(`Local STT timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      inflight.set(id, { resolve, reject, timer });
      worker.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
    });
  }

  async function transcribeLocal(pyPath, wavPath, { language = null, model = null, fast = false } = {}) {
    await ensureWorker(pyPath, model);
    touchIdle();
    const res = await sendWorkerCmd({ wav: wavPath, language, fast: !!fast }, 45_000);
    modelLoaded = true;
    return res;
  }

  async function transcribeCloud(wavPath, cfg, { language = null } = {}) {
    const apiKey = cfg.apiKey || process.env.REMORA_STT_API_KEY || process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
    if (!apiKey) return null;
    const isGroq = (cfg.backend === "groq") || (!cfg.backend && !process.env.OPENAI_API_KEY && !!process.env.GROQ_API_KEY);
    const baseUrl = cfg.baseUrl || (isGroq ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1");
    const model = cfg.model || (isGroq ? "whisper-large-v3-turbo" : "whisper-1");
    const form = new FormData();
    form.append("file", new Blob([fs.readFileSync(wavPath)], { type: "audio/wav" }), "audio.wav");
    form.append("model", model);
    if (language) form.append("language", language);
    const t0 = Date.now();
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) throw new Error(`Cloud STT failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return {
      ok: true,
      text: String(data.text || "").trim(),
      language: data.language || language || null,
      inferMs: Date.now() - t0,
      device: isGroq ? "cloud-groq" : "cloud-openai",
      model,
    };
  }

  async function processAudio(capture, opts = {}) {
    if (!capture?.ok || !capture.base64) {
      return { ok: false, error: capture?.error || "No audio data received." };
    }
    const rawBuf = Buffer.from(capture.base64, "base64");
    const audioDir = path.join(dir, "audio");
    fs.mkdirSync(audioDir, { recursive: true });
    const id = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const inFile = path.join(os.tmpdir(), `remora-in-${id}${extForMime(capture.mime)}`);
    const wavFile = opts.saveAudio ? path.join(audioDir, `clip-${id}.wav`) : path.join(os.tmpdir(), `remora-wav-${id}.wav`);
    fs.writeFileSync(inFile, rawBuf);
    try {
      let stats = null;
      let decodeEngine = "ffmpeg";
      if (isPcm16kMonoWav(rawBuf)) {
        fs.writeFileSync(wavFile, rawBuf);
        stats = inspectWav(wavFile);
        decodeEngine = "pcm16k-direct";
      } else {
        // Try pure-Rust symphonia + rubato decoder first (zero ffmpeg required for WAV/MP3/OGG/AAC/M4A/MKV!).
        const nat = getNative();
        const decodeFn = nat.binding?.decodeAudioToWav16K || nat.binding?.decodeAudioToWav16k;
        if (nat.available && nat.capabilities?.audioDecode && decodeFn) {
          try {
            const dec = decodeFn(rawBuf, extForMime(capture.mime));
            if (dec?.ok && dec.wavBytes?.length > 44) {
              fs.writeFileSync(wavFile, dec.wavBytes);
              stats = { durationSec: dec.durationSec, peakDb: dec.peakDb, rmsDb: dec.rmsDb };
              decodeEngine = dec.engine || "rust-symphonia";
            }
          } catch {}
        }
        if (!stats) {
          await runFfmpeg(["-y", "-loglevel", "error", "-i", inFile, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wavFile]);
          stats = inspectWav(wavFile);
        }
      }
      const durationSec = stats.durationSec || capture.durationSec || capture.duration || 0;
      const peakDb = capture.peakDb ?? stats.peakDb;

      let transcript = null;
      let sttNote = null;
      if (opts.transcribe !== false) {
        const cfg = readConfig(dir).stt || {};
        const pyPath = findSttPython(dir);
        if (cfg.backend !== "cloud" && cfg.backend !== "openai" && cfg.backend !== "groq" && pyPath) {
          transcript = await transcribeLocal(pyPath, wavFile, { language: opts.language, model: cfg.model, fast: !!opts.fast });
        } else {
          transcript = await transcribeCloud(wavFile, cfg, { language: opts.language });
          if (!transcript && pyPath) {
            transcript = await transcribeLocal(pyPath, wavFile, { language: opts.language, model: cfg.model, fast: !!opts.fast });
          }
        }
        if (!transcript) {
          sttNote = `Local STT isn't installed yet. Run: node "${INSTALL_SCRIPT}" (or configure stt.apiKey in ~/.remora/config.json).`;
        }
      }

      if (opts.saveAudio) pruneSavedAudio(audioDir);

      return {
        ok: true,
        engine: capture.engine || "audio",
        decodeEngine,
        source: capture.source || null,
        durationSec,
        peakDb,
        rmsDb: stats.rmsDb,
        speechRatio: capture.speechRatio ?? null,
        text: transcript?.text ?? null,
        language: transcript?.language ?? null,
        segments: transcript?.segments ?? [],
        inferMs: transcript?.inferMs ?? null,
        device: transcript?.device ?? null,
        model: transcript?.model ?? null,
        audioPath: opts.saveAudio ? wavFile : null,
        sttNote,
      };
    } finally {
      try { fs.unlinkSync(inFile); } catch {}
      if (!opts.saveAudio) { try { fs.unlinkSync(wavFile); } catch {} }
    }
  }

  function formatReport(res) {
    if (!res?.ok) return res?.error || "Audio capture failed.";
    const meta = [
      res.engine === "voice_note" ? "Voice note" : "Tab audio",
      `${res.durationSec || 0}s`,
      res.language ? `lang=${res.language}` : null,
      res.peakDb != null && res.peakDb > -99 ? `peak=${res.peakDb}dB` : null,
      res.inferMs != null ? `stt=${res.inferMs}ms/${res.device}` : null,
    ].filter(Boolean).join(", ");
    const lines = [`[${meta}]`];
    if (res.text != null) {
      lines.push(res.text ? `"${res.text}"` : "(silence or non-speech audio)");
    }
    if (res.sttNote) lines.push(res.sttNote);
    if (res.audioPath) lines.push(`saved audio: ${res.audioPath}`);
    return lines.join("\n");
  }

  function status() {
    const pyPath = findSttPython(dir);
    const cfg = readConfig(dir).stt || {};
    return {
      installed: !!pyPath,
      cloudConfigured: !!cfg.apiKey,
      workerWarm: !!worker,
      modelLoaded,
      warming,
      python: pyPath,
      ffmpeg: resolveFfmpeg(),
    };
  }

  // Non-blocking background preload: actually loads weights into VRAM and warms cuBLAS/Metal kernels
  // so the very first spoken clip transcribes in ~150ms instead of paying an 8-10s cold load!
  function warmup() {
    const pyPath = findSttPython(dir);
    if (!pyPath || modelLoaded || warming) return false;
    warming = true;
    const cfg = readConfig(dir).stt || {};
    ensureWorker(pyPath, cfg.model)
      .then(() => sendWorkerCmd({ cmd: "warmup" }, 90_000))
      .then((res) => {
        modelLoaded = true;
        warming = false;
        log(`stt warm (${res.device || "local"} ${res.model || ""}, ${res.loadMs || 0}ms)`);
      })
      .catch(() => { warming = false; });
    return true;
  }

  return { processAudio, formatReport, status, warmup, shutdown };
}
