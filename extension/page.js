// Functions injected into pages with chrome.scripting.executeScript.
// Each must be self-contained (no closures over module scope).
//
// Output is written for an AI agent's context window: one short line per element, refs as [12],
// same-origin links as paths, and by default only what's in the viewport.

// opts: { filter: "interactive"|"all", query, maxChars, scope: "viewport"|"page", mode: "text"|"state"|"diff" }
// mode "state" returns data for change reports; "diff" returns only lines changed since the last read_page.
export function snapshotPage(opts) {
  const { filter = "interactive", query = null, maxChars = 12000, scope = "viewport", mode = "text", within = null } = opts || {};
  // The panel around an element (the chat pane around a message box): the highest ancestor that is
  // still narrower than most of the window. Replies to what's typed there show up inside it.
  const paneOf = (ref) => {
    const el = ref != null && document.querySelector(`[data-remora-ref="${ref}"]`);
    if (!el) return document.body || document.documentElement;
    let pane = null;
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      const r = e.getBoundingClientRect();
      if (r.width < innerWidth * 0.85 && r.height > innerHeight * 0.4) pane = e;
      else if (pane) break;
    }
    return pane || document.body || document.documentElement;
  };
  const region = paneOf(within);
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],' +
    '[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const CONTENT = "h1,h2,h3,h4,h5,h6,p,li,td,th,label,img[alt],figcaption,blockquote,pre";
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0";
  };
  const vw = innerWidth, vh = innerHeight;
  const inView = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw; };
  const roleOf = (el) => {
    const r = el.getAttribute("role");
    if (r) return r;
    const t = el.tagName;
    if (t === "INPUT") {
      const ty = (el.type || "text").toLowerCase();
      if (["submit", "reset", "button", "image"].includes(ty)) return "button";
      if (["checkbox", "radio", "range", "file", "color", "date"].includes(ty)) return ty;
      return "textbox";
    }
    return { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", SUMMARY: "button", IMG: "img" }[t] ||
      (/^H[1-6]$/.test(t) ? "heading" : t.toLowerCase());
  };
  const nameOf = (el) => clean(
    el.getAttribute("aria-label") ||
    (el.getAttribute("aria-labelledby") && document.getElementById(el.getAttribute("aria-labelledby"))?.innerText) ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) || ""
  ).slice(0, 100);
  // Same-origin links as a path; long query strings dropped (they're rarely what the agent needs).
  const shortHref = (h) => {
    try {
      const u = new URL(h, location.href);
      if (!/^https?:$/.test(u.protocol)) return h.slice(0, 60);
      let s = u.origin === location.origin ? u.pathname : u.host + u.pathname;
      if (u.search) s += u.search.length <= 24 ? u.search : "?…";
      return s.length > 80 ? s.slice(0, 79) + "…" : s;
    } catch { return h.slice(0, 60); }
  };

  // Fields whose value must never leave the page in a read: passwords, one-time codes and payment
  // details (autocomplete tokens, which can be a list such as "section-pay billing cc-number"). Decided
  // from the element's current type on every read, before the line is built, so search, the diff
  // cache and change reports never see the value. Their label, role, ref and state stay.
  const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  const sensitive = (el) => (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password") ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
      (el.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)));
  const bares = {};
  let next = window.__remoraNextRef || 1;
  const inter = new Set(document.querySelectorAll(INTERACTIVE));
  const all = filter === "all" ? document.querySelectorAll(INTERACTIVE + "," + CONTENT) : inter;
  const nodes = within != null ? [...all].filter((el) => region.contains(el)) : all;
  const q = query ? query.toLowerCase() : null;
  const lines = [], seenLines = new Set(), offscreen = [];
  let size = 0, truncated = false, outside = 0, moreMatches = 0;
  // What each ref looked like when the agent last saw it, so an action can tell if a site reused the
  // element for something else (virtualized lists do) and follow the original instead.
  const sigs = window.__remoraSigs || (window.__remoraSigs = {});
  const usedRefs = new Set();

  for (const el of nodes) {
    if (!visible(el)) continue;
    // find and change tracking look at the whole page / viewport respectively.
    if (scope === "viewport" && !q && !inView(el)) { if (inter.has(el)) outside++; continue; }
    let line, bare = null; // bare: the line without the field's value (kept for the diff cache)
    if (inter.has(el)) {
      // Sites that clone elements copy our attribute too; each element must have its own ref.
      if (!el.dataset.remoraRef || usedRefs.has(el.dataset.remoraRef)) el.dataset.remoraRef = String(next++);
      usedRefs.add(el.dataset.remoraRef);
      const role = roleOf(el), name = nameOf(el);
      // A ref remembers what the agent was shown. State snapshots (for change reports) aren't shown, so
      // they only fill in refs that have no memory yet; the report itself records what it mentions.
      if (mode !== "state" || !sigs[el.dataset.remoraRef]) sigs[el.dataset.remoraRef] = role + "|" + name;
      line = `[${el.dataset.remoraRef}] ${role} "${name}"`;
      if (role === "link" && el.getAttribute("href")) line += ` ${shortHref(el.getAttribute("href"))}`;
      let value = "";
      if (sensitive(el)) {
        // Whether it's filled is usable state; nothing about the value itself (not even its length).
        if (el.value) line += " (filled; value hidden)";
      } else if (["textbox", "combobox", "searchbox"].includes(role) && el.value) value = ` ="${clean(String(el.value)).slice(0, 60)}"`;
      let rest = "";
      if (el.type === "checkbox" || el.type === "radio") rest += el.checked ? " [x]" : " [ ]";
      if (el.disabled) rest += " (disabled)";
      if (value) bare = line + rest;
      line += value + rest;
    } else {
      const text = el.tagName === "IMG" ? el.alt : clean(el.innerText);
      if (!text) continue;
      line = `${roleOf(el)}: ${text.slice(0, 160)}`;
    }
    if (q && !line.toLowerCase().includes(q)) continue;
    if (scope !== "viewport" && !inView(el)) {
      if (mode === "state") { if (inter.has(el)) offscreen.push(el.dataset.remoraRef); }
      else { line += " (offscreen)"; if (bare) bare += " (offscreen)"; }
    }
    if (seenLines.has(line)) continue; // nested elements often repeat the same text
    if (q && lines.length >= 25) { moreMatches++; continue; }
    if (size + line.length > maxChars) { truncated = true; break; }
    seenLines.add(line);
    lines.push(line);
    if (bare) bares[line] = bare;
    size += line.length + 1;
  }
  window.__remoraNextRef = next;

  if (mode === "state") {
    // Visible text near the elements (toasts, errors, new list items) for change reports.
    const texts = new Set();
    const walker = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && texts.size < 400; n = walker.nextNode()) {
      const t = clean(n.nodeValue);
      if (t.length < 2 || !n.parentElement || n.parentElement.closest("script,style,noscript")) continue;
      const p = n.parentElement;
      if (!visible(p) || !inView(p)) continue;
      texts.add(t.slice(0, 140));
    }
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    const focus = a && a !== document.body && a !== document.documentElement
      ? `${a.dataset?.remoraRef ? `[${a.dataset.remoraRef}] ` : ""}${roleOf(a)} "${nameOf(a)}"` : "";
    const dialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog]')]
      .filter(visible).map((d) => `dialog "${nameOf(d).slice(0, 60)}"`);
    return { url: location.href, title: document.title, lines, offscreen, texts: [...texts], focus, dialogs,
      scrollY: Math.round(scrollY), height: document.documentElement.scrollHeight, total: inter.size };
  }

  const head = `${document.title} | ${location.href}\nviewport ${vw}x${vh}, scrolled ${Math.round(scrollY)}/${document.documentElement.scrollHeight}`;
  if (mode === "diff") {
    // A field read in clear before (it was type=text) that is sensitive now: its cached line holds the old
    // value, so a "- " line would show it. Use the line without the value instead. (Caches written by an
    // older Remora are plain arrays without the value-free lines: cut the value out of those.)
    const cache = window.__remoraLastSnap;
    const prevLines = Array.isArray(cache) ? cache : cache?.lines || [], prevBares = cache?.bares || {};
    const secretNow = (r) => { const e = document.querySelector(`[data-remora-ref="${r}"]`); return !!e && sensitive(e); };
    const scrub = (l) => {
      const r = l.match(/^\[(\d+)\]/)?.[1];
      if (!r || !secretNow(r)) return l;
      return prevBares[l] ?? l.replace(/ ="[\s\S]*"((?: \(disabled\))?(?: \(offscreen\))?)$/, "$1");
    };
    const prev = prevLines.map(scrub);
    window.__remoraLastSnap = { lines, bares };
    const before = new Set(prev), now = new Set(lines);
    const added = lines.filter((l) => !before.has(l)), removed = prev.filter((l) => !now.has(l));
    if (!added.length && !removed.length) return `${head}\nno change since the last read_page`;
    return `${head}\nsince the last read_page:\n` + [...added.map((l) => "+ " + l), ...removed.map((l) => "- " + l)].join("\n");
  }
  window.__remoraLastSnap = { lines, bares };
  const tail = [
    truncated ? "…truncated; narrow it with find" : "",
    moreMatches ? `+${moreMatches} more matches; use a more specific query` : "",
    outside ? `${outside} more interactive elements outside the viewport (scroll, or scope "page" to list all)` : "",
  ].filter(Boolean).join("\n");
  return `${head}\n` + (lines.join("\n") || (q ? `No elements match "${query}".` : "No visible elements.")) + (tail ? "\n" + tail : "");
}

