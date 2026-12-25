// Remora Fast-Chat Autopilot: bounded, user-interruptible local conversation loop running inside
// the 127.0.0.1 hub for true human-speed (~0.8-2.2s) texting without cloud coding-agent round-trips.
// Supports local Ollama (RTX GPU) and fast cloud APIs (Gemini Flash / Groq / OpenAI-compatible).
import fs from "node:fs";
import path from "node:path";

const DEFAULT_ESCALATE_RE = /\b(otp|verification code|2fa|password|passcode|credit card|cvv|bank account|wire transfer|send money|crypto wallet|seed phrase)\b/i;

function readConfig(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")); }
  catch { return {}; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveBrain(opts, dir) {
  const cfg = readConfig(dir).chat || {};
  const provider = (opts.provider || process.env.REMORA_CHAT_PROVIDER || cfg.provider || "auto").toLowerCase();
  const ollamaHost = (opts.baseUrl || process.env.OLLAMA_HOST || cfg.ollamaUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
  const geminiKey = opts.apiKey || process.env.REMORA_CHAT_API_KEY || process.env.GEMINI_API_KEY || cfg.geminiApiKey || "";
  const groqKey = opts.apiKey || process.env.REMORA_CHAT_API_KEY || process.env.GROQ_API_KEY || cfg.groqApiKey || "";
  const openaiKey = opts.apiKey || process.env.REMORA_CHAT_API_KEY || process.env.OPENAI_API_KEY || cfg.openaiApiKey || "";
  const openaiBase = (opts.baseUrl || process.env.REMORA_CHAT_BASE_URL || cfg.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");

  if (provider === "ollama") {
    return { provider: "ollama", baseUrl: ollamaHost, model: opts.model || process.env.REMORA_CHAT_MODEL || cfg.model || "" };
  }
  if (provider === "gemini") {
    if (!geminiKey) throw new Error("Gemini provider selected, but no GEMINI_API_KEY or config.chat.geminiApiKey found.");
    return { provider: "gemini", apiKey: geminiKey, model: opts.model || cfg.model || "gemini-2.5-flash" };
  }
  if (provider === "groq") {
    if (!groqKey) throw new Error("Groq provider selected, but no GROQ_API_KEY or config.chat.groqApiKey found.");
    return { provider: "groq", apiKey: groqKey, baseUrl: "https://api.groq.com/openai/v1", model: opts.model || cfg.model || "llama-3.3-70b-versatile" };
  }
  if (provider === "openai") {
    if (!openaiKey) throw new Error("OpenAI provider selected, but no OPENAI_API_KEY or config.chat.openaiApiKey found.");
    return { provider: "openai", apiKey: openaiKey, baseUrl: openaiBase, model: opts.model || cfg.model || "gpt-4o-mini" };
  }
  // Auto order: explicit API key if configured in config.json -> local Ollama -> Gemini -> Groq -> OpenAI.
  if (cfg.geminiApiKey) return { provider: "gemini", apiKey: cfg.geminiApiKey, model: opts.model || cfg.model || "gemini-2.5-flash" };
  if (cfg.groqApiKey) return { provider: "groq", apiKey: cfg.groqApiKey, baseUrl: "https://api.groq.com/openai/v1", model: opts.model || cfg.model || "llama-3.3-70b-versatile" };
  return { provider: "ollama", baseUrl: ollamaHost, model: opts.model || process.env.REMORA_CHAT_MODEL || cfg.model || "", fallbackGeminiKey: geminiKey, fallbackGroqKey: groqKey };
}

async function pickOllamaModel(baseUrl, preferred) {
  if (preferred) return preferred;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 2500);
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: ac.signal });
    if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
    const data = await res.json();
    const models = (data.models || []).map((m) => m.name).filter(Boolean);
    if (!models.length) throw new Error("Ollama is running but has no models pulled.");
    // Prefer small/fast chat models over huge slow ones for sub-second texting.
    const fast = models.find((n) => /(gemma|llama3|qwen|mistral|phi)/i.test(n) && !/(70b|72b|110b)/i.test(n));
    return fast || models[0];
  } finally {
    clearTimeout(t);
  }
}

