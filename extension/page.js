// Functions injected into pages with chrome.scripting.executeScript.
// Each must be self-contained (no closures over module scope).
//
// Output is written for an AI agent's context window: one short line per element, refs as [12],
// same-origin links as paths, and by default only what's in the viewport.

// opts: { filter: "interactive"|"all", query, maxChars, scope: "viewport"|"page", mode: "text"|"state"|"diff" }
// mode "state" returns data for change reports; "diff" returns only lines changed since the last read_page.
export function snapshotPage(opts) {
  const { filter = "interactive", query = null, maxChars = 12000, scope = "viewport", mode = "text" } = opts || {};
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
    el.innerText || ""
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

  let next = window.__gxNextRef || 1;
  const inter = new Set(document.querySelectorAll(INTERACTIVE));
  const nodes = filter === "all" ? document.querySelectorAll(INTERACTIVE + "," + CONTENT) : inter;
  const q = query ? query.toLowerCase() : null;
  const lines = [], seenLines = new Set(), offscreen = [];
  let size = 0, truncated = false, outside = 0, moreMatches = 0;
  // What each ref looked like when the agent last saw it, so an action can tell if a site reused the
  // element for something else (virtualized lists do) and follow the original instead.
  const sigs = window.__gxSigs || (window.__gxSigs = {});

  for (const el of nodes) {
    if (!visible(el)) continue;
    // find and change tracking look at the whole page / viewport respectively.
    if (scope === "viewport" && !q && !inView(el)) { if (inter.has(el)) outside++; continue; }
    let line;
    if (inter.has(el)) {
      if (!el.dataset.gxRef) el.dataset.gxRef = String(next++);
      const role = roleOf(el), name = nameOf(el);
      sigs[el.dataset.gxRef] = role + "|" + name;
      line = `[${el.dataset.gxRef}] ${role} "${name}"`;
      if (role === "link" && el.getAttribute("href")) line += ` ${shortHref(el.getAttribute("href"))}`;
      if (["textbox", "combobox", "searchbox"].includes(role) && el.value) line += ` ="${String(el.value).slice(0, 60)}"`;
      if (el.type === "checkbox" || el.type === "radio") line += el.checked ? " [x]" : " [ ]";
      if (el.disabled) line += " (disabled)";
    } else {
      const text = el.tagName === "IMG" ? el.alt : clean(el.innerText);
      if (!text) continue;
      line = `${roleOf(el)}: ${text.slice(0, 160)}`;
    }
    if (q && !line.toLowerCase().includes(q)) continue;
    if (scope !== "viewport" && !inView(el)) {
      if (mode === "state") { if (inter.has(el)) offscreen.push(el.dataset.gxRef); }
      else line += " (offscreen)";
    }
    if (seenLines.has(line)) continue; // nested elements often repeat the same text
    if (q && lines.length >= 25) { moreMatches++; continue; }
    if (size + line.length > maxChars) { truncated = true; break; }
    seenLines.add(line);
    lines.push(line);
    size += line.length + 1;
  }
  window.__gxNextRef = next;

  if (mode === "state") {
    // Visible text near the elements (toasts, errors, new list items) for change reports.
    const texts = new Set();
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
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
      ? `${a.dataset?.gxRef ? `[${a.dataset.gxRef}] ` : ""}${roleOf(a)} "${nameOf(a)}"` : "";
    const dialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog]')]
      .filter(visible).map((d) => `dialog "${nameOf(d).slice(0, 60)}"`);
    return { url: location.href, title: document.title, lines, offscreen, texts: [...texts], focus, dialogs,
      scrollY: Math.round(scrollY), height: document.documentElement.scrollHeight, total: inter.size };
  }

  const head = `${document.title} | ${location.href}\nviewport ${vw}x${vh}, scrolled ${Math.round(scrollY)}/${document.documentElement.scrollHeight}` +
    (document.querySelectorAll("iframe").length ? `, ${document.querySelectorAll("iframe").length} iframe(s) not included` : "");
  if (mode === "diff") {
    const prev = window.__gxLastSnap || [];
    window.__gxLastSnap = lines;
    const before = new Set(prev), now = new Set(lines);
    const added = lines.filter((l) => !before.has(l)), removed = prev.filter((l) => !now.has(l));
    if (!added.length && !removed.length) return `${head}\nno change since the last read_page`;
    return `${head}\nsince the last read_page:\n` + [...added.map((l) => "+ " + l), ...removed.map((l) => "- " + l)].join("\n");
  }
  window.__gxLastSnap = lines;
  const tail = [
    truncated ? "…truncated; narrow it with find" : "",
    moreMatches ? `+${moreMatches} more matches; use a more specific query` : "",
    outside ? `${outside} more interactive elements outside the viewport (scroll, or scope "page" to list all)` : "",
  ].filter(Boolean).join("\n");
  return `${head}\n` + (lines.join("\n") || (q ? `No elements match "${query}".` : "No visible elements.")) + (tail ? "\n" + tail : "");
}