// Runs in every frame: for a child frame, its URL and whether any of it is on screen. With no explicit
// root, IntersectionObserver measures against the top-level viewport, cross-origin frames included.
export function frameProbe() {
  if (window === window.top) return null;
  const base = { url: location.href, title: document.title };
  if (innerWidth < 20 || innerHeight < 20 || !document.documentElement) return { ...base, visible: false };
  return new Promise((resolve) => {
    let done = false;
    const finish = (visible) => { if (done) return; done = true; io.disconnect(); resolve({ ...base, visible }); };
    const io = new IntersectionObserver((es) => finish(es.some((e) => e.isIntersecting)));
    io.observe(document.documentElement);
    setTimeout(() => finish(true), 400);
  });
}

export function refCenter(ref, scroll) {
  const el = document.querySelector(`[data-remora-ref="${ref}"]`);
  if (!el) return null;
  if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// Element box in CSS px (for element screenshots), scrolled into view.
export function refRect(ref) {
  const el = document.querySelector(`[data-remora-ref="${ref}"]`);
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

// Main content as text, in pages of maxChars. Without <main>/<article>, page chrome (nav, header,
// footer, aside) is left out.
export function pageText(maxChars, offset, fromEnd) {
  const root = document.querySelector("article") || document.querySelector("main") || document.querySelector("[role=main]");
  let text;
  if (root) text = root.innerText || "";
  else {
    const skip = "nav,header,footer,aside,[role=navigation],[role=banner],[role=contentinfo],script,style,noscript";
    text = [...(document.body?.children || [])].filter((c) => !c.matches(skip)).map((c) => c.innerText || "").join("\n");
  }
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  // The newest part of chats and feeds is at the end.
  if (fromEnd) {
    const part = text.slice(-maxChars);
    return `${document.title} | ${location.href}\n` + (part.length < text.length ? `…[last ${part.length} of ${text.length} chars]\n` : "\n") + part;
  }
  const start = Math.max(0, offset || 0);
  const part = text.slice(start, start + maxChars);
  const end = start + part.length;
  const more = end < text.length ? `\n…[${end} of ${text.length} chars; call again with offset ${end} for more]` : "";
  return `${document.title} | ${location.href}\n\n${part}${more}`;
}

export function setValue(ref, value) {
  const el = document.querySelector(`[data-remora-ref="${ref}"]`);
  if (!el) return { ok: false, error: `ref ${ref} not found; call read_page again` };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  if (el.tagName === "SELECT") {
    const opt = [...el.options].find((o) => o.value == value || o.text.trim() == value);
    if (!opt) return { ok: false, error: "option not found; options: " + [...el.options].map((o) => o.text.trim()).join(" | ") };
    el.value = opt.value;
  } else if (el.type === "checkbox" || el.type === "radio") {
    el.checked = value === true || value === "true" || value === 1;
  } else if (el.isContentEditable) {
    el.focus();
    el.textContent = String(value);
  } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    el.focus();
    // Native setter so frameworks (React etc.) see the change.
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, String(value));
  } else {
    return { ok: false, error: `ref ${ref} is a ${el.tagName.toLowerCase()}, not a form field` };
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}

export function scrollRefIntoView(ref) {
  const el = document.querySelector(`[data-remora-ref="${ref}"]`);
  if (!el) return false;
  el.scrollIntoView({ block: "center", behavior: "instant" });
  return true;
}

// Resolves once the DOM has been quiet for quietMs (or after maxMs), so change reports see the result.
export function settle(quietMs, maxMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    let timer;
    const done = () => { mo.disconnect(); clearTimeout(timer); resolve(Date.now() - start); };
    const mo = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(done, quietMs);
    });
    mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(done, quietMs);
    setTimeout(done, maxMs);
  });
}