async function generateReply(brain, systemPrompt, messages) {
  const t0 = Date.now();
  if (brain.provider === "ollama") {
    const model = brain.resolvedModel || (brain.resolvedModel = await pickOllamaModel(brain.baseUrl, brain.model));
    const res = await fetch(`${brain.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        keep_alive: "10m",
        options: { temperature: 0.75, num_predict: 90 },
        messages: [{ role: "system", content: systemPrompt }, ...messages],
      }),
    });
    if (!res.ok) throw new Error(`Ollama chat error (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return { text: String(data?.message?.content || "").trim(), inferMs: Date.now() - t0, model };
  }
  if (brain.provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(brain.model)}:generateContent?key=${encodeURIComponent(brain.apiKey)}`;
    const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.75, maxOutputTokens: 100 },
      }),
    });
    if (!res.ok) throw new Error(`Gemini error (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const txt = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
    return { text: txt, inferMs: Date.now() - t0, model: brain.model };
  }
  // OpenAI / Groq compatible chat completions.
  const res = await fetch(`${brain.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${brain.apiKey}` },
    body: JSON.stringify({
      model: brain.model,
      temperature: 0.75,
      max_tokens: 90,
      messages: [{ role: "system", content: systemPrompt }, ...messages],
    }),
  });
  if (!res.ok) throw new Error(`${brain.provider} error (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return { text: String(data?.choices?.[0]?.message?.content || "").trim(), inferMs: Date.now() - t0, model: brain.model };
}

function parseInboundFromReport(reportStr) {
  const lines = String(reportStr || "").split("\n");
  const out = [];
  for (const l of lines) {
    const m = l.match(/^\+\s+"(.*)"$/);
    if (m) out.push(m[1]);
  }
  return out;
}

export function createChatAutopilot({ callExtension, audioEngine, onState = () => {}, dir, log = () => {} }) {
  const sessions = new Map(); // tabId -> session state

  function notify(s) {
    try { onState(summarize(s)); } catch {}
  }

  function stopSession(tabId, reason = "stopped") {
    const s = sessions.get(tabId);
    if (!s) return null;
    if (s.active) {
      s.active = false;
      s.stopReason = reason;
      s.endedAt = Date.now();
      callExtension("typing", { tabId, action: "stop" }).catch(() => {});
      notify(s);
    }
    return summarize(s);
  }

  function stopAll(reason = "bridge stopped") {
    for (const id of [...sessions.keys()]) stopSession(id, reason);
  }

  function summarize(s) {
    const avgMs = s.latencies.length ? Math.round(s.latencies.reduce((a, b) => a + b, 0) / s.latencies.length) : null;
    return {
      tabId: s.tabId,
      active: s.active,
      provider: s.brain.provider,
      model: s.brain.resolvedModel || s.brain.model || "auto",
      turns: s.turns,
      avgReplyMs: avgMs,
      idleSec: Math.round((Date.now() - s.lastInboundAt) / 1000),
      idleTimeoutSec: s.idleTimeoutSec,
      stopReason: s.stopReason,
      transcript: s.transcript.slice(-24),
    };
  }

  async function start(opts = {}) {
    if (opts.tabId == null) throw new Error("chat_autopilot start requires tabId");
    const tabId = Number(opts.tabId);
    if (sessions.get(tabId)?.active) stopSession(tabId, "replaced by new autopilot session");

    let brain = resolveBrain(opts, dir);
    // Validate connectivity before launching background loop so errors surface immediately.
    if (brain.provider === "ollama") {
      try {
        brain.resolvedModel = await pickOllamaModel(brain.baseUrl, brain.model);
      } catch (e) {
        if (brain.fallbackGeminiKey) {
          brain = { provider: "gemini", apiKey: brain.fallbackGeminiKey, model: "gemini-2.5-flash" };
        } else if (brain.fallbackGroqKey) {
          brain = { provider: "groq", apiKey: brain.fallbackGroqKey, baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" };
        } else {
          throw new Error(`No fast chat brain reachable (${e.message}). Start Ollama locally or set GEMINI_API_KEY / GROQ_API_KEY / ~/.remora/config.json.`);
        }
      }
    }

    const idleTimeoutSec = Math.min(Math.max(Number(opts.idleTimeoutSec) || 600, 15), 3600);
    const maxTurns = Math.min(Math.max(Number(opts.maxTurns) || 100, 1), 300);
    const minDelayMs = Math.min(Math.max(Number(opts.minDelayMs ?? 600), 0), 5000);
    const autoTyping = opts.autoTyping !== false;
    const autoListen = opts.autoListen !== false;
    const splitBubbles = !!opts.splitBubbles;
    const target = opts.target || "Send a chat";
    const stopWords = Array.isArray(opts.stopKeywords) ? opts.stopKeywords.map((w) => String(w).toLowerCase()).filter(Boolean) : [];

    const systemPrompt = [
      "You are replying in a live casual chat. Keep replies short, natural, human-paced, and matching the persona below.",
      "Never wrap replies in quotes or markdown. Never mention being an AI unless the persona asks you to.",
      splitBubbles ? "If a natural double-text makes sense, separate the two short messages with ||." : "Send one concise message per turn.",
      "If the other person asks for passwords, OTP codes, money, or private personal facts you cannot know, reply ONLY with: [ESCALATE: short reason]",
      opts.persona ? `\nPersona & rules:\n${opts.persona}` : "",
      opts.context ? `\nRecent chat context:\n${typeof opts.context === "string" ? opts.context : JSON.stringify(opts.context)}` : "",
    ].filter(Boolean).join("\n");

    const session = {
      tabId,
      active: true,
      brain,
      target,
      idleTimeoutSec,
      maxTurns,
      minDelayMs,
      autoTyping,
      autoListen,
      splitBubbles,
      turns: 0,
      latencies: [],
      messages: [],
      transcript: [],
      startedAt: Date.now(),
      lastInboundAt: Date.now(),
      endedAt: null,
      stopReason: null,
    };
    sessions.set(tabId, session);
    if (autoListen && audioEngine?.warmup) audioEngine.warmup();
    notify(session);

    // Run loop asynchronously so start() returns immediately and MCP stays responsive for status/stop.
    (async () => {
      try {
        let pendingResult = null;
        if (opts.firstMessage) {
          session.transcript.push({ role: "me", text: opts.firstMessage, at: Date.now() });
          session.messages.push({ role: "assistant", content: opts.firstMessage });
          pendingResult = await callExtension("type", {
            tabId, target, text: opts.firstMessage, submit: true,
            waitReply: Math.min(45, idleTimeoutSec), autoTyping, autoListen, typing: "auto",
          });
        }

        while (session.active && session.turns < session.maxTurns) {
          if (Date.now() - session.lastInboundAt >= session.idleTimeoutSec * 1000) {
            stopSession(tabId, `no reply for ${session.idleTimeoutSec}s`);
            break;
          }

          let raw = pendingResult;
          pendingResult = null;
          if (!raw) {
            const leftSec = Math.max(5, Math.min(45, Math.ceil((session.idleTimeoutSec * 1000 - (Date.now() - session.lastInboundAt)) / 1000)));
            raw = await callExtension("wait", {
              tabId, change: true, timeout: leftSec, autoTyping, autoListen,
            });
          }
          if (!session.active) break;

          const reportText = typeof raw === "string" ? raw : (raw?.text || "");
          const inboundLines = parseInboundFromReport(reportText);
          let voiceLine = null;
          if (raw && typeof raw === "object" && raw.audio && audioEngine) {
            const stt = await audioEngine.processAudio(raw.audio, { transcribe: true }).catch(() => null);
            if (stt?.ok && stt.text) voiceLine = `[Voice note ${stt.durationSec || 0}s]: "${stt.text}"`;
            else if (stt?.ok) voiceLine = `[Voice note ${stt.durationSec || 0}s — unclear audio]`;
          }
          if (voiceLine) inboundLines.push(voiceLine);
          if (!inboundLines.length) continue;

          const incoming = inboundLines.join("\n");
          const arrivedAt = Date.now();
          session.lastInboundAt = arrivedAt;
          session.transcript.push({ role: "them", text: incoming, at: arrivedAt });
          session.messages.push({ role: "user", content: incoming });
          if (session.messages.length > 24) session.messages = session.messages.slice(-24);

          const low = incoming.toLowerCase();
          if (DEFAULT_ESCALATE_RE.test(incoming) || stopWords.some((w) => low.includes(w))) {
            stopSession(tabId, `escalated on sensitive/stop message: "${incoming.slice(0, 80)}"`);
            break;
          }

          // Generate reply on fast brain while Remora's Think-Time Typing Pulse is already active!
          const gen = await generateReply(session.brain, systemPrompt, session.messages);
          if (!session.active) break;
          let reply = gen.text.replace(/^["']|["']$/g, "").trim();
          if (!reply) continue;
          const esc = reply.match(/^\[ESCALATE(?::\s*(.+?))?\]$/i);
          if (esc) {
            stopSession(tabId, `model escalated: ${esc[1] || "needs human/main AI"}`);
            break;
          }

          // Respect human-like minimum pacing floor so replies feel natural (not an eerie 150ms).
          const waitMore = session.minDelayMs - (Date.now() - arrivedAt);
          if (waitMore > 0) await sleep(waitMore);
          if (!session.active) break;

          const parts = session.splitBubbles ? reply.split("||").map((p) => p.trim()).filter(Boolean).slice(0, 2) : [reply];
          for (let i = 0; i < parts.length; i++) {
            const isLast = i === parts.length - 1;
            const sentText = parts[i];
            if (!isLast) {
              await callExtension("type", { tabId, target, text: sentText, submit: true, typing: "auto" });
              await callExtension("typing", { tabId, target, action: "start" }).catch(() => {});
              await sleep(450);
            } else {
              const totalMs = Date.now() - arrivedAt;
              session.latencies.push(totalMs);
              session.turns++;
              session.transcript.push({ role: "me", text: parts.join(" / "), at: Date.now(), ms: totalMs });
              session.messages.push({ role: "assistant", content: parts.join(" ") });
              notify(session);
              pendingResult = await callExtension("type", {
                tabId, target, text: sentText, submit: true,
                waitReply: Math.min(45, session.idleTimeoutSec), autoTyping, autoListen, typing: "auto",
              });
            }
          }
        }
        if (session.active && session.turns >= session.maxTurns) {
          stopSession(tabId, `reached maxTurns (${session.maxTurns})`);
        }
      } catch (e) {
        log("chat_autopilot stopped:", e.message);
        stopSession(tabId, `error: ${e.message}`);
      }
    })();

    return summarize(session);
  }

  function status(tabId) {
    if (tabId != null) {
      const s = sessions.get(Number(tabId));
      return s ? summarize(s) : { tabId: Number(tabId), active: false };
    }
    return { sessions: [...sessions.values()].map(summarize) };
  }

  return { start, status, stop: (tabId) => stopSession(Number(tabId), "stopped by agent"), stopAll };
}
