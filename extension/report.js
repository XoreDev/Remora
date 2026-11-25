// Compact output for an AI agent's context window: one line per tab, hosts and paths instead of full
// URLs, and only what changed after an action. Plain functions, shared by the background script and
// the tests (which run them outside the browser).

export const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

export function shortUrl(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return clip(u, 80);
    let s = x.host + x.pathname;
    if (x.search) s += x.search.length <= 24 ? x.search : "?…";
    return clip(s, 90);
  } catch { return clip(u, 80); }
}

export const tabLine = (t) => `${t.active ? "*" : " "}${t.id} ${clip(t.title || "(untitled)", 50)} | ${shortUrl(t.url || t.pendingUrl || "")}` +
  (t.status === "loading" ? " (loading)" : "");

// What an action changed, from two snapshotPage({ mode: "state" }) results: new or changed elements with
// refs, new text such as toasts and errors, navigation, new tabs, focus. Lets the agent check a result
// without a screenshot.
export function describeChanges(before, after, newTabs = []) {
  const out = newTabs.map((t) => `opened new tab ${t.id} ${shortUrl(t.pendingUrl || t.url || "")}`);
  if (!after) return out.length ? "\n" + out.join("\n") : "";
  if (!before || after.url !== before.url) {
    out.push(`now at: ${clip(after.title, 60)} | ${shortUrl(after.url)} (${after.total} interactive elements; read_page to list)`);
    return "\n" + out.join("\n");
  }
  const refOf = (l) => l.match(/^\[(\d+)\]/)?.[1];
  const prev = new Map(before.lines.map((l) => [refOf(l), l]));
  const now = new Map(after.lines.map((l) => [refOf(l), l]));
  const added = [], changed = [], removed = [];
  for (const [r, l] of now) { const p = prev.get(r); if (p === undefined) added.push(l); else if (p !== l) changed.push(l); }
  for (const [r, l] of prev) if (!now.has(r)) removed.push(l);
  if (after.title !== before.title) out.push(`title: ${clip(after.title, 80)}`);
  for (const d of after.dialogs) if (!before.dialogs.includes(d)) out.push(`+ ${d}`);
  out.push(...added.slice(0, 8).map((l) => "+ " + l));
  if (added.length > 8) out.push(`+ ${added.length - 8} more elements (read_page to list)`);
  out.push(...changed.slice(0, 6).map((l) => "~ " + l));
  if (changed.length > 6) out.push(`~ ${changed.length - 6} more changed`);
  if (removed.length) out.push(removed.length <= 3 ? removed.map((l) => "- " + l).join("\n") : `- ${removed.length} elements gone`);
  const seen = new Set(before.texts), inLines = [...added, ...changed].join("\n");
  let budget = 400;
  for (const t of after.texts) {
    if (seen.has(t) || inLines.includes(t) || budget <= 0) continue;
    out.push(`+ "${clip(t, Math.min(140, budget))}"`);
    budget -= t.length;
  }
  if (after.focus && after.focus !== before.focus) out.push(`focus: ${after.focus}`);
  if (Math.abs(after.scrollY - before.scrollY) > 4) out.push(`scrolled to ${after.scrollY}/${after.height}`);
  return "\n" + (out.length ? out.join("\n") : "no visible change");
}