// Polls for a condition: text present, selector present, or either gone. Returns ms waited or -1.
export function waitForCondition(cond, timeoutMs) {
  const check = () => {
    const hasText = cond.text ? (document.body?.innerText || "").includes(cond.text) : null;
    const hasSel = cond.selector ? !!document.querySelector(cond.selector) : null;
    const met = [hasText, hasSel].filter((v) => v !== null);
    if (!met.length) return true;
    return cond.gone ? met.every((v) => !v) : met.every(Boolean);
  };
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (check()) return resolve(Date.now() - start);
      if (Date.now() - start >= timeoutMs) return resolve(-1);
      setTimeout(tick, 150);
    };
    tick();
  });
}

// Checks that a ref still shows what the agent last saw. Sites with virtualized lists (chat apps,
// feeds) reuse elements, so [15] can turn from "Mayusi" into someone else between find and click.
// If it changed, the element that now shows the remembered content is used instead (and reported),
// or the action is refused with what changed.
export function resolveRef(ref) {
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],' +
    '[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const roleOf = (el) => {
    const r = el.getAttribute("role");
    if (r) return r;
    const t = el.tagName;
    if (t === "INPUT") {
      const ty = (el.type || "text").toLowerCase();
      if (["submit", "reset", "button", "image"].includes(ty)) return "button";
      if (["checkbox", "radio", "range", "file", "color", "date"].includes(ty)) return ty;
      return "textbox";
    }
    return { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", SUMMARY: "button", IMG: "img" }[t] ||
      (/^H[1-6]$/.test(t) ? "heading" : t.toLowerCase());
  };
  const nameOf = (el) => clean(
    el.getAttribute("aria-label") ||
    (el.getAttribute("aria-labelledby") && document.getElementById(el.getAttribute("aria-labelledby"))?.innerText) ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) || ""
  ).slice(0, 100);
  // Words that tick (12s, 3m) never identify anything.
  const words = (s) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !/^\d+[smhdw]?$/.test(w));
  const want = (window.__remoraSigs || {})[ref];
  const el = document.querySelector(`[data-remora-ref="${ref}"]`);
  if (!want) return el ? { ok: true, ref } : { ok: false, error: `ref ${ref} not found; call read_page or find again` };
  const [wantRole, ...rest] = want.split("|");
  const wantName = rest.join("|");
  // Words most elements of this role share ("New Chat", "View") say nothing about which one it is.
  const peers = [...document.querySelectorAll(INTERACTIVE)].filter((c) => roleOf(c) === wantRole);
  const freq = new Map();
  for (const c of peers) for (const w of new Set(words(nameOf(c)))) freq.set(w, (freq.get(w) || 0) + 1);
  const common = (w) => peers.length >= 4 && (freq.get(w) || 0) > peers.length * 0.3;
  // Distinctive words in common, led by the first one (list rows lead with the name).
  const score = (a, b) => {
    if (a === b) return 1;
    const A = words(a).filter((w) => !common(w)), B = words(b).filter((w) => !common(w));
    if (!A.length || !B.length) return 0;
    if (A[0] === B[0]) return 0.9;
    const setB = new Set(B);
    return A.filter((w) => setB.has(w)).length / Math.max(A.length, B.length);
  };
  if (el && roleOf(el) === wantRole && score(wantName, nameOf(el)) >= 0.5) return { ok: true, ref };
  let best = null, bestScore = 0;
  for (const c of peers) {
    const r = c.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    const s = score(wantName, nameOf(c));
    if (s > bestScore) { best = c; bestScore = s; }
  }
  const now = el ? `now shows ${roleOf(el)} "${nameOf(el).slice(0, 40)}"` : "is gone";
  if (!best || bestScore < 0.5) {
    return { ok: false, error: `ref ${ref} changed: it was ${wantRole} "${wantName.slice(0, 40)}" and ${now}. Call find again.` };
  }
  // Give it a ref of its own: it may carry a copied one (even this very ref), and acting on a shared
  // ref would hit whichever element comes first.
  if (!best.dataset.remoraRef || document.querySelectorAll(`[data-remora-ref="${best.dataset.remoraRef}"]`).length > 1) {
    const n = window.__remoraNextRef || 1;
    best.dataset.remoraRef = String(n);
    window.__remoraNextRef = n + 1;
  }
  window.__remoraSigs[best.dataset.remoraRef] = wantRole + "|" + nameOf(best);
  return { ok: true, ref: best.dataset.remoraRef, note: `[${ref}] ${now}; used [${best.dataset.remoraRef}] "${nameOf(best).slice(0, 40)}"` };
}

