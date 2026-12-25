// Value-free activity log for Remora's popup: records what kind of action ran, on which host,
// how long it took, and whether it succeeded — NEVER typed text, passwords, file paths, query strings,
// or response bodies. Capped at 200 entries in storage.session.
const MAX_ENTRIES = 200;

export function createActivityLog(api) {
  let entries = [];
  let dirty = false;
  let flushTimer = null;

  const loaded = (api.storage?.session?.get("activityLog").catch(() => null) ?? Promise.resolve(null))
    .then((c) => { if (Array.isArray(c?.activityLog)) entries = c.activityLog.slice(-MAX_ENTRIES); });

  function scheduleFlush() {
    if (flushTimer || !api.storage?.session) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!dirty) return;
      dirty = false;
      api.storage.session.set({ activityLog: entries }).catch(() => {});
    }, 300);
  }

  function hostOf(url) {
    try {
      const u = new URL(url || "");
      return /^https?:$/.test(u.protocol) ? u.host : u.protocol.replace(/:$/, "");
    } catch { return ""; }
  }

  function record({ tool, tabId = null, url = "", ms = 0, ok = true, note = "" }) {
    // Strip any accidental quoted text or query strings from notes to guarantee value-free hygiene.
    const safeNote = String(note || "").replace(/["'`][^"'`]*["'`]/g, "…").replace(/\?\S+/g, "").slice(0, 60);
    entries.push({
      ts: Date.now(),
      tool: String(tool || ""),
      tabId: tabId != null ? Number(tabId) : null,
      host: hostOf(url),
      ms: Math.max(0, Math.round(ms)),
      ok: !!ok,
      ...(safeNote ? { note: safeNote } : {}),
    });
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
    dirty = true;
    scheduleFlush();
  }

  async function list(limit = 40) {
    await loaded;
    return entries.slice(-Math.min(Math.max(Number(limit) || 40, 1), MAX_ENTRIES)).reverse();
  }

  async function clear() {
    await loaded;
    entries = [];
    dirty = false;
    await api.storage?.session?.remove("activityLog").catch(() => {});
    return { cleared: true };
  }

  return { record, list, clear };
}