export function refCenter(ref, scroll) {
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
  if (!el) return null;
  if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// Element box in CSS px (for element screenshots), scrolled into view.
export function refRect(ref) {
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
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
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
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
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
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
    el.innerText || ""
  ).slice(0, 100);
  // Words that tick (12s, 3m) never identify anything.
  const words = (s) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !/^\d+[smhdw]?$/.test(w));
  const want = (window.__gxSigs || {})[ref];
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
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
  if (!best.dataset.gxRef) {
    const n = window.__gxNextRef || 1;
    best.dataset.gxRef = String(n);
    window.__gxNextRef = n + 1;
  }
  window.__gxSigs[best.dataset.gxRef] = wantRole + "|" + nameOf(best);
  return { ok: true, ref: best.dataset.gxRef, note: `[${ref}] ${now}; used [${best.dataset.gxRef}] "${nameOf(best).slice(0, 40)}"` };
}

// Waits until new text shows up in the viewport (a chat reply, a result, an error) and returns it.
// Clock-like text (47s, 2m, 11:34 PM) doesn't count, and "typing…" indicators are waited past.
export function waitForNewText(timeoutMs, settleMs) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const vw = innerWidth, vh = innerHeight;
  const CLOCK = /^(\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)( ago)?|just now|now|ago|today|yesterday|\d{1,2}:\d{2}(\s?[ap]m)?|·)$/i;
  // "omar · New Chat · 50s" and "... · 51s" are the same text: compare with ticking parts masked.
  const TICK = /\b\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)\b( ago)?|\bjust now\b|\b\d{1,2}:\d{2}(\s?[ap]m)?\b/gi;
  const key = (t) => t.replace(TICK, "#");
  // Replies and results arrive as new elements, or as text in an element that was empty. Recycled
  // list rows (an existing element whose text is swapped for another person's) don't count.
  const freshEls = new Set();
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "characterData") {
        if (!(m.oldValue || "").trim() && m.target.parentElement) freshEls.add(m.target.parentElement);
        continue;
      }
      const had = [...m.removedNodes].map((r) => r.textContent || "").join("").trim();
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) freshEls.add(n);
        else if (n.nodeType === 3 && !had) freshEls.add(m.target);
      }
    }
  });
  mo.observe(document.body || document.documentElement, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
  const isFresh = (el) => { for (let e = el, i = 0; e && i < 8; e = e.parentElement, i++) if (freshEls.has(e)) return true; return false; };
  const collect = (onlyFresh) => {
    const out = new Set();
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && out.size < 3000; n = walker.nextNode()) {
      const t = clean(n.nodeValue);
      const p = n.parentElement;
      if (t.length < 2 || !p || p.closest("script,style,noscript")) continue;
      if (onlyFresh && !isFresh(p)) continue;
      const r = p.getBoundingClientRect();
      if (!r.width || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      out.add(t.slice(0, 300));
    }
    return out;
  };
  const before = new Set([...collect(false)].map(key));
  const fresh = () => (freshEls.size ? [...collect(true)] : []).filter((t) => !before.has(key(t)) && !CLOCK.test(t));
  const final = (t) => !/typing|is writing|…$/i.test(t);
  return new Promise((resolve) => {
    const start = Date.now();
    let seenAt = 0;
    const tick = () => {
      const added = fresh();
      const real = added.filter(final);
      if (real.length) {
        if (!seenAt) seenAt = Date.now();
        if (Date.now() - seenAt >= settleMs) { mo.disconnect(); return resolve({ added: real, ms: Date.now() - start }); }
      } else seenAt = 0;
      if (Date.now() - start >= timeoutMs) {
        mo.disconnect();
        return resolve({ added: real.length ? real : added, ms: Date.now() - start, timedOut: !real.length });
      }
      setTimeout(tick, 200);
    };
    tick();
  });
}