// Watching for new text (a chat reply, a result, an error) in two quick calls, so the timing loop runs
// in the extension: page timers are throttled in background tabs (to once a minute after a while), and
// MutationObserver callbacks and script injection are not.
// watchStart records what's visible now and starts noting elements that get new content.
export function watchStart(within) {
  // The panel around an element (the chat pane around a message box): the highest ancestor that is
  // still narrower than most of the window. Replies to what's typed there show up inside it.
  const paneOf = (ref) => {
    const el = ref != null && document.querySelector(`[data-remora-ref="${ref}"]`);
    if (!el) return document.body || document.documentElement;
    let pane = null;
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      const r = e.getBoundingClientRect();
      if (r.width < innerWidth * 0.85 && r.height > innerHeight * 0.4) pane = e;
      else if (pane) break;
    }
    return pane || document.body || document.documentElement;
  };
  const region = paneOf(within);
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const TICK = /\b\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)\b( ago)?|\bjust now\b|\b\d{1,2}:\d{2}(\s?[ap]m)?\b/gi;
  const old = window.__remoraWatch;
  if (old) old.mo.disconnect();
  // Replies and results arrive as new elements, or as text in an element that was empty. Recycled
  // list rows (an existing element whose text is swapped for another person's) don't count.
  const fresh = new Set();
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "characterData") {
        if (!(m.oldValue || "").trim() && m.target.parentElement) fresh.add(m.target.parentElement);
        continue;
      }
      const had = [...m.removedNodes].map((r) => r.textContent || "").join("").trim();
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) fresh.add(n);
        else if (n.nodeType === 3 && !had) fresh.add(m.target);
      }
    }
  });
  mo.observe(region, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
  const before = new Set();
  const walker = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n && before.size < 5000; n = walker.nextNode()) {
    const t = clean(n.nodeValue);
    if (t.length >= 2) before.add(t.slice(0, 300).replace(TICK, "#"));
  }
  window.__remoraWatch = { mo, fresh, before, region };
  return true;
}

