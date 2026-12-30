// server/watchers.mjs — Zero-Token Scheduled Page Watchers (Remora v3.0).
// Checks pages on a schedule using Rust perceptual dHash (visual) or SHA-256 text diffing.
// Burns 0 LLM tokens while unchanged; fires a compact diff notification only when content changes.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const sha256 = (s) => crypto.createHash("sha256").update(String(s || ""), "utf8").digest("hex").slice(0, 16);

function normalizeText(raw) {
  return String(raw || "")
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function diffLines(prevLines, nextLines, maxChanges = 12) {
  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
  const added = nextLines.filter((l) => !prevSet.has(l)).slice(0, maxChanges);
  const removed = prevLines.filter((l) => !nextSet.has(l)).slice(0, maxChanges);
  return { added, removed };
}

export function createWatcherEngine({ dir, getNative = () => ({ available: false }), log = () => {} }) {
  const filePath = path.join(dir, "watchers.json");
  let timer = null;

  function loadAll() {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return Array.isArray(data?.watchers) ? data.watchers : [];
    } catch {
      return [];
    }
  }

  function saveAll(watchers) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, watchers }, null, 2) + "\n", { mode: 0o600 });
  }

  function add({ id, name, url, intervalSec = 300, mode = "text", selector = null, prompt = null, notifyOnly = true }) {
    if (!url || !/^https?:\/\//i.test(String(url))) throw new Error("watch requires a valid http(s) url");
    const list = loadAll();
    const wid = String(id || name || `w-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);
    const existingIdx = list.findIndex((w) => w.id === wid);
    const entry = {
      id: wid,
      name: String(name || wid).slice(0, 64),
      url: String(url),
      intervalSec: Math.max(30, Math.min(86400, Number(intervalSec) || 300)),
      mode: mode === "visual" ? "visual" : "text",
      selector: selector ? String(selector) : null,
      prompt: prompt ? String(prompt).slice(0, 400) : null,
      notifyOnly: notifyOnly !== false,
      paused: false,
      createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : new Date().toISOString(),
      lastCheckedAt: null,
      lastChangedAt: null,
      lastHash: null,
      lastLines: null,
      checks: 0,
      changes: 0,
      tokensSaved: 0,
    };
    if (existingIdx >= 0) list[existingIdx] = { ...list[existingIdx], ...entry };
    else list.push(entry);
    saveAll(list);
    return entry;
  }

  function list() {
    return loadAll().map(({ lastLines, ...rest }) => rest);
  }

  function remove(id) {
    const before = loadAll();
    const after = before.filter((w) => w.id !== id);
    if (after.length === before.length) return { ok: false, error: `Watcher "${id}" not found` };
    saveAll(after);
    return { ok: true, id };
  }

  function setPaused(id, paused) {
    const all = loadAll();
    const w = all.find((x) => x.id === id);
    if (!w) return { ok: false, error: `Watcher "${id}" not found` };
    w.paused = !!paused;
    saveAll(all);
    return { ok: true, id, paused: w.paused };
  }

  // Evaluates one snapshot against the watcher's baseline at 0 LLM tokens.
  // `snapshot` is { text?: string, imageBase64?: string }.
  function evaluateSnapshot(id, snapshot) {
    const all = loadAll();
    const w = all.find((x) => x.id === id);
    if (!w) throw new Error(`Watcher "${id}" not found`);

    const now = new Date().toISOString();
    w.checks = (w.checks || 0) + 1;
    w.lastCheckedAt = now;

    let nextHash = null;
    let diff = null;
    let nextLines = null;

    if (w.mode === "visual" && snapshot?.imageBase64) {
      const nat = getNative();
      if (nat?.available && typeof nat.binding?.imageDhash === "function") {
        nextHash = nat.binding.imageDhash(snapshot.imageBase64);
      } else {
        nextHash = sha256(snapshot.imageBase64);
      }
      if (w.lastHash && w.lastHash !== nextHash) {
        diff = { kind: "visual", prevHash: w.lastHash, nextHash };
      }
    } else {
      nextLines = normalizeText(snapshot?.text || "");
      nextHash = sha256(nextLines.join("\n"));
      if (w.lastHash && w.lastHash !== nextHash) {
        diff = { kind: "text", ...diffLines(w.lastLines || [], nextLines) };
      }
    }

    const firstBaseline = !w.lastHash;
    const changed = !firstBaseline && w.lastHash !== nextHash;
    w.lastHash = nextHash;
    if (nextLines) w.lastLines = nextLines.slice(0, 250);
    if (changed) {
      w.changes = (w.changes || 0) + 1;
      w.lastChangedAt = now;
    } else if (!firstBaseline) {
      // Unchanged check saved a full ~1,500-token LLM page check
      w.tokensSaved = (w.tokensSaved || 0) + 1500;
    }
    saveAll(all);
    return {
      ok: true,
      id: w.id,
      url: w.url,
      mode: w.mode,
      baseline: firstBaseline,
      changed,
      hash: nextHash,
      diff,
      checks: w.checks,
      changes: w.changes,
      tokensSaved: w.tokensSaved,
    };
  }

  function startLoop(fetchSnapshot, onChange, tickMs = 15_000) {
    if (timer) return;
    const busy = new Set();
    timer = setInterval(async () => {
      const now = Date.now();
      for (const w of loadAll()) {
        if (w.paused || busy.has(w.id)) continue;
        const last = w.lastCheckedAt ? Date.parse(w.lastCheckedAt) : 0;
        if (now - last < (w.intervalSec || 300) * 1000) continue;
        busy.add(w.id);
        try {
          const snap = await fetchSnapshot(w);
          if (!snap) continue;
          const res = evaluateSnapshot(w.id, snap);
          if (res.changed) {
            log(`watcher "${w.id}" detected change on ${w.url}`);
            try { await onChange(w, res); } catch {}
          }
        } catch (e) {
          log(`watcher "${w.id}" check skipped:`, e.message);
        } finally {
          busy.delete(w.id);
        }
      }
    }, tickMs);
    timer.unref?.();
  }

  function stopLoop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { add, list, remove, setPaused, evaluateSnapshot, startLoop, stopLoop, filePath };
}
