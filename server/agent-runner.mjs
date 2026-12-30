// server/agent-runner.mjs — Cross-platform Local Agent CLI & Ollama Runner for Remora Side Panel.
// Auto-detects installed local coding agent CLIs (claude, codex, agy, cursor, gemini, opencode)
// plus local Ollama / OpenAI-compatible endpoints. Zero cloud relay, zero extra subscriptions.
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const IS_WIN = process.platform === "win32";

const CLI_DEFS = [
  {
    id: "claude",
    label: "Claude Code",
    bin: "claude",
    buildArgs: (prompt) => ["-p", prompt, "--output-format", "text"],
  },
  {
    id: "codex",
    label: "OpenAI Codex CLI",
    bin: "codex",
    buildArgs: (prompt) => ["exec", prompt],
  },
  {
    id: "agy",
    label: "Antigravity CLI",
    bin: "agy",
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "cursor",
    label: "Cursor Agent",
    bin: "cursor-agent",
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    bin: "gemini",
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "opencode",
    label: "OpenCode",
    bin: "opencode",
    buildArgs: (prompt) => ["run", prompt],
  },
];

async function findBinary(bin) {
  try {
    const cmd = IS_WIN ? "where.exe" : "which";
    const { stdout } = await execFileAsync(cmd, [bin], { timeout: 2500, windowsHide: true });
    const first = String(stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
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

export function createAgentRunner({ log = () => {} } = {}) {
  const active = new Map(); // runId -> { child?, abort?, startedAt, agent }
  let cachedAgents = null;
  let cachedAt = 0;

  async function detectAgents(force = false) {
    if (!force && cachedAgents && Date.now() - cachedAt < 30_000) return cachedAgents;
    const found = await Promise.all(
      CLI_DEFS.map(async (def) => {
        const resolved = await findBinary(def.bin);
        return { id: def.id, label: def.label, bin: def.bin, available: !!resolved, path: resolved };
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
      },
    ];
    cachedAgents = list;
    cachedAt = Date.now();
    return list;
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

  function stop(runId) {
    const entry = active.get(runId);
    if (!entry) return false;
    entry.aborted = true;
    try { entry.abort?.abort(); } catch {}
    if (entry.child) killTree(entry.child);
    active.delete(runId);
    return true;
  }

  function stopAll(reason = "Paused by user") {
    let count = 0;
    for (const [id, entry] of [...active.entries()]) {
      entry.aborted = true;
      try { entry.onEvent?.({ type: "status", runId: id, text: reason }); } catch {}
      try { entry.abort?.abort(); } catch {}
      if (entry.child) killTree(entry.child);
      active.delete(id);
      count++;
    }
    return count;
  }

  async function run({ runId, agent = "auto", model = "", prompt, pageContext = "", pickedElement = null, onEvent = () => {} }) {
    const id = runId || `run-${Date.now().toString(36)}`;
    const agents = await detectAgents();
    let chosen = agent === "auto" ? agents.find((a) => a.available) : agents.find((a) => a.id === agent);
    if (!chosen || !chosen.available) {
      const avail = agents.filter((a) => a.available).map((a) => a.id).join(", ") || "none";
      const err = `Agent "${agent}" is not installed on PATH (available: ${avail}). Install Claude Code, Codex, Antigravity CLI, Gemini CLI, or Ollama.`;
      onEvent({ type: "error", runId: id, error: err });
      return { ok: false, runId: id, error: err };
    }

    const fullPrompt = [
      "You are running inside Remora Side Panel on the user's local browser.",
      pageContext ? `Current tab context:\n${pageContext}` : "",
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

    // Local Agent CLI path (claude / codex / agy / cursor / gemini / opencode)
    const def = CLI_DEFS.find((d) => d.id === chosen.id);
    const args = def.buildArgs(fullPrompt);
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
      child.stderr.on("data", (chunk) => {
        errBuf += chunk.toString("utf8");
      });
      child.on("error", (e) => {
        active.delete(id);
        onEvent({ type: "error", runId: id, error: e.message });
        resolve({ ok: false, runId: id, error: e.message });
      });
      child.on("close", (code) => {
        active.delete(id);
        if (slot.aborted) {
          onEvent({ type: "done", runId: id, text: out || "(stopped)" });
          resolve({ ok: true, runId: id, aborted: true, text: out });
          return;
        }
        if (code !== 0 && !out.trim()) {
          const msg = errBuf.trim().slice(0, 400) || `${chosen.label} exited with code ${code}`;
          onEvent({ type: "error", runId: id, error: msg });
          resolve({ ok: false, runId: id, error: msg });
          return;
        }
        onEvent({ type: "done", runId: id, text: out.trim() });
        resolve({ ok: true, runId: id, text: out.trim() });
      });
    });
  }

  return {
    detectAgents,
    run,
    stop,
    stopAll,
    activeCount: () => active.size,
  };
}