// New text since watchStart, from new or previously empty elements only. Clock text (47s, 11:34 PM)
// is ignored; "typing…" indicators are returned separately so the caller can keep waiting past them.
export function watchCollect() {
  const w = window.__remoraWatch;
  if (!w) return { lost: true };
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const TICK = /\b\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)\b( ago)?|\bjust now\b|\b\d{1,2}:\d{2}(\s?[ap]m)?\b/gi;
  const CLOCK = /^(\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)( ago)?|just now|now|ago|today|yesterday|\d{1,2}:\d{2}(\s?[ap]m)?|·|sending\.*|delivered|received|seen|opened)$/i;
  const isFresh = (el) => { for (let e = el, i = 0; e && i < 8; e = e.parentElement, i++) if (w.fresh.has(e)) return true; return false; };
  const real = [], pending = [];
  if (w.fresh.size) {
    const seen = new Set();
    const walker = document.createTreeWalker(w.region.isConnected ? w.region : document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const p = n.parentElement;
      if (!p || !isFresh(p) || p.closest("script,style,noscript")) continue;
      const t = clean(n.nodeValue).slice(0, 300);
      if (t.length < 2 || CLOCK.test(t) || seen.has(t) || w.before.has(t.replace(TICK, "#"))) continue;
      const r = p.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      seen.add(t);
      (/typing|is writing|…$/i.test(t) ? pending : real).push(t);
    }
  }
  return { real, pending, typing: /typing/i.test(document.title) };
}

