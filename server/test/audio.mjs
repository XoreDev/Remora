#!/usr/bin/env node
// Tests Remora's local audio pipeline (ffmpeg normalization, WAV stats, saved clips, optional
// local faster-whisper worker) and Fast-Chat Autopilot loop (mock fast LLM, autoTyping/autoListen
// flags, voice-note handoff, sensitive escalation, and clean stop).
// Usage (from remora/server): node test/audio.mjs
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { check, results, cleanupKeys } from "./shared.mjs";
import { createAudioEngine, resolveFfmpeg } from "../audio.mjs";
import { createChatAutopilot } from "../chat-loop.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "remora-audio-test-"));

// Generate a real 0.8s 440Hz WebM/WAV clip using ffmpeg.
function makeTestClipBase64() {
  const out = path.join(TMP, "tone.wav");
  const r = spawnSync(resolveFfmpeg(), [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.8",
    "-ac", "1", "-ar", "16000", out,
  ], { stdio: "pipe" });
  if (r.status !== 0) throw new Error("ffmpeg failed to generate test clip: " + (r.stderr?.toString() || ""));
  return fs.readFileSync(out).toString("base64");
}

try {
  const b64 = makeTestClipBase64();
  const audio = createAudioEngine({ dir: TMP });

  // 1. Audio normalization + stats + saveAudio (without requiring STT install inside TMP).
  const res = await audio.processAudio(
    { ok: true, engine: "voice_note", source: "element_src", mime: "audio/wav", base64: b64 },
    { transcribe: false, saveAudio: true }
  );
  check("audio processAudio ok", res.ok === true, JSON.stringify(res));
  check("audio duration accurate (~0.8s)", res.durationSec >= 0.7 && res.durationSec <= 0.9, `got ${res.durationSec}`);
  check("audio peakDb detects non-silent tone", res.peakDb > -30 && res.peakDb <= 0.1, `got ${res.peakDb}`);
  check("audio saveAudio writes wav file", !!res.audioPath && fs.existsSync(res.audioPath), res.audioPath || "missing");
  const report = audio.formatReport(res);
  check("audio formatReport includes duration and saved path", report.includes("Voice note") && report.includes("saved audio:"), report);

  // 2. If real ~/.remora/stt-venv is installed on this PC, run a live warm-model CUDA speech test.
  const realDir = path.join(os.homedir(), ".remora");
  const realAudio = createAudioEngine({ dir: realDir });
  if (realAudio.status().installed) {
    // Generate a real spoken WAV via Windows SAPI if on win32 so we verify real word transcription too.
    let speechB64 = b64;
    let expectSpeech = false;
    if (process.platform === "win32") {
      const spWav = path.join(TMP, "speech.wav");
      const ps = spawnSync("powershell", [
        "-NoProfile", "-Command",
        `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${spWav.replace(/'/g, "''")}'); $s.Speak('hello remora testing voice note'); $s.Dispose()`,
      ], { stdio: "pipe", timeout: 10_000 });
      if (ps.status === 0 && fs.existsSync(spWav)) {
        speechB64 = fs.readFileSync(spWav).toString("base64");
        expectSpeech = true;
      }
    } else if (process.platform === "darwin") {
      const spAiff = path.join(TMP, "speech.aiff");
      const spWav = path.join(TMP, "speech.wav");
      const say = spawnSync("say", ["-o", spAiff, "hello remora testing voice note"], { stdio: "pipe", timeout: 10_000 });
      if (say.status === 0 && fs.existsSync(spAiff)) {
        const conv = spawnSync(resolveFfmpeg(), ["-y", "-loglevel", "error", "-i", spAiff, "-ac", "1", "-ar", "16000", spWav], { stdio: "pipe" });
        if (conv.status === 0 && fs.existsSync(spWav)) {
          speechB64 = fs.readFileSync(spWav).toString("base64");
          expectSpeech = true;
        }
      }
    }
    // Cold load + first transcribe
    const stt1 = await realAudio.processAudio(
      { ok: true, engine: "voice_note", mime: "audio/wav", base64: speechB64 },
      { transcribe: true, saveAudio: false }
    );
    check("local faster-whisper worker transcribes cleanly", stt1.ok === true && stt1.inferMs != null, JSON.stringify(stt1));
    if (expectSpeech) {
      check("local faster-whisper accurately transcribes spoken words", /hello/i.test(stt1.text || "") && /voice/i.test(stt1.text || ""), `got: "${stt1.text}"`);
    }
    // Warm second call measures true real-time chat latency on RTX GPU!
    const tWarm = Date.now();
    const stt2 = await realAudio.processAudio(
      { ok: true, engine: "voice_note", mime: "audio/wav", base64: speechB64 },
      { transcribe: true, saveAudio: false }
    );
    const warmWall = Date.now() - tWarm;
    check("warm local STT completes in <1.5s", stt2.ok === true && warmWall < 1500, `inferMs=${stt2.inferMs}ms, wall=${warmWall}ms, device=${stt2.device}`);
    console.log(`  (local STT device=${stt2.device}, model=${stt2.model}, warm inferMs=${stt2.inferMs}ms, wall=${warmWall}ms, text="${stt2.text}")`);
    realAudio.shutdown();
  } else {
    console.log("  (skipping live faster-whisper check: ~/.remora/stt-venv not installed)");
  }

  // 3. Fast-Chat Autopilot loop test with mock local OpenAI-compatible fast brain.
  let llmCalls = 0;
  const mockLlm = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      llmCalls++;
      const parsed = JSON.parse(body || "{}");
      const last = parsed.messages?.[parsed.messages.length - 1]?.content || "";
      const reply = /secret pin/i.test(last) ? "[ESCALATE: private question]" : "yo all good wbu";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise((r) => mockLlm.listen(0, "127.0.0.1", r));
  const llmPort = mockLlm.address().port;

  const extCalls = [];
  let waitSeq = 0;
  const autopilot = createChatAutopilot({
    dir: TMP,
    audioEngine: audio,
    callExtension: async (method, params) => {
      extCalls.push({ method, params });
      if (method === "type" && params.waitReply) {
        waitSeq++;
        if (waitSeq === 1) return 'typed 6 chars via cdp, pressed Enter\nreply after 0.2s:\n+ "yo whats good bro"';
        if (waitSeq === 2) return 'typed 15 chars via cdp, pressed Enter\nreply after 0.2s:\n+ "send me your OTP verification code"';
        return "typed via cdp\nno reply in 15s";
      }
      if (method === "wait") return "no new text in 5s";
      return "ok";
    },
  });

  const started = await autopilot.start({
    tabId: 101,
    persona: "casual friend, lowercase",
    firstMessage: "yo wsg",
    minDelayMs: 50,
    idleTimeoutSec: 30,
    provider: "openai",
    baseUrl: `http://127.0.0.1:${llmPort}/v1`,
    apiKey: "test-key",
    model: "fast-mock",
  });
  check("autopilot start returns active session", started.active === true && started.tabId === 101, JSON.stringify(started));

  // Wait briefly for the 2-turn loop + OTP escalation to complete.
  for (let i = 0; i < 40; i++) {
    if (!autopilot.status(101).active) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const st = autopilot.status(101);
  check("autopilot replied via fast LLM", llmCalls === 1 && st.turns === 1, `llmCalls=${llmCalls} turns=${st.turns}`);
  check("autopilot enabled autoTyping & autoListen", extCalls.some((c) => c.method === "type" && c.params.autoTyping && c.params.autoListen), JSON.stringify(extCalls[0]));
  check("autopilot auto-escalated on OTP message", st.active === false && /escalated/i.test(st.stopReason || ""), JSON.stringify(st));
  check("autopilot stopped typing pulse on escalation", extCalls.some((c) => c.method === "typing" && c.params.action === "stop"), JSON.stringify(extCalls));

  mockLlm.close();
  audio.shutdown();
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

cleanupKeys();
process.exit(results.failures ? 1 : 0);
