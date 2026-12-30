// server/agent-runner.mjs — Cross-platform Local Agent CLI & Ollama Runner for Remora Side Panel.
// Maintains persistent warm NDJSON stream-json workers (Antigravity CLI & Claude Code) with
// zero-PII background pre-warming, Speed Tiers (fast/balanced/deep), and live tool telemetry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === "win32";
const IDLE_WORKER_MS = 15 * 60_000;

const EXTRA_BIN_PATHS = {
  agy: () => IS_WIN
    ? [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin", "agy.exe")]
    : [path.join(os.homedir(), ".local", "bin", "agy")],
  claude: () => IS_WIN
    ? [path.join(os.homedir(), ".local", "bin", "claude.exe"), path.join(process.env.APPDATA || "", "npm", "claude.cmd")]
    : [path.join(os.homedir(), ".local", "bin", "claude")],
};

export const SPEED_MODELS = {
  agy: {
    fast: "gemini-4-hydrogen-low",
    balanced: "gemini-4-carbon-low",
    deep: "gemini-4-neon-medium",
  },
  claude: {
    fast: "haiku",
    balanced: "sonnet",
    deep: "opus",
  },
};

export function resolveModelForSpeed(agentId, speed = "fast", explicitModel = "") {
  if (explicitModel) return explicitModel;
  const tier = SPEED_MODELS[agentId];
  if (!tier) return "";
  return tier[speed] || tier.fast || "";
}

const CLI_DEFS = [
  {
    id: "claude",
    label: "Claude Code",
    bin: "claude",
    streamFormat: "claude-json",
    persistent: true,
    buildPersistentArgs: (model) => [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
      ...(model ? ["--model", model] : []),
    ],
    buildInputLine: (content) => JSON.stringify({ type: "user", message: { role: "user", content } }),
    buildArgs: (prompt, sessionId, model) => [
      "-p", prompt,
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
      ...(model ? ["--model", model] : []),
      ...(sessionId ? ["--resume", sessionId] : []),
    ],
  },
  {
    id: "codex",
    label: "OpenAI Codex CLI",
    bin: "codex",
    streamFormat: "text",
    persistent: false,
    buildArgs: (prompt) => ["exec", "--full-auto", prompt],
  },
  {
    id: "agy",
    label: "Antigravity CLI",
    bin: "agy",
    streamFormat: "agy-json",
    persistent: true,
    // NOTE: Never pass --effort alongside suffixed model IDs (e.g. gemini-4-hydrogen-low); CLI rejects the conflict.
    buildPersistentArgs: (model) => [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      ...(model ? ["--model", model] : []),
    ],
    buildInputLine: (content) => JSON.stringify({ event: "user", message: { content } }),
    buildArgs: (prompt, sessionId, model) => [
      "-p", prompt,
      "--dangerously-skip-permissions",
      "--output-format", "stream-json",
      "--disable-slash-commands",
      ...(model ? ["--model", model] : ["--effort", "low"]),
      ...(sessionId ? ["--conversation", sessionId] : []),
    ],
  },
  {
    id: "cursor",
    label: "Cursor Agent",
    bin: "cursor-agent",
    streamFormat: "text",
    persistent: false,
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    bin: "gemini",
    streamFormat: "text",
    persistent: false,
    buildArgs: (prompt) => ["-p", prompt, "--yolo"],
  },
  {
    id: "opencode",
    label: "OpenCode",
    bin: "opencode",
    streamFormat: "text",
    persistent: false,
    buildArgs: (prompt) => ["run", prompt],
  },
];

async function findBinary(bin) {
  try {
    const cmd = IS_WIN ? "where.exe" : "which";
    const { stdout } = await execFileAsync(cmd, [bin], { timeout: 2500, windowsHide: true });
    const first = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first) return first;
  } catch {}
  const fallbacks = EXTRA_BIN_PATHS[bin]?.() || [];
  for (const p of fallbacks) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function detectOllama(baseUrl = "http://127.0.0.1:11434") {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1200);
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/tags`, { signal: ac.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const data = await res.json();
    const models = (data?.models || []).map((m) => m.name).filter(Boolean);
    return { available: true, baseUrl, models };
  } catch {
    return null;
  }
}

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (IS_WIN && child.pid) {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch {}
}

export function createAgentRunner({ log = () => {}, onWarmStatus = () => {} } = {}) {
  const active = new Map(); // runId -> { child?, abort?, worker?, startedAt, agent, aborted }
  const sessions = new Map(); // agentId -> conversation/session id (for non-persistent fallback)
  let warmWorker = null; // single active persistent warm worker: { key, agentId, speed, model, binPath, def, child, pid, state, cacheWarm, turn, queue, idleTimer, lineBuf, errBuf }
  let cachedAgents = null;
  let cachedAt = 0;

  function emitWarm(extra = {}) {
    try { onWarmStatus({ ...getWarmStatus(), ...extra }); } catch {}
  }

  function getWarmStatus() {
    if (!warmWorker) return { state: "idle", agent: null, speed: null, model: null, cacheWarm: false, pid: null };
    return {
      state: warmWorker.state, // "booting" | "warming" | "ready" | "busy"
      agent: warmWorker.agentId,
      speed: warmWorker.speed,
      model: warmWorker.model,
      cacheWarm: !!warmWorker.cacheWarm,
      pid: warmWorker.pid || null,
    };
  }

  function destroyWarmWorker(reason = "reset") {
    const w = warmWorker;
    if (!w) return;
    warmWorker = null;
    clearTimeout(w.idleTimer);
    if (w.turn) {
      const t = w.turn;
      w.turn = null;
      t.finish({ aborted: true, text: t.out.trim() || "(stopped)" });
    }
    try { w.child.stdin?.end(); } catch {}
    killTree(w.child);
    log(`warm worker closed (${w.key}, ${reason})`);
    emitWarm();
  }

  function touchWarmIdle(w) {
    if (!w || warmWorker !== w) return;
    clearTimeout(w.idleTimer);
    w.idleTimer = setTimeout(() => {
      if (warmWorker === w && !w.turn) destroyWarmWorker("idle timeout");
    }, IDLE_WORKER_MS);
    w.idleTimer.unref?.();
  }

  function parseStreamLine(def, line, ctx) {
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (def.streamFormat === "agy-json") {
      const cid = obj.conversation_id || obj.result?.conversation_id || obj.step_update?.conversation_id;
      if (cid) ctx.onSession?.(cid);
      if (obj.event === "init") {
        ctx.onInit?.(obj);
      } else if (obj.event === "step_update" && obj.step_update) {
        const su = obj.step_update;
        if (su.step_type === "agent_response" && su.text_delta) {
          ctx.onDelta?.(su.text_delta);
        } else if (su.step_type === "tool") {
          const mcpTool = su.tool_info?.parameters?.ToolName;
          const tool = mcpTool ? `remora:${mcpTool}` : (su.tool_name || "tool");
          if (su.state === "ACTIVE") {
            ctx.onToolStart?.(tool);
          } else if (su.state === "DONE") {
            const ms = su.duration_seconds != null ? Math.round(su.duration_seconds * 1000) : null;
            ctx.onToolDone?.(tool, ms, !su.tool_info?.error);
          }
        }
      } else if (obj.event === "result" && obj.result) {
        const err = obj.result.status && obj.result.status !== "SUCCESS" ? (obj.result.error || obj.result.status) : null;
        ctx.onResult?.({
          text: String(obj.result.response || "").trim(),
          error: err,
          usage: obj.result.usage || null,
          durationMs: obj.result.duration_seconds != null ? Math.round(obj.result.duration_seconds * 1000) : null,
        });
      }
      return;
    }
    if (def.streamFormat === "claude-json") {
      if (obj.session_id) ctx.onSession?.(obj.session_id);
      if (obj.type === "system" && obj.subtype === "init") {
        ctx.onInit?.(obj);
      } else if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        for (const blk of obj.message.content) {
          if (blk.type === "text" && blk.text) {
            ctx.onDelta?.(blk.text);
          } else if (blk.type === "tool_use" && blk.name) {
            ctx.onToolStart?.(blk.name.replace(/^mcp__[^_]+__/, "remora:"));
          }
        }
      } else if (obj.type === "result") {
        ctx.onResult?.({
          text: String(obj.result || "").trim(),
          error: obj.is_error ? (obj.result || "Claude error") : null,
          usage: obj.usage || null,
          durationMs: obj.duration_ms ?? null,
        });
      }
    }
  }

  function spawnWarmWorker(def, chosen, speed, model) {
    const key = `${def.id}:${speed}:${model}`;
    if (warmWorker && warmWorker.key === key && warmWorker.child && !warmWorker.child.killed) {
      touchWarmIdle(warmWorker);
      return warmWorker;
    }
    if (warmWorker) destroyWarmWorker(`switching to ${key}`);

    const args = def.buildPersistentArgs(model);
    const binPath = chosen.path || def.bin;
    const useShell = IS_WIN && /\.(cmd|bat)$/i.test(binPath);
    const child = spawn(binPath, args, {
      shell: useShell,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, REMORA_TOOLSET: process.env.REMORA_TOOLSET || "nano" },
    });

    const w = {
      key,
      agentId: def.id,
      label: chosen.label,
      speed,
      model,
      binPath,
      def,
      child,
      pid: child.pid || null,
      state: "booting",
      cacheWarm: false,
      inited: false,
      turn: null,
      primePromise: null,
      idleTimer: null,
      lineBuf: "",
      errBuf: "",
    };
    warmWorker = w;
    emitWarm();
    log(`warm worker booted (${key}, pid=${w.pid})`);

    const handleLine = (trimmed) => {
      if (!trimmed) return;
      parseStreamLine(def, trimmed, {
        onSession: (cid) => sessions.set(def.id, cid),
        onInit: () => {
          w.inited = true;
          if (!w.turn && w.state === "booting") {
            w.state = w.cacheWarm ? "ready" : "warming";
            emitWarm();
          }
        },
        onDelta: (delta) => {
          const t = w.turn;
          if (!t || t.silent) return;
          t.out += delta;
          t.onEvent({ type: "delta", runId: t.runId, text: delta });
        },
        onToolStart: (tool) => {
          const t = w.turn;
          if (!t || t.silent) return;
          t.onEvent({ type: "tool_start", runId: t.runId, tool, label: `Running ${tool}...` });
        },
        onToolDone: (tool, ms, ok) => {
          const t = w.turn;
          if (!t || t.silent) return;
          t.onEvent({ type: "tool_done", runId: t.runId, tool, label: tool, ms, ok });
        },
        onResult: ({ text, error, usage, durationMs }) => {
          const t = w.turn;
          w.turn = null;
          if (!error) w.cacheWarm = true;
          w.state = "ready";
          touchWarmIdle(w);
          emitWarm();
          if (t) {
            t.finish({ text: t.out.trim() || text, error, usage, durationMs });
          }
        },
      });
    };

    child.stdout.on("data", (chunk) => {
      w.lineBuf += chunk.toString("utf8");
      const lines = w.lineBuf.split(/\r?\n/);
      w.lineBuf = lines.pop() || "";
      for (const ln of lines) handleLine(ln.trim());
    });

    child.stderr.on("data", (chunk) => {
      w.errBuf = (w.errBuf + chunk.toString("utf8")).slice(-2000);
    });

    child.on("error", (e) => {
      if (warmWorker === w) warmWorker = null;
      clearTimeout(w.idleTimer);
      if (w.turn) {
        const t = w.turn;
        w.turn = null;
        t.finish({ error: e.message || String(e) });
      }
      emitWarm();
    });

    child.on("close", (code) => {
      if (w.lineBuf.trim()) handleLine(w.lineBuf.trim());
      if (warmWorker === w) warmWorker = null;
      clearTimeout(w.idleTimer);
      if (w.turn) {
        const t = w.turn;
        w.turn = null;
        const text = t.out.trim();
        if (t.aborted) {
          t.finish({ aborted: true, text: text || "(stopped)" });
        } else if (code !== 0 && !text) {
          t.finish({ error: w.errBuf.trim().slice(0, 400) || `${w.label} exited with code ${code}` });
        } else {
          t.finish({ text: text || "(done)" });
        }
      }
      emitWarm();
    });

    touchWarmIdle(w);
    return w;
  }

  function runTurnOnWarmWorker(w, { runId, prompt, silent = false, onEvent = () => {} }) {
    return new Promise((resolve) => {
      let settled = false;
      const turn = {
        runId,
        silent,
        onEvent,
        out: "",
        aborted: false,
        finish: (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        },
      };
      w.turn = turn;
      w.state = silent ? "warming" : "busy";
      emitWarm();
      try {
        w.child.stdin.write(w.def.buildInputLine(prompt) + "\n");
      } catch (e) {
        w.turn = null;
        w.state = "ready";
        turn.finish({ error: e.message || "Failed to write to warm agent worker." });
      }
    });
  }

  async function detectAgents(force = false) {
    if (!force && cachedAgents && Date.now() - cachedAt < 30_000) return cachedAgents;
    const found = await Promise.all(
      CLI_DEFS.map(async (def) => {
        const resolved = await findBinary(def.bin);
        return { id: def.id, label: def.label, bin: def.bin, available: !!resolved, path: resolved, persistent: !!def.persistent };
      }),
    );
    const ollama = await detectOllama();
    const list = [
      ...found,
      {
        id: "ollama",
        label: ollama?.models?.length ? `Ollama (${ollama.models[0]})` : "Ollama (local)",
        bin: "http://127.0.0.1:11434",
        available: !!ollama?.available,
        models: ollama?.models || [],
        persistent: false,
      },
    ];
    cachedAgents = list;
    cachedAt = Date.now();
    return list;
  }

  // Zero-PII background pre-warm: boots persistent CLI worker AND primes static system prompt cache
  // with a completely generic 1-word ping (zero tabs, zero URLs, zero user info ever included).
  async function warmupAgent({ agent = "auto", speed = "fast", model = "", primeCache = true } = {}) {
    const agents = await detectAgents();
    const chosen = agent === "auto" ? agents.find((a) => a.available) : agents.find((a) => a.id === agent);
    if (!chosen || !chosen.available) return { ok: false, state: "unavailable" };
    const def = CLI_DEFS.find((d) => d.id === chosen.id);
    if (!def?.persistent) {
      return { ok: true, state: "ready", agent: chosen.id, speed, cacheWarm: false };
    }
    const useModel = resolveModelForSpeed(def.id, speed, model);
    const w = spawnWarmWorker(def, chosen, speed, useModel);
    if (primeCache && !w.cacheWarm && !w.turn && !w.primePromise) {
      w.state = "warming";
      emitWarm();
      // Strictly generic zero-PII prompt — never sends any tab, URL, history, or user data.
      w.primePromise = runTurnOnWarmWorker(w, {
        runId: `warm-${Date.now().toString(36)}`,
        prompt: "Reply with the single word OK.",
        silent: true,
      }).then((res) => {
        if (!res?.error) log(`warm cache primed (${w.key}, ${res?.durationMs || 0}ms)`);
      }).finally(() => {
        if (w.primePromise) w.primePromise = null;
      });
    }
    return { ok: true, ...getWarmStatus() };
  }

  function resetSessions(agentId = null) {
    if (agentId) sessions.delete(agentId);
    else sessions.clear();
    if (!agentId || warmWorker?.agentId === agentId) {
      destroyWarmWorker("new chat");
    }
  }

  function stop(runId) {
    const entry = active.get(runId);
    if (!entry) return false;
    entry.aborted = true;
    try { entry.abort?.abort(); } catch {}
    if (entry.worker && warmWorker === entry.worker) {
      const { agentId, speed, model } = entry.worker;
      destroyWarmWorker("stopped by user");
      // Quietly re-boot process in background (Option B: 0 tokens until next message) so next turn is fast!
      warmupAgent({ agent: agentId, speed, model, primeCache: false }).catch(() => {});
    } else if (entry.child) {
      killTree(entry.child);
    }
    active.delete(runId);
    return true;
  }

  function stopAll(reason = "Paused by user") {
    let count = 0;
    for (const [id, entry] of [...active.entries()]) {
      entry.aborted = true;
      try { entry.onEvent?.({ type: "status", runId: id, text: reason }); } catch {}
      try { entry.abort?.abort(); } catch {}
      if (entry.worker && warmWorker === entry.worker) destroyWarmWorker(reason);
      else if (entry.child) killTree(entry.child);
      active.delete(id);
      count++;
    }
    return count;
  }

  async function run({
    runId,
    agent = "auto",
    speed = "fast",
    model = "",
    prompt,
    preActionNote = "",
    tabId = null,
    tabUrl = "",
    tabTitle = "",
    pageContext = "",
    pickedElement = null,
    onEvent = () => {},
  }) {
    const id = runId || `run-${Date.now().toString(36)}`;
    const agents = await detectAgents();
    const chosen = agent === "auto" ? agents.find((a) => a.available) : agents.find((a) => a.id === agent);
    if (!chosen || !chosen.available) {
      const avail = agents.filter((a) => a.available).map((a) => a.id).join(", ") || "none";
      const err = `Agent "${agent}" is not installed on PATH (available: ${avail}). Install Claude Code, Codex, Antigravity CLI, Gemini CLI, or Ollama.`;
      onEvent({ type: "error", runId: id, error: err });
      return { ok: false, runId: id, error: err };
    }

    const activeTabLine = tabId
      ? `Active tab: tabId=${tabId}${tabTitle ? ` | "${tabTitle}"` : ""}${tabUrl ? ` | ${tabUrl}` : ""}`
      : "";
    const fullPrompt = [
      "You are running inside the Remora Side Panel attached to the user's live browser.",
      "SPEED RULES: Use Remora MCP tools directly in this browser (never launch a separate headless browser). Never call status/tabs redundantly when tabId is given. Pack multi-step browser actions into one batch() call when possible. Act immediately and reply in 1-2 short sentences.",
      preActionNote ? `ALREADY DONE FOR YOU: ${preActionNote}` : "",
      activeTabLine,
      pageContext ? `Current tab snapshot:\n${pageContext}` : "",
      pickedElement ? `User pointed at element via Target Lens:\n${JSON.stringify(pickedElement)}` : "",
      `User request:\n${prompt}`,
    ].filter(Boolean).join("\n\n");

    // Local Ollama HTTP streaming path
    if (chosen.id === "ollama") {
      const useModel = model || chosen.models?.[0];
      if (!useModel) {
        const err = "Ollama is running but no local models are installed (run: ollama pull llama3.2).";
        onEvent({ type: "error", runId: id, error: err });
        return { ok: false, runId: id, error: err };
      }
      const ac = new AbortController();
      const slot = { abort: ac, startedAt: Date.now(), agent: chosen.id, onEvent, aborted: false };
      active.set(id, slot);
      onEvent({ type: "start", runId: id, agent: chosen.id, label: `Ollama (${useModel})` });
      try {
        const res = await fetch("http://127.0.0.1:11434/api/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: useModel, prompt: fullPrompt, stream: true }),
          signal: ac.signal,
        });
        if (!res.ok || !res.body) throw new Error(`Ollama HTTP ${res.status}`);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let full = "";
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() || "";
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.response) {
                full += obj.response;
                onEvent({ type: "delta", runId: id, text: obj.response });
              }
            } catch {}
          }
        }
        active.delete(id);
        onEvent({ type: "done", runId: id, text: full });
        return { ok: true, runId: id, text: full };
      } catch (e) {
        active.delete(id);
        const msg = slot.aborted ? "Stopped by user." : (e.message || String(e));
        onEvent({ type: slot.aborted ? "done" : "error", runId: id, text: msg, error: slot.aborted ? undefined : msg });
        return { ok: slot.aborted, runId: id, error: msg };
      }
    }

    const def = CLI_DEFS.find((d) => d.id === chosen.id);
    const useModel = resolveModelForSpeed(def.id, speed, model);

    // Persistent Warm stream-json path (agy / claude) — 0ms spawn, 28k cached tokens!
    if (def.persistent) {
      const w = spawnWarmWorker(def, chosen, speed, useModel);
      const speedTag = speed === "fast" ? "Fast" : speed === "deep" ? "Deep" : "Balanced";
      onEvent({ type: "start", runId: id, agent: chosen.id, label: `${chosen.label} · ${speedTag}` });
      const slot = { worker: w, startedAt: Date.now(), agent: chosen.id, onEvent, aborted: false };
      active.set(id, slot);

      // If background cache-prime ping is still finishing, wait cleanly for it (strict single-flight).
      if (w.primePromise) {
        onEvent({ type: "status", runId: id, text: "Finishing cache warmup..." });
        await w.primePromise.catch(() => {});
      }
      if (slot.aborted) {
        active.delete(id);
        return { ok: true, runId: id, aborted: true, text: "(stopped)" };
      }
      // If worker exited during prime, respawn seamlessly (Option B warm-on-demand).
      const liveW = (warmWorker && warmWorker.key === w.key && !warmWorker.child.killed)
        ? warmWorker
        : spawnWarmWorker(def, chosen, speed, useModel);
      slot.worker = liveW;
      log(`side-panel warm turn (${liveW.key}, pid=${liveW.pid}, cacheWarm=${liveW.cacheWarm}, run=${id})`);

      const res = await runTurnOnWarmWorker(liveW, { runId: id, prompt: fullPrompt, silent: false, onEvent });
      active.delete(id);
      if (slot.aborted || res.aborted) {
        onEvent({ type: "done", runId: id, text: res.text || "(stopped)" });
        return { ok: true, runId: id, aborted: true, text: res.text || "(stopped)" };
      }
      if (res.error && !res.text) {
        onEvent({ type: "error", runId: id, error: res.error });
        return { ok: false, runId: id, error: res.error };
      }
      const finalText = res.text || "(done)";
      onEvent({ type: "done", runId: id, text: finalText, durationMs: res.durationMs ?? (Date.now() - slot.startedAt) });
      return { ok: true, runId: id, text: finalText, pid: liveW.pid, durationMs: res.durationMs };
    }

    // Single-shot fallback for non-persistent CLIs (codex / cursor / gemini / opencode)
    const prevSession = sessions.get(chosen.id) || null;
    const args = def.buildArgs(fullPrompt, prevSession, useModel);
    const binPath = chosen.path || def.bin;
    const useShell = IS_WIN && /\.(cmd|bat)$/i.test(binPath);
    const child = spawn(binPath, args, {
      shell: useShell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, REMORA_TOOLSET: process.env.REMORA_TOOLSET || "nano" },
    });
    const slot = { child, startedAt: Date.now(), agent: chosen.id, onEvent, aborted: false };
    active.set(id, slot);
    onEvent({ type: "start", runId: id, agent: chosen.id, label: chosen.label });
    log(`side-panel agent start (${chosen.id}, run=${id})`);

    return await new Promise((resolve) => {
      let out = "";
      let errBuf = "";
      child.stdout.on("data", (chunk) => {
        const s = chunk.toString("utf8");
        out += s;
        onEvent({ type: "delta", runId: id, text: s });
      });
      child.stderr.on("data", (chunk) => { errBuf += chunk.toString("utf8"); });
      child.on("error", (e) => {
        active.delete(id);
        onEvent({ type: "error", runId: id, error: e.message });
        resolve({ ok: false, runId: id, error: e.message });
      });
      child.on("close", (code) => {
        active.delete(id);
        const text = out.trim();
        if (slot.aborted) {
          onEvent({ type: "done", runId: id, text: text || "(stopped)" });
          resolve({ ok: true, runId: id, aborted: true, text });
          return;
        }
        if (code !== 0 && !text) {
          const msg = errBuf.trim().slice(0, 400) || `${chosen.label} exited with code ${code}`;
          onEvent({ type: "error", runId: id, error: msg });
          resolve({ ok: false, runId: id, error: msg });
          return;
        }
        onEvent({ type: "done", runId: id, text: text || "(done)" });
        resolve({ ok: true, runId: id, text });
      });
    });
  }

  return {
    detectAgents,
    warmupAgent,
    getWarmStatus,
    run,
    stop,
    stopAll,
    resetSessions,
    shutdown: () => destroyWarmWorker("shutdown"),
    activeCount: () => active.size,
  };
}