export function watchStop() {
  window.__remoraWatch?.mo.disconnect();
  window.__remoraWatch = null;
  return true;
}

// Is the field "type" writes to (the ref, else the focused element, inside shadow roots too) one whose value
// Remora never repeats back? Same rule as snapshotPage's sensitive(), so the receipt can leave out even the
// length of the text.
export function focusedSensitive(ref) {
  let a = ref != null ? document.querySelector(`[data-remora-ref="${ref}"]`) : document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a) return false;
  const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  return (a.tagName === "INPUT" && (a.type || "").toLowerCase() === "password") ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) &&
      (a.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)));
}

// Records what refs looked like in a change report the agent was shown ([[ref, "role|name"], ...]).
export function rememberSigs(pairs) {
  const sigs = window.__remoraSigs || (window.__remoraSigs = {});
  for (const [ref, sig] of pairs) sigs[ref] = sig;
  return true;
}

// Is the element under (x, y) still the ref, still showing what the agent saw? Run right before a
// debugger click presses, so a list that moved can't turn the click into a click on someone else.
export function hitCheck(ref, x, y) {
  const el = document.querySelector(`[data-remora-ref="${ref}"]`);
  if (!el) return { ok: false, why: "gone" };
  let hit = document.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
  let inside = false;
  for (let n = hit; n; n = n.parentNode || n.host) if (n === el) { inside = true; break; }
  if (!inside) return { ok: false, why: "something else is under the pointer" };
  // Also what it shows: a list can swap the row's content between the ref check and the press, and
  // a click on the wrong person is worse than a refused one.
  const want = (window.__remoraSigs || {})[ref];
  if (!want) return { ok: true };
  const first = (s) => (s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !/^\d+[smhdw]?$/.test(w))[0] || "");
  const wantName = want.split("|").slice(1).join("|");
  // Same naming rules as snapshotPage, so labels (checkboxes), alt text and placeholders compare equal.
  const nowName = (
    el.getAttribute("aria-label") ||
    (el.getAttribute("aria-labelledby") && document.getElementById(el.getAttribute("aria-labelledby"))?.innerText) ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) || ""
  ).replace(/\s+/g, " ").trim().slice(0, 100);
  return first(wantName) === first(nowName) ? { ok: true } : { ok: false, why: `it now shows "${nowName.slice(0, 40)}"` };
}

