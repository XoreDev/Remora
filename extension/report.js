// Compact output for an AI agent's context window: one line per tab, hosts and paths instead of full
// URLs, and only what changed after an action. Plain functions, shared by the background script and
// the tests (which run them outside the browser).

// Relative times and clocks that tick on their own ("47s", "2m ago", "11:34 PM") aren't changes.
export const CLOCK = /^(\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)( ago)?|just now|now|ago|today|yesterday|\d{1,2}:\d{2}(\s?[ap]m)?|·)$/i;

// The same text with ticking parts masked: "omar · New Chat · 50s" equals "omar · New Chat · 51s".
const TICK = /\b\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)\b( ago)?|\bjust now\b|\b\d{1,2}:\d{2}(\s?[ap]m)?\b/gi;
export const tickless = (t) => t.replace(TICK, "#");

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
  const body = (l) => tickless(l.replace(/^\[\d+\] /, ""));
  const prev = new Map(before.lines.map((l) => [refOf(l), l]));
  const now = new Map(after.lines.map((l) => [refOf(l), l]));
  // Only what the user could see: off-screen rows of a long list re-rendering are noise.
  const offNow = new Set(after.offscreen || []), offBefore = new Set(before.offscreen || []);
  // Rows a list just moved around (virtualized lists reuse elements) aren't new content.
  const shownBefore = new Set(before.lines.map(body));
  const added = [], changed = [], removed = [];
  let reordered = 0;
  for (const [r, l] of now) {
    if (offNow.has(r)) continue;
    const p = prev.get(r);
    if (p !== undefined && body(p) === body(l)) continue; // only a timer ticked
    if (shownBefore.has(body(l))) { if (p !== undefined) reordered++; continue; }
    if (p === undefined) added.push(l); else changed.push(l);
  }
  const shownNow = new Set(after.lines.map(body));
  for (const [r, l] of prev) if (!now.has(r) && !offBefore.has(r) && !shownNow.has(body(l))) removed.push(l);
  if (after.title !== before.title) out.push(`title: ${clip(after.title, 80)}`);
  for (const d of after.dialogs) if (!before.dialogs.includes(d)) out.push(`+ ${d}`);
  out.push(...added.slice(0, 8).map((l) => "+ " + l));
  if (added.length > 8) out.push(`+ ${added.length - 8} more elements (read_page to list)`);
  out.push(...changed.slice(0, 6).map((l) => "~ " + l));
  if (changed.length > 6) out.push(`~ ${changed.length - 6} more changed`);
  if (removed.length) out.push(removed.length <= 3 ? removed.map((l) => "- " + l).join("\n") : `- ${removed.length} elements gone`);
  if (reordered) out.push(`~ ${reordered} items reordered`);
  const seen = new Set(before.texts.map(tickless)), inLines = [...added, ...changed].join("\n");
  let budget = 280;
  for (const t of after.texts) {
    if (seen.has(tickless(t)) || CLOCK.test(t) || inLines.includes(t) || budget <= 0) continue;
    out.push(`+ "${clip(t, Math.min(120, budget))}"`);
    budget -= t.length;
  }
  if (after.focus && after.focus !== before.focus) out.push(`focus: ${after.focus}`);
  if (Math.abs(after.scrollY - before.scrollY) > 4) out.push(`scrolled to ${after.scrollY}/${after.height}`);
  if (!out.length) return "\nno visible change";
  // Hard cap so one busy page can't flood the context (tightened to 650 chars for minimal token use).
  let text = "", n = 0;
  for (const line of out) {
    if (text.length + line.length > 650) break;
    text += "\n" + line;
    n++;
  }
  return n < out.length ? `${text}\n…${out.length - n} more changes (read_page to see the page)` : text;
}