// ---------------------------------------------------------------- dialogs, action-scoped (dom driver)
// Without a debugger nothing can answer a real alert/confirm/prompt, and an open one freezes the page.
// So while one of Remora's own actions runs in this document (and only then), they're answered here:
// alert OK, confirm/prompt Cancel unless the action passed dialog:"accept". Outside an action the page's
// own functions run, so the user gets the real dialog. These run in the page's main world.
//   dialogArm(token, answer, ms)  an action starts; it expires on its own after ms
//   dialogDisarm(token)           it ended; returns the dialogs it saw (idempotent)
//   dialogDisarmAll()             Disconnect / takeover: no action is running any more
// Nested actions arm with their own tokens: the newest explicit answer wins, each sees every dialog.
// Wrappers go in when the first action arms and come out when the last one ends, unless the page wrapped
// them since; then ours stay in the chain and just pass through.
export function dialogArm(token, answer, ms) {
  const K = Symbol.for("remora.dialogs");
  let g = window[K];
  if (!g) {
    g = { arms: [], nat: {}, ours: {}, installed: {} };
    Object.defineProperty(window, K, { value: g });
    const live = () => { const now = Date.now(); g.arms = g.arms.filter((a) => a.until > now); return g.arms; };
    const pick = (arms) => { for (let i = arms.length - 1; i >= 0; i--) if (arms[i].answer) return arms[i].answer; return null; };
    const note = (arms, type, message, answered) => {
      for (const a of arms) { a.seen.push({ type, message: String(message ?? "").slice(0, 500), answered }); if (a.seen.length > 20) a.seen.shift(); }
    };
    g.ours.alert = function alert(message) {
      const arms = live();
      if (!arms.length) return g.nat.alert.apply(window, arguments);
      note(arms, "alert", message, "OK");
    };
    g.ours.confirm = function confirm(message) {
      const arms = live();
      if (!arms.length) return g.nat.confirm.apply(window, arguments);
      const ok = pick(arms)?.accept === true;
      note(arms, "confirm", message, ok ? "OK" : "Cancel");
      return ok;
    };
    g.ours.prompt = function prompt(message, def) {
      const arms = live();
      if (!arms.length) return g.nat.prompt.apply(window, arguments);
      const ok = pick(arms)?.accept === true;
      note(arms, "prompt", message, ok ? "OK" : "Cancel"); // the answer itself is never repeated back
      return ok ? String(def ?? "") : null;
    };
  }
  for (const k of ["alert", "confirm", "prompt"]) {
    if (g.installed[k]) continue; // ours is in place, or the page wrapped it: still in the chain
    g.nat[k] = window[k];
    window[k] = g.ours[k];
    g.installed[k] = true;
  }
  g.arms = g.arms.filter((a) => a.token !== token);
  g.arms.push({ token, answer: answer || null, until: Date.now() + (ms || 60_000), seen: [] });
  return true;
}

export function dialogDisarm(token) {
  const g = window[Symbol.for("remora.dialogs")];
  if (!g) return [];
  const mine = g.arms.find((a) => a.token === token);
  g.arms = g.arms.filter((a) => a.token !== token && a.until > Date.now());
  if (!g.arms.length) {
    for (const k of ["alert", "confirm", "prompt"]) {
      if (g.installed[k] && window[k] === g.ours[k]) { window[k] = g.nat[k]; g.installed[k] = false; }
    }
  }
  return mine ? mine.seen : [];
}

export function dialogDisarmAll() {
  const g = window[Symbol.for("remora.dialogs")];
  if (!g) return 0;
  const n = g.arms.length;
  g.arms = [];
  for (const k of ["alert", "confirm", "prompt"]) {
    if (g.installed[k] && window[k] === g.ours[k]) { window[k] = g.nat[k]; g.installed[k] = false; }
  }
  return n;
}

// Remora 0.3.0's page hook (registered in every page) replaced alert/confirm/prompt for good, answering
// them itself even when nobody used Remora. In pages that still run it, put the real ones back: the
// originals are gone from this window, so take them from a fresh same-origin frame (kept, hidden, because
// its functions stop working once it's removed). Returns whether it changed anything.
export function restoreDialogs() {
  const OLD = Symbol.for("remora.dialog");
  const old = window[OLD];
  if (!old || old.restored) return false;
  const f = document.createElement("iframe");
  f.style.display = "none";
  f.setAttribute("aria-hidden", "true");
  f.setAttribute("data-remora", "native-dialogs");
  (document.body || document.documentElement).appendChild(f);
  const w = f.contentWindow;
  if (!w) return false;
  for (const k of ["alert", "confirm", "prompt"]) {
    const native = w[k];
    // Only replace what the old hook put there (a page could have wrapped it since).
    if (typeof native === "function" && /state\.answer|note\(/.test(String(window[k]))) {
      window[k] = function () { return native.apply(window, arguments); };
    }
  }
  try { old.restored = true; } catch {}
  return true;
}
