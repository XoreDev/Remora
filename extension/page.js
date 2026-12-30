// Functions injected into pages with chrome.scripting.executeScript.
// Each must be self-contained (no closures over module scope).
//
// Output is written for an AI agent's context window: one short line per element, refs as [12],
// same-origin links as paths, and by default only what's in the viewport.
// Refs live in memory (window[Symbol.for("remora.refs")] via WeakMap + WeakRef), never mutating
// host DOM attributes, and traversal pierces open Shadow DOMs.

// opts: { filter: "interactive"|"all", query, maxChars, scope: "viewport"|"page", mode: "text"|"state"|"diff", margin }
// mode "state" returns data for change reports; "diff" returns only lines changed since the last read_page.
export function snapshotPage(opts) {
  const { filter = "interactive", query = null, maxChars = 12000, scope = "viewport", mode = "text", within = null, margin = 0 } = opts || {};
  const K = Symbol.for("remora.refs");
  const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
  const getRef = (id) => {
    const wr = reg.byId.get(String(id));
    const el = wr?.deref?.();
    if (el && el.isConnected) return el;
    if (wr) reg.byId.delete(String(id));
    return null;
  };
  const ensureRef = (el) => {
    let id = reg.byEl.get(el);
    if (!id) { id = String(reg.next++); reg.byEl.set(el, id); reg.byId.set(id, new WeakRef(el)); }
    else if (reg.byId.get(id)?.deref?.() !== el) reg.byId.set(id, new WeakRef(el));
    return id;
  };
  const up = (n) => n.parentElement || n.getRootNode?.()?.host || null;
  // The panel around an element (the chat pane around a message box): the highest ancestor that is
  // still narrower than most of the window. Replies to what's typed there show up inside it.
  const paneOf = (ref) => {
    const el = ref != null && getRef(ref);
    if (!el) return document.body || document.documentElement;
    let pane = null;
    for (let e = up(el); e && e !== document.body; e = up(e)) {
      const r = e.getBoundingClientRect();
      if (r.width < innerWidth * 0.85 && r.height > innerHeight * 0.4) pane = e;
      else if (pane) break;
    }
    return pane || document.body || document.documentElement;
  };
  const region = paneOf(within);
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],' +
    '[role=combobox],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],' +
    '[draggable="true"],[aria-grabbed],[onclick],[tabindex]:not([tabindex="-1"])';
  const CONTENT = "h1,h2,h3,h4,h5,h6,p,li,td,th,label,img[alt],figcaption,blockquote,pre";
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const vw = innerWidth, vh = innerHeight;
  const isStealthHidden = (el, s) => {
    const op = parseFloat(s.opacity);
    if (!Number.isNaN(op) && op < 0.05) return true;
    const fs = parseFloat(s.fontSize);
    if (!Number.isNaN(fs) && fs > 0 && fs < 2) return true;
    if (s.clip === "rect(0px, 0px, 0px, 0px)" || s.clipPath === "inset(100%)" || s.clipPath === "inset(50%)") return true;
    if (s.color && s.backgroundColor && s.color === s.backgroundColor && !/rgba\([^)]*,\s*0\s*\)|transparent/i.test(s.backgroundColor)) return true;
    return false;
  };
  const visibleWithRect = (el, r) => {
    if (r.width === 0 && r.height === 0) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || s.opacity === "0") return false;
    if (!inter.has(el) && isStealthHidden(el, s)) return false;
    return true;
  };
  const visible = (el) => visibleWithRect(el, el.getBoundingClientRect());
  const inRectView = (r, m = 0) => r.bottom > -m && r.top < vh + m && r.right > -m && r.left < vw + m;
  const inView = (el, m = 0) => inRectView(el.getBoundingClientRect(), m);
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
  const byIdInRoot = (el, id) => {
    if (!id) return null;
    const root = el.getRootNode?.();
    return (root && typeof root.getElementById === "function" && root.getElementById(id)) || document.getElementById(id);
  };
  const idsText = (el, attr) => {
    const raw = (el.getAttribute(attr) || "").trim();
    if (!raw) return "";
    return clean(raw.split(/\s+/).map((id) => byIdInRoot(el, id)?.innerText || "").join(" "));
  };
  // Smart icon fallback: when an icon-only button has no aria-label or text, inspect child SVG title/label
  // or readable data-testid/data-icon/data-tooltip so buttons read as "Reply" instead of "".
  const iconNameOf = (el) => {
    const sub = el.querySelector?.("svg title, svg[aria-label], [aria-label], [title], img[alt]");
    if (sub) {
      const t = sub.tagName?.toLowerCase() === "title" ? sub.textContent
        : sub.getAttribute("aria-label") || sub.getAttribute("title") || sub.getAttribute("alt");
      if (t && clean(t)) return clean(t);
    }
    for (const attr of ["data-tooltip", "data-icon", "data-action", "data-testid"]) {
      const v = el.getAttribute(attr);
      if (!v || v.length > 48 || /^[0-9a-f_-]{12,}$/i.test(v)) continue;
      const nice = clean(v.replace(/[-_./]+/g, " "));
      if (nice && /[a-z]{2,}/i.test(nice)) return nice;
    }
    return "";
  };
  const nameOf = (el) => clean(
    el.getAttribute("aria-label") ||
    idsText(el, "aria-labelledby") ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) ||
    iconNameOf(el) || ""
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

  // Zero-layout pre-filter for find (query != null): skips getBoundingClientRect/getComputedStyle/innerText
  // on the 99% of elements that cannot possibly match the query (cuts 15k-element find from ~1.2s to ~30ms).
  // Checks whitespace-split query tokens against textContent so span-split text ("<span>Alex</span><span>Morgan</span>") matches.
  const qTokens = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const hasTokens = (s) => !!s && qTokens.every((tok) => s.includes(tok));
  const quickMatch = (el, q) => {
    const tc = el.textContent;
    if (tc && hasTokens(tc.toLowerCase())) return true;
    if (roleOf(el).toLowerCase().includes(q)) return true;
    if (el.hasAttributes?.()) {
      for (const a of el.attributes) {
        const n = a.name;
        if (n === "class" || n === "style" || n === "id" || n === "type" || n === "name") continue;
        if (a.value && a.value.toLowerCase().includes(q)) return true;
      }
    }
    if (!sensitive(el) && el.value && String(el.value).toLowerCase().includes(q)) return true;
    if ((el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA") && (el.id || el.parentElement?.tagName === "LABEL") && el.labels?.length && el.labels[0]?.textContent?.toLowerCase().includes(q)) return true;
    if (el.getAttribute("aria-labelledby") && idsText(el, "aria-labelledby").toLowerCase().includes(q)) return true;
    if (el.firstElementChild && !(tc && tc.trim()) && el.querySelector("svg title, svg[aria-label], [aria-label], [title], img[alt]")) return true;
    return false;
  };

  // Walk light DOM + open Shadow DOM in tree order.
  const inter = new Set();
  const nodes = [];
  const wantAll = filter === "all";

  // Dialog-First Focus Isolation (v2.0): when an open visible modal dialog with interactive controls is
  // on screen in viewport text mode, emit ONLY the active modal's elements + 1 compact background summary
  // line instead of dumping 60-100 dimmed background buttons before the dialog's 2 buttons.
  let activeDialog = null;
  let dialogBgCount = 0;
  if (mode === "text" && scope === "viewport" && !query && within == null) {
    const dlgCandidates = [];
    const findTopDialogs = (root) => {
      if (!root) return;
      if (root.nodeType === 1) {
        if (root.matches('dialog[open],[role=dialog],[role=alertdialog]') && visible(root) && inView(root)) {
          dlgCandidates.push(root);
        }
        if (root.shadowRoot) findTopDialogs(root.shadowRoot);
      }
      for (let c = root.firstElementChild; c; c = c.nextElementSibling) findTopDialogs(c);
    };
    findTopDialogs(document.body || document.documentElement);
    // Pick the deepest / last-mounted visible modal dialog that actually holds interactive controls.
    for (let i = dlgCandidates.length - 1; i >= 0; i--) {
      const cand = dlgCandidates[i];
      const r = cand.getBoundingClientRect();
      // Ignore full-page app wrappers masquerading as role=dialog (require >=1 interactive child & not full-document shell).
      if (r.width >= vw * 0.98 && r.height >= vh * 0.98 && cand.tagName !== "DIALOG") continue;
      if (cand.querySelector(INTERACTIVE)) { activeDialog = cand; break; }
    }
  }

  const isAdNoise = (el) => {
    if (el.id === "__remora_overlay_host") return true;
    const tag = el.tagName;
    if (tag === "INS" && (el.classList.contains("adsbygoogle") || el.hasAttribute("data-ad-slot"))) return true;
    if (tag === "IFRAME") {
      const src = (el.getAttribute("src") || "").toLowerCase();
      if (/googlesyndication|doubleclick|adnxs|taboola|outbrain|amazon-adsystem/.test(src)) return true;
    }
    if (el.hasAttribute("data-google-query-id") || el.hasAttribute("data-ad-slot")) return true;
    return false;
  };
  const visit = (root) => {
    if (!root) return;
    if (root.nodeType === 1) {
      if (isAdNoise(root)) return;
      const isInter = root.matches(INTERACTIVE) || (root.hasAttribute("data-drag-handle") || (root.childElementCount <= 2 && getComputedStyle(root).cursor === "grab"));
      if (isInter) {
        if (activeDialog && !activeDialog.contains(root)) { dialogBgCount++; }
        else { inter.add(root); nodes.push(root); }
      } else if (wantAll && root.matches(CONTENT)) {
        if (!activeDialog || activeDialog.contains(root)) nodes.push(root);
      }
      if (root.shadowRoot) visit(root.shadowRoot);
    }
    for (let c = root.firstElementChild; c; c = c.nextElementSibling) visit(c);
  };
  visit(within != null ? region : (document.documentElement || document.body));

  const bares = {};
  const q = query ? query.toLowerCase() : null;
  const lines = [], seenLines = new Set(), offscreen = [];
  let size = 0, truncated = false, outside = 0, moreMatches = 0;
  // What each ref looked like when the agent last saw it, so an action can tell if a site reused the
  // element for something else (virtualized lists do) and follow the original instead.
  const sigs = reg.sigs;

  // Landmark Chrome Folding (token debloat): on large real-world pages in viewport text mode,
  // fold massive <nav>/<footer> link walls (>=12 links) into 1 line unless focused inside.
  const foldedLandmarks = new Set();
  const foldSummary = new Map(); // landmarkEl -> { tag, count, emitted }
  if (mode === "text" && scope === "viewport" && !q) {
    const active = document.activeElement;
    for (const lm of document.querySelectorAll("nav, footer, [role=navigation], [role=contentinfo]")) {
      if (active && lm.contains(active)) continue;
      const cnt = lm.querySelectorAll("a[href], button").length;
      if (cnt >= 12) {
        foldedLandmarks.add(lm);
        foldSummary.set(lm, { tag: lm.getAttribute("role") || lm.tagName.toLowerCase(), count: cnt, emitted: false });
      }
    }
  }
  const landmarkOf = (el) => {
    if (!foldedLandmarks.size) return null;
    for (let p = el.parentElement; p; p = p.parentElement) if (foldedLandmarks.has(p)) return p;
    return null;
  };
  const rowContextOf = (el) => {
    for (let p = el.parentElement, i = 0; p && i < 6; p = p.parentElement, i++) {
      const h = p.querySelector("h1,h2,h3,h4,[data-testid*='title' i],[class*='title' i]");
      if (h && h !== el && !h.contains(el)) {
        const t = clean(h.innerText || h.textContent);
        if (t && t.length >= 2 && t.length <= 80) return t.slice(0, 44);
      }
      if (p.matches("tr, li, article, [role=row], [role=listitem], [class*='comment' i], [class*='item' i], [class*='card' i]")) {
        const own = clean(p.innerText || p.textContent);
        if (own && own.length >= 3) {
          const stripped = clean(own.replace(nameOf(el), ""));
          if (stripped && stripped.length >= 2) return stripped.slice(0, 44);
        }
      }
    }
    return "";
  };

  let lastLinkHref = null;
  const dupNameCounts = new Map();
  const rawEntries = [];
  for (const el of nodes) {
    if (q && !quickMatch(el, q)) continue;
    const lm = landmarkOf(el);
    if (lm) {
      const info = foldSummary.get(lm);
      if (info && !info.emitted) {
        info.emitted = true;
        rawEntries.push({ el: null, line: `[${info.tag}: ${info.count} links folded; scope:"page" to expand]`, bare: null });
      }
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const inVp = inRectView(rect, margin);
    // Viewport mode skips getComputedStyle + nameOf on offscreen elements completely.
    if (scope === "viewport" && !q && !inVp) { if (inter.has(el)) outside++; continue; }
    if (!visibleWithRect(el, rect)) continue;
    let line, bare = null, role = "", name = "";
    if (inter.has(el)) {
      const refId = ensureRef(el);
      role = roleOf(el); name = nameOf(el);
      const href = role === "link" && el.getAttribute("href") ? shortHref(el.getAttribute("href")) : "";
      // Deduplicate adjacent identical links (e.g. product image + title link pointing to the same URL).
      if (mode === "text" && !q && role === "link" && href && href === lastLinkHref && !name) continue;
      if (role === "link" && href) lastLinkHref = href; else lastLinkHref = null;
      // A ref remembers what the agent was shown. State snapshots (for change reports) aren't shown, so
      // they only fill in refs that have no memory yet; the report itself records what it mentions.
      if (mode !== "state" || !sigs[refId]) sigs[refId] = role + "|" + name;
      line = `[${refId}] ${role} "${name}"`;
      if (href) line += ` ${href}`;
      let value = "";
      if (sensitive(el)) {
        // Whether it's filled is usable state; nothing about the value itself (not even its length).
        if (el.value) line += " (filled; value hidden)";
      } else if (["textbox", "combobox", "searchbox"].includes(role) && el.value) value = ` ="${clean(String(el.value)).slice(0, 60)}"`;
      let rest = "";
      if (el.type === "checkbox" || el.type === "radio") rest += el.checked ? " [x]" : " [ ]";
      else {
        const ac = el.getAttribute("aria-checked");
        if (ac === "true") rest += " [x]";
        else if (ac === "false") rest += " [ ]";
        else if (ac === "mixed") rest += " [-]";
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") rest += " (disabled)";
      const exp = el.getAttribute("aria-expanded");
      if (exp === "true") rest += " (expanded)";
      else if (exp === "false") rest += " (collapsed)";
      if (el.getAttribute("aria-selected") === "true") rest += " (selected)";
      const prs = el.getAttribute("aria-pressed");
      if (prs === "true") rest += " (pressed)";
      else if (prs === "mixed") rest += " (mixed)";
      const cur = el.getAttribute("aria-current");
      if (cur && cur !== "false") rest += " (current)";
      if (el.required || el.getAttribute("aria-required") === "true") rest += " (required)";
      if (el.getAttribute("aria-busy") === "true") rest += " (busy)";
      const inv = el.getAttribute("aria-invalid");
      if (inv && inv !== "false") {
        const errMsg = idsText(el, "aria-errormessage") || idsText(el, "aria-describedby");
        rest += errMsg ? ` (invalid: "${errMsg.slice(0, 60)}")` : " (invalid)";
      }
      if (value) bare = line + rest;
      line += value + rest;
      if (mode === "text" && (role === "button" || role === "link" || role === "checkbox") && name) {
        dupNameCounts.set(`${role}|${name}`, (dupNameCounts.get(`${role}|${name}`) || 0) + 1);
      }
    } else {
      const text = el.tagName === "IMG" ? el.alt : clean(el.innerText);
      if (!text) continue;
      line = `${roleOf(el)}: ${text.slice(0, 160)}`;
    }
    if (q && !line.toLowerCase().includes(q)) continue;
    if (scope !== "viewport" && !inRectView(rect, 0)) {
      if (mode === "state") { if (inter.has(el)) offscreen.push(ensureRef(el)); }
      else { line += " (offscreen)"; if (bare) bare += " (offscreen)"; }
    } else if (mode === "state" && margin > 0 && !inRectView(rect, 0) && inter.has(el)) {
      offscreen.push(ensureRef(el));
    }
    rawEntries.push({ el, line, bare, role, name });
  }

  // Anonymous Icon-Button Run Collapsing (v2.0): collapse >= 4 consecutive unlabeled buttons
  // (`[101] button ""` / `[102] button "" (disabled)`) into 1 compact line while keeping every ref live.
  const anonRun = [];
  const flushAnon = () => {
    if (!anonRun.length) return;
    if (anonRun.length < 4) {
      for (const a of anonRun) {
        if (seenLines.has(a.line)) continue;
        if (size + a.line.length > maxChars) { truncated = true; break; }
        seenLines.add(a.line); lines.push(a.line); if (a.bare) bares[a.line] = a.bare; size += a.line.length + 1;
      }
    } else {
      const firstId = anonRun[0].refId, lastId = anonRun[anonRun.length - 1].refId;
      const dis = anonRun.filter((a) => a.disabled).length;
      const summary = `[${firstId}..${lastId}] ${anonRun.length} unlabeled icon buttons${dis ? ` (${dis} disabled)` : ""} — use find or screenshot(annotate:true)`;
      if (size + summary.length <= maxChars) { lines.push(summary); size += summary.length + 1; }
      else truncated = true;
    }
    anonRun.length = 0;
  };
  for (const item of rawEntries) {
    let { line, bare } = item;
    if (mode === "text" && !q && item.el && item.role === "button" && !item.name && !bare) {
      const refId = line.match(/^\[(\d+)\]/)?.[1];
      if (refId) {
        anonRun.push({ refId, line, bare, disabled: line.includes("(disabled)") });
        continue;
      }
    }
    flushAnon();
    // Duplicate-label spatial & row disambiguation (e.g. repeated "Reply"/"Delete"/"Add to cart" buttons).
    if (mode === "text" && item.el && (item.role === "button" || item.role === "link" || item.role === "checkbox") && item.name && (dupNameCounts.get(`${item.role}|${item.name}`) || 0) >= 2) {
      const ctx = rowContextOf(item.el);
      if (ctx && !line.includes(ctx)) {
        line += ` (@ "${ctx}")`;
        if (bare) bare += ` (@ "${ctx}")`;
      }
    }
    if (seenLines.has(line)) continue; // nested elements often repeat the same text
    if (q && lines.length >= 25) { moreMatches++; continue; }
    if (size + line.length > maxChars) { truncated = true; break; }
    seenLines.add(line);
    lines.push(line);
    if (bare) bares[line] = bare;
    size += line.length + 1;
  }
  flushAnon();

  if (mode === "state") {
    // Visible text near the elements (toasts, errors, new list items) for change reports, including open Shadow DOM.
    const texts = new Set();
    const walkTexts = (root) => {
      if (!root || texts.size >= 400) return;
      for (let n = root.firstChild; n && texts.size < 400; n = n.nextSibling) {
        if (n.nodeType === 3) {
          const t = clean(n.nodeValue);
          const p = n.parentElement;
          if (t.length >= 2 && p && !p.closest("script,style,noscript") && visible(p) && inView(p)) texts.add(t.slice(0, 140));
        } else if (n.nodeType === 1) {
          if (n.matches("script,style,noscript")) continue;
          if (n.shadowRoot) walkTexts(n.shadowRoot);
          walkTexts(n);
        }
      }
    };
    walkTexts(region);
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    const aRef = a ? reg.byEl.get(a) : null;
    const focus = a && a !== document.body && a !== document.documentElement
      ? `${aRef ? `[${aRef}] ` : ""}${roleOf(a)} "${nameOf(a)}"` : "";
    const dialogs = [];
    const findDialogs = (root) => {
      if (!root) return;
      if (root.nodeType === 1) {
        if (root.matches('dialog[open],[role=dialog],[role=alertdialog]') && visible(root)) {
          dialogs.push(`dialog "${nameOf(root).slice(0, 60)}"`);
        }
        if (root.shadowRoot) findDialogs(root.shadowRoot);
      }
      for (let c = root.firstElementChild; c; c = c.nextElementSibling) findDialogs(c);
    };
    findDialogs(document.documentElement || document.body);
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
    const secretNow = (r) => { const e = getRef(r); return !!e && sensitive(e); };
    const scrub = (l) => {
      const r = l.match(/^\[(\d+)\]/)?.[1];
      if (!r || !secretNow(r)) return l;
      return prevBares[l] ?? l.replace(/ ="[\s\S]*"((?: \([^)]*\))*)$/, "$1");
    };
    const prev = prevLines.map(scrub);
    window.__remoraLastSnap = { lines, bares };
    const before = new Set(prev), now = new Set(lines);
    const added = lines.filter((l) => !before.has(l)), removed = prev.filter((l) => !now.has(l));
    if (!added.length && !removed.length) return `${head}\nno change since the last read_page`;
    return `${head}\nsince the last read_page:\n` + [...added.map((l) => "+ " + l), ...removed.map((l) => "- " + l)].join("\n");
  }
  window.__remoraLastSnap = { lines, bares };
  // Auto-surface declarative W3C WebMCP tools (form[toolname], [data-webmcp-tool]) right in read_page
  // so AIs discover deterministic page tools in 0 extra turns.
  let webmcpSummary = "";
  if (mode === "text" && !q) {
    const wm = [];
    for (const f of document.querySelectorAll("form[toolname], [data-webmcp-tool]")) {
      const tn = f.getAttribute("toolname") || f.getAttribute("data-webmcp-tool");
      if (!tn) continue;
      const params = [...f.querySelectorAll("input[name], select[name], textarea[name]")].map((i) => i.name).slice(0, 8);
      const desc = clean(f.getAttribute("tooldescription") || f.getAttribute("aria-label") || "").slice(0, 60);
      wm.push(`${tn}(${params.join(", ")})${desc ? ` "${desc}"` : ""}`);
      if (wm.length >= 6) break;
    }
    if (wm.length) webmcpSummary = `[webmcp] ${wm.length} page tool(s): ${wm.join(" | ")} -> call page_tool(action:"call", name:"...")`;
  }
  // Passive human-verification gate detection (read-only; never clicks or bypasses):
  // spots Turnstile, reCAPTCHA, hCaptcha, Arkose, AWS WAF, or Cloudflare interstitials
  // so the AI immediately hands off to the user via ask_user(reason:"captcha").
  let captchaNotice = "";
  if (mode === "text" && !q) {
    let vendor = "";
    for (const ifr of document.querySelectorAll("iframe[src], iframe[title]")) {
      const s = ((ifr.getAttribute("src") || "") + " " + (ifr.getAttribute("title") || "")).toLowerCase();
      if (/challenges\.cloudflare\.com|turnstile/.test(s)) { vendor = "Cloudflare Turnstile"; break; }
      if (/google\.com\/recaptcha|recaptcha\/api2\/(anchor|bframe)/.test(s)) { vendor = "reCAPTCHA"; break; }
      if (/hcaptcha\.com/.test(s)) { vendor = "hCaptcha"; break; }
      if (/arkoselabs|funcaptcha/.test(s)) { vendor = "Arkose FunCaptcha"; break; }
      if (/awswaf|captcha\.awswaf/.test(s)) { vendor = "AWS WAF Captcha"; break; }
    }
    if (!vendor) {
      if (document.querySelector(".cf-turnstile, [data-sitekey][class*='turnstile' i], #challenge-stage, #cf-challenge-running")) {
        vendor = "Cloudflare Turnstile";
      } else if (document.querySelector(".g-recaptcha, [data-sitekey][class*='recaptcha' i]")) {
        vendor = "reCAPTCHA";
      } else if (document.querySelector(".h-captcha, [data-hcaptcha-widget-id]")) {
        vendor = "hCaptcha";
      } else if (/just a moment/i.test(document.title || "") && /verify you are human|checking your browser/i.test((document.body?.innerText || "").slice(0, 600))) {
        vendor = "Cloudflare verification";
      }
    }
    if (vendor) {
      captchaNotice = `[human-check detected: ${vendor} -> STOP and call ask_user(reason:"captcha", message:"Please complete the ${vendor} verification in the browser.") so the user can complete it]`;
    }
  }
  const tail = [
    captchaNotice,
    webmcpSummary,
    activeDialog && dialogBgCount ? `[background: ${dialogBgCount} elements behind open dialog hidden; scope:"page" to show all]` : "",
    truncated ? "…truncated; narrow it with find" : "",
    moreMatches ? `+${moreMatches} more matches; use a more specific query` : "",
    outside ? `${outside} more interactive elements outside the viewport (scroll, or scope "page" to list all)` : "",
  ].filter(Boolean).join("\n");
  return `${head}\n` + (lines.join("\n") || (q ? `No elements match "${query}".` : "No visible elements.")) + (tail ? "\n" + tail : "");
}

// Resolves a single best visible interactive element matching `query` (for ref-less target actions
// and single-call batch chains), piercing open Shadow DOM and registering its WeakMap ref immediately.
// When Site Memory passes `opts.cached = { sel, role, shadow }`, checks that selector first (<1 ms)
// and auto-heals if the page changed; also returns a stable structural selector (never for sensitive fields).
export function findTarget(query, opts) {
  const { prefer = null, cached = null } = opts || {};
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { ok: false, error: "target query is empty" };
  const K = Symbol.for("remora.refs");
  const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
  const ensureRef = (el) => {
    let id = reg.byEl.get(el);
    if (!id) { id = String(reg.next++); reg.byEl.set(el, id); reg.byId.set(id, new WeakRef(el)); }
    else if (reg.byId.get(id)?.deref?.() !== el) reg.byId.set(id, new WeakRef(el));
    return id;
  };
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],' +
    '[role=combobox],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const vw = innerWidth, vh = innerHeight;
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
  const byIdInRoot = (el, id) => {
    if (!id) return null;
    const root = el.getRootNode?.();
    return (root && typeof root.getElementById === "function" && root.getElementById(id)) || document.getElementById(id);
  };
  const iconNameOf = (el) => {
    const sub = el.querySelector?.("svg title, svg[aria-label], [aria-label], [title], img[alt]");
    if (sub) {
      const t = sub.tagName?.toLowerCase() === "title" ? sub.textContent
        : sub.getAttribute("aria-label") || sub.getAttribute("title") || sub.getAttribute("alt");
      if (t && clean(t)) return clean(t);
    }
    for (const attr of ["data-tooltip", "data-icon", "data-action", "data-testid"]) {
      const v = el.getAttribute(attr);
      if (!v || v.length > 48 || /^[0-9a-f_-]{12,}$/i.test(v)) continue;
      const nice = clean(v.replace(/[-_./]+/g, " "));
      if (nice && /[a-z]{2,}/i.test(nice)) return nice;
    }
    return "";
  };
  const nameOf = (el) => clean(
    el.getAttribute("aria-label") ||
    (el.getAttribute("aria-labelledby") && el.getAttribute("aria-labelledby").trim().split(/\s+/).map((id) => byIdInRoot(el, id)?.innerText || "").join(" ")) ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) ||
    iconNameOf(el) || ""
  ).slice(0, 120);
  const isVis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return typeof el.checkVisibility === "function"
      ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      : (() => { const s = getComputedStyle(el); return s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0"; })();
  };
  const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  const isSensitive = (el) => (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password") ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
      (el.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)));
  const cssEsc = (s) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"));
  const attrEsc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  // Builds a value-free, structural CSS selector for Site Memory. Returns null for sensitive fields
  // or elements without stable structural attributes (so personal contact names / dynamic rows are never cached).
  const buildSelector = (el) => {
    if (!el || isSensitive(el)) return null;
    const root = el.getRootNode?.() || document;
    const isUnique = (sel) => { try { return root.querySelectorAll(sel).length === 1; } catch { return false; } };
    const tag = el.tagName.toLowerCase();
    const shadow = root !== document;
    const testid = el.getAttribute("data-testid");
    if (testid && testid.length <= 64 && !/^[0-9a-f-]{16,}$/i.test(testid)) {
      const sel = `[data-testid="${attrEsc(testid)}"]`;
      if (isUnique(sel)) return { sel, shadow };
    }
    const id = el.getAttribute("id");
    // Skip generated React/framework IDs (:r1:, ember123, long hashes).
    if (id && id.length <= 48 && !/^:|^ember\d|^mui-|^radix-|\d{5,}|^[0-9a-f-]{12,}$/i.test(id)) {
      const sel = `#${cssEsc(id)}`;
      if (isUnique(sel)) return { sel, shadow };
    }
    for (const attr of ["aria-label", "placeholder", "name", "data-icon", "data-action", "data-tooltip"]) {
      const v = el.getAttribute(attr);
      if (!v || v.length > 64) continue;
      const sel = `${tag}[${attr}="${attrEsc(v)}"]`;
      if (isUnique(sel)) return { sel, shadow };
      const role = el.getAttribute("role");
      if (role) {
        const rsel = `[role="${attrEsc(role)}"][${attr}="${attrEsc(v)}"]`;
        if (isUnique(rsel)) return { sel: rsel, shadow };
      }
    }
    return null;
  };
  const qTokens = q.split(/\s+/).filter(Boolean);
  const hasTokens = (s) => !!s && qTokens.every((tok) => s.includes(tok));

  // Fast path (<1 ms): check cached structural selector from Site Memory before walking the DOM.
  if (cached?.sel) {
    let hit = null;
    try {
      if (!cached.shadow) {
        hit = document.querySelector(cached.sel);
      } else {
        const findInShadow = (root) => {
          if (!root) return null;
          if (root.nodeType === 1 && root.shadowRoot) {
            const h = root.shadowRoot.querySelector(cached.sel);
            if (h) return h;
            const deep = findInShadow(root.shadowRoot);
            if (deep) return deep;
          }
          for (let c = root.firstElementChild; c; c = c.nextElementSibling) {
            const h = findInShadow(c);
            if (h) return h;
          }
          return null;
        };
        hit = findInShadow(document.documentElement);
      }
    } catch { hit = null; }
    if (hit && hit.isConnected && isVis(hit) && !(hit.disabled || hit.getAttribute("aria-disabled") === "true")) {
      const role = roleOf(hit), name = nameOf(hit);
      const roleOk = !cached.role || role === cached.role;
      const nameOk = hasTokens(`${role} ${name}`.toLowerCase());
      if (roleOk && nameOk) {
        const ref = ensureRef(hit);
        reg.sigs[ref] = `${role}|${name.slice(0, 100)}`;
        return { ok: true, ref, role, name: name.slice(0, 80), fromCache: true, sel: cached.sel, shadow: !!cached.shadow };
      }
    }
  }

  const PREFER = {
    input: new Set(["textbox", "searchbox", "combobox"]),
    click: new Set(["button", "link", "tab", "menuitem", "option", "checkbox", "radio", "switch"]),
    form: new Set(["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider"]),
  }[prefer] || null;
  let best = null, bestScore = -1, bestRole = "", bestName = "";
  const visit = (root) => {
    if (!root) return;
    if (root.nodeType === 1) {
      if (root.matches(INTERACTIVE)) {
        const tc = root.textContent;
        const quick = (tc && hasTokens(tc.toLowerCase())) ||
          roleOf(root).toLowerCase().includes(q) ||
          ["aria-label", "placeholder", "title", "alt", "data-testid", "data-icon", "data-tooltip", "data-action", "aria-labelledby"].some((a) => root.getAttribute(a)?.toLowerCase().includes(q)) ||
          ((root.tagName === "INPUT" || root.tagName === "SELECT" || root.tagName === "TEXTAREA") && (root.id || root.parentElement?.tagName === "LABEL") && root.labels?.length && root.labels[0]?.textContent?.toLowerCase().includes(q)) ||
          (!!root.firstElementChild && !(tc && tc.trim()) && !!root.querySelector("svg title, svg[aria-label], [aria-label], [title], img[alt]"));
        if (quick) {
          const r = root.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) {
            const vis = typeof root.checkVisibility === "function"
              ? root.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
              : (() => { const s = getComputedStyle(root); return s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0"; })();
            if (vis) {
              const role = roleOf(root), name = nameOf(root), nl = name.toLowerCase(), rl = `${role} ${nl}`;
              let sc = 0;
              if (nl === q) sc = 100;
              else if (nl.startsWith(q)) sc = 82;
              else if (new RegExp(`(^|[^\\p{L}\\p{N}])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(nl)) sc = 72;
              else if (nl.includes(q)) sc = 55;
              else if (rl.includes(q)) sc = 45;
              if (sc > 0) {
                if (r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) sc += 15;
                if (PREFER?.has(role)) sc += 20;
                // Slightly prefer tighter/leaf controls over huge wrapper divs carrying the whole list text.
                if (name.length > q.length * 4 && name.length > 50) sc -= 12;
                if (root.disabled || root.getAttribute("aria-disabled") === "true") sc -= 30;
                if (sc > bestScore) { best = root; bestScore = sc; bestRole = role; bestName = name; }
              }
            }
          }
        }
      }
      if (root.shadowRoot) visit(root.shadowRoot);
    }
    for (let c = root.firstElementChild; c; c = c.nextElementSibling) visit(c);
  };
  visit(document.documentElement || document.body);
  if (!best) return { ok: false };
  const ref = ensureRef(best);
  reg.sigs[ref] = `${bestRole}|${bestName.slice(0, 100)}`;
  const built = buildSelector(best);
  return {
    ok: true, ref, role: bestRole, name: bestName.slice(0, 80), fromCache: false,
    ...(built ? { sel: built.sel, shadow: built.shadow } : {}),
  };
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

// Temporary bridge for MAIN-world actions (upload, HTML5 drag): stamps a one-shot attribute on the
// target element (which the MAIN-world function removes immediately on entry).
export function markTmpRef(ref, token) {
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return false;
  el.setAttribute("data-remora-tmp", token);
  return true;
}

export function clearTmpRef(token) {
  const visit = (root) => {
    if (!root) return false;
    if (root.nodeType === 1) {
      if (root.getAttribute("data-remora-tmp") === token) { root.removeAttribute("data-remora-tmp"); return true; }
      if (root.shadowRoot && visit(root.shadowRoot)) return true;
    }
    for (let c = root.firstElementChild; c; c = c.nextElementSibling) if (visit(c)) return true;
    return false;
  };
  return visit(document.documentElement);
}

export function refCenter(ref, scroll) {
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return null;
  if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// Element box in CSS px (for element screenshots), scrolled into view.
export function refRect(ref) {
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return null;
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

// Main content as text, in pages of maxChars. Without <main>/<article>, page chrome (nav, header,
// footer, aside) is left out. Open Shadow DOM text is included too. Optional `grep` filters lines in-page.
export function pageText(maxChars, offset, fromEnd, grep) {
  const skip = "nav,header,footer,aside,[role=navigation],[role=banner],[role=contentinfo],script,style,noscript";
  const root = document.querySelector("article") || document.querySelector("main") || document.querySelector("[role=main]");
  const hasShadow = (el) => {
    if (!el) return false;
    if (el.shadowRoot) return true;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) if (hasShadow(c)) return true;
    return false;
  };
  const collectDeep = (el, filterChrome) => {
    const chunks = [];
    const vis = (e) => {
      const s = getComputedStyle(e);
      if (s.display === "none" || s.visibility === "hidden") return false;
      const op = parseFloat(s.opacity);
      if (!Number.isNaN(op) && op < 0.05) return false;
      const fs = parseFloat(s.fontSize);
      if (!Number.isNaN(fs) && fs > 0 && fs < 2) return false;
      if (s.clip === "rect(0px, 0px, 0px, 0px)" || s.clipPath === "inset(100%)" || s.clipPath === "inset(50%)") return false;
      if (s.color && s.backgroundColor && s.color === s.backgroundColor && !/rgba\([^)]*,\s*0\s*\)|transparent/i.test(s.backgroundColor)) return false;
      return true;
    };
    const walk = (node, topLevel) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue.trim();
        if (t) chunks.push(t);
        return;
      }
      if (node.nodeType === 1) {
        if (node.matches("script,style,noscript")) return;
        if (topLevel && filterChrome && node.matches(skip)) return;
        if (!vis(node)) return;
        if (node.shadowRoot) walk(node.shadowRoot, false);
      }
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c, false);
    };
    if (root) walk(root, false);
    else for (let c = el?.firstElementChild; c; c = c.nextElementSibling) walk(c, true);
    return chunks.join("\n");
  };
  const hasStealth = (el) => {
    if (!el?.querySelector) return false;
    for (const n of el.querySelectorAll("[style]")) {
      const st = n.getAttribute("style") || "";
      if (/opacity\s*:\s*0(\.0[0-4]?)?\b|font-size\s*:\s*[01](px|pt)?\b|clip(-path)?\s*:|color\s*:/i.test(st)) return true;
    }
    return false;
  };
  let text;
  if (hasShadow(root || document.body) || hasStealth(root || document.body)) {
    text = collectDeep(root || document.body, !root);
  } else if (root) {
    text = root.innerText || "";
  } else {
    text = [...(document.body?.children || [])].filter((c) => !c.matches(skip)).map((c) => c.innerText || "").join("\n");
  }
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (grep) {
    const rawLines = text.split("\n");
    let re = null;
    try { re = new RegExp(String(grep), "i"); } catch { re = null; }
    const needle = String(grep).toLowerCase();
    const keep = new Set();
    for (let i = 0; i < rawLines.length; i++) {
      const hit = re ? re.test(rawLines[i]) : rawLines[i].toLowerCase().includes(needle);
      if (hit) {
        if (i > 0) keep.add(i - 1);
        keep.add(i);
        if (i + 1 < rawLines.length) keep.add(i + 1);
      }
    }
    const matched = [...keep].sort((a, b) => a - b).map((i) => rawLines[i]);
    const joined = matched.join("\n").slice(0, maxChars);
    return `${document.title} | ${location.href}\n[grep "${grep}": ${matched.length} line(s) matched]\n\n${joined || "(no matching lines)"}`;
  }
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
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return { ok: false, error: `ref ${ref} not found; call read_page again` };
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
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return { ok: true };
}

export function scrollRefIntoView(ref) {
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return false;
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  return true;
}

// Resolves once the DOM has been quiet for quietMs (or after maxMs), so change reports see the result.
// Ignores high-frequency churning nodes (tickers, rAF redraws, animations) after 3 mutations so live apps
// don't burn the entire maxMs ceiling on every single click or keystroke.
// Adaptive settle (v2.0): fast-exits after 2 quiet animation frames (~34ms) when no DOM mutations occur
// after an action, while still stretching up to maxMs (re-arming quietMs) during active SPA/React renders.
// Ignores high-frequency churning nodes (tickers, rAF redraws, animations) after 3 mutations.
export function settle(quietMs, maxMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    let timer, maxTimer, sawReal = false, rafId = 0, finished = false;
    const hits = new WeakMap();
    const noisy = new WeakSet();
    const done = () => {
      if (finished) return;
      finished = true;
      mo.disconnect();
      clearTimeout(timer);
      clearTimeout(maxTimer);
      if (rafId) cancelAnimationFrame(rafId);
      resolve(Date.now() - start);
    };
    const mo = new MutationObserver((muts) => {
      let real = false;
      for (const m of muts) {
        const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        if (!t || noisy.has(t)) continue;
        let skip = false;
        for (let p = t.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
          if (noisy.has(p)) { skip = true; break; }
        }
        if (skip) continue;
        const c = (hits.get(t) || 0) + 1;
        hits.set(t, c);
        if (c >= 3) { noisy.add(t); continue; }
        real = true;
      }
      if (real) {
        sawReal = true;
        clearTimeout(timer);
        timer = setTimeout(done, quietMs);
      }
    });
    mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    // Fast-path: if 2 consecutive animation frames pass with zero real mutations, settle immediately!
    const fastCheck = () => {
      rafId = requestAnimationFrame(() => {
        rafId = requestAnimationFrame(() => {
          if (!sawReal) done();
        });
      });
    };
    if (typeof requestAnimationFrame === "function") fastCheck();
    timer = setTimeout(done, quietMs);
    maxTimer = setTimeout(done, maxMs);
  });
}

// Polls for a condition: text present, selector present, or either gone. Pierces open Shadow DOMs. Returns ms waited or -1.
export function waitForCondition(cond, timeoutMs) {
  const hasDeepText = (want) => {
    if ((document.body?.innerText || "").includes(want)) return true;
    const visit = (root) => {
      if (!root) return false;
      for (let n = root.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3 && n.nodeValue?.includes(want)) return true;
        if (n.nodeType === 1) {
          if (n.matches("script,style,noscript")) continue;
          if (n.shadowRoot && visit(n.shadowRoot)) return true;
          if (visit(n)) return true;
        }
      }
      return false;
    };
    return visit(document.body || document.documentElement);
  };
  const hasDeepSel = (sel) => {
    if (document.querySelector(sel)) return true;
    const visit = (root) => {
      if (!root) return false;
      if (root.nodeType === 1) {
        if (root.matches(sel)) return true;
        if (root.shadowRoot && visit(root.shadowRoot)) return true;
      }
      for (let c = root.firstElementChild; c; c = c.nextElementSibling) if (visit(c)) return true;
      return false;
    };
    return visit(document.documentElement);
  };
  const check = () => {
    const hasText = cond.text ? hasDeepText(cond.text) : null;
    const hasSel = cond.selector ? hasDeepSel(cond.selector) : null;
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
  const K = Symbol.for("remora.refs");
  const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
  const getRef = (id) => {
    const wr = reg.byId.get(String(id));
    const el = wr?.deref?.();
    if (el && el.isConnected) return el;
    if (wr) reg.byId.delete(String(id));
    return null;
  };
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],' +
    '[role=combobox],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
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
  const byIdInRoot = (el, id) => {
    if (!id) return null;
    const root = el.getRootNode?.();
    return (root && typeof root.getElementById === "function" && root.getElementById(id)) || document.getElementById(id);
  };
  const iconNameOf = (el) => {
    const sub = el.querySelector?.("svg title, svg[aria-label], [aria-label], [title], img[alt]");
    if (sub) {
      const t = sub.tagName?.toLowerCase() === "title" ? sub.textContent
        : sub.getAttribute("aria-label") || sub.getAttribute("title") || sub.getAttribute("alt");
      if (t && clean(t)) return clean(t);
    }
    for (const attr of ["data-tooltip", "data-icon", "data-action", "data-testid"]) {
      const v = el.getAttribute(attr);
      if (!v || v.length > 48 || /^[0-9a-f_-]{12,}$/i.test(v)) continue;
      const nice = clean(v.replace(/[-_./]+/g, " "));
      if (nice && /[a-z]{2,}/i.test(nice)) return nice;
    }
    return "";
  };
  const nameOf = (el) => clean(
    el.getAttribute("aria-label") ||
    (el.getAttribute("aria-labelledby") && el.getAttribute("aria-labelledby").trim().split(/\s+/).map((id) => byIdInRoot(el, id)?.innerText || "").join(" ")) ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) ||
    iconNameOf(el) || ""
  ).slice(0, 100);
  // Words that tick (12s, 3m) never identify anything.
  const words = (s) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !/^\d+[smhdw]?$/.test(w));
  const want = reg.sigs[ref];
  const el = getRef(ref);
  if (!want) return el ? { ok: true, ref } : { ok: false, error: `ref ${ref} not found; call read_page or find again` };
  const [wantRole, ...rest] = want.split("|");
  const wantName = rest.join("|");
  // Fast path: when the element is still connected with the exact same role & name, skip the full-DOM peer scan.
  if (el && roleOf(el) === wantRole && nameOf(el) === wantName) return { ok: true, ref };
  // Words most elements of this role share ("New Chat", "View") say nothing about which one it is.
  const peers = [];
  const collectPeers = (root) => {
    if (!root) return;
    if (root.nodeType === 1) {
      if (root.matches(INTERACTIVE) && roleOf(root) === wantRole) peers.push(root);
      if (root.shadowRoot) collectPeers(root.shadowRoot);
    }
    for (let c = root.firstElementChild; c; c = c.nextElementSibling) collectPeers(c);
  };
  collectPeers(document.documentElement || document.body);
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
  // Give it a ref of its own in the WeakMap registry (cloned elements never share refs now).
  let bestId = reg.byEl.get(best);
  if (!bestId) {
    bestId = String(reg.next++);
    reg.byEl.set(best, bestId);
    reg.byId.set(bestId, new WeakRef(best));
  } else if (reg.byId.get(bestId)?.deref?.() !== best) {
    reg.byId.set(bestId, new WeakRef(best));
  }
  reg.sigs[bestId] = wantRole + "|" + nameOf(best);
  return { ok: true, ref: bestId, note: `[${ref}] ${now}; used [${bestId}] "${nameOf(best).slice(0, 40)}"` };
}

// Watching for new text and voice/audio media (a chat reply, a result, an error) with a persistent
// MutationObserver and push notification (via CDP Runtime.addBinding when available), so repeat chat
// turns reuse the live observer in <1 ms instead of re-walking 5,000 DOM nodes every message.
export function watchStart(within, opts = {}) {
  const K = Symbol.for("remora.refs");
  const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
  const getRef = (id) => {
    const el = reg?.byId.get(String(id))?.deref?.();
    return el && el.isConnected ? el : null;
  };
  const registerEl = (el) => {
    const oldId = reg.byEl.get(el);
    if (oldId) return oldId;
    const id = String(reg.next++);
    reg.byEl.set(el, id);
    reg.byId.set(id, typeof WeakRef !== "undefined" ? new WeakRef(el) : { deref: () => el });
    return id;
  };
  const up = (n) => n.parentElement || n.getRootNode?.()?.host || null;
  // The panel around an element (the chat pane around a message box): the highest ancestor that is
  // still narrower than most of the window. Replies to what's typed there show up inside it.
  const paneOf = (ref) => {
    const el = ref != null && getRef(ref);
    if (!el) return document.body || document.documentElement;
    let pane = null;
    for (let e = up(el); e && e !== document.body; e = up(e)) {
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
  // Hot reuse: if a sticky watcher is already observing the exact same connected region, advance its
  // baseline from whatever arrived since last turn and clear the fresh delta sets in <1 ms.
  if (old && opts.keepAlive !== false && old.region === region && region.isConnected && old.mos?.length) {
    if (old.fresh.size) {
      const absorb = (root) => {
        if (!root || old.before.size >= 8000) return;
        for (let n = root.firstChild; n && old.before.size < 8000; n = n.nextSibling) {
          if (n.nodeType === 3) {
            const t = clean(n.nodeValue);
            if (t.length >= 1) old.before.add(t.slice(0, 300).replace(TICK, "#"));
          } else if (n.nodeType === 1) {
            if (n.matches("script,style,noscript")) continue;
            if (n.tagName === "AUDIO" || n.tagName === "VIDEO") old.seenMedia.add(n);
            if (n.shadowRoot) absorb(n.shadowRoot);
            absorb(n);
          }
        }
      };
      for (const el of old.fresh) if (el?.isConnected) absorb(el);
      old.fresh.clear();
    }
    for (const m of old.freshMedia || []) old.seenMedia.add(m);
    old.freshMedia?.clear();
    return { ok: true, reused: true };
  }
  if (old) { old.mo?.disconnect(); for (const m of old.mos || []) m.disconnect(); }
  // Replies and results arrive as new elements, or as text in an element that was empty. Recycled
  // list rows (an existing element whose text is swapped for another person's) don't count.
  const fresh = new Set();
  const freshMedia = new Set();
  const seenMedia = new WeakSet();
  const observed = new Set();
  const mos = [];
  let lastPush = 0;
  const notifyPush = () => {
    const fn = window.__remoraWatchPush;
    if (typeof fn !== "function") return;
    const now = performance.now();
    if (now - lastPush < 35) return;
    lastPush = now;
    try { fn("1"); } catch {}
  };
  const scanMedia = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === "AUDIO" || node.tagName === "VIDEO") {
      if (!seenMedia.has(node)) { freshMedia.add(node); registerEl(node); }
    } else if (node.querySelectorAll) {
      for (const m of node.querySelectorAll("audio, video")) {
        if (!seenMedia.has(m)) { freshMedia.add(m); registerEl(m); }
      }
    }
  };
  const onMuts = (muts) => {
    let changed = false;
    for (const m of muts) {
      if (m.type === "characterData") {
        if (!(m.oldValue || "").trim() && m.target.parentElement) { fresh.add(m.target.parentElement); changed = true; }
        continue;
      }
      const had = [...m.removedNodes].map((r) => r.textContent || "").join("").trim();
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) { fresh.add(n); scanMedia(n); observeShadows(n); changed = true; }
        else if (n.nodeType === 3 && !had) { fresh.add(m.target); changed = true; }
      }
    }
    if (changed) notifyPush();
  };
  const attachObs = (target) => {
    if (!target || observed.has(target)) return;
    observed.add(target);
    const mo = new MutationObserver(onMuts);
    mo.observe(target, { subtree: true, childList: true, characterData: true, characterDataOldValue: true });
    mos.push(mo);
  };
  const observeShadows = (root) => {
    if (!root) return;
    if (root.nodeType === 1 && root.shadowRoot) { attachObs(root.shadowRoot); observeShadows(root.shadowRoot); }
    for (let c = root.firstElementChild; c; c = c.nextElementSibling) observeShadows(c);
  };
  attachObs(region);
  observeShadows(region);
  const before = new Set();
  const walkTexts = (root) => {
    if (!root || before.size >= 5000) return;
    for (let n = root.firstChild; n && before.size < 5000; n = n.nextSibling) {
      if (n.nodeType === 3) {
        const t = clean(n.nodeValue);
        if (t.length >= 1) before.add(t.slice(0, 300).replace(TICK, "#"));
      } else if (n.nodeType === 1) {
        if (n.matches("script,style,noscript")) continue;
        if (n.tagName === "AUDIO" || n.tagName === "VIDEO") seenMedia.add(n);
        if (n.shadowRoot) walkTexts(n.shadowRoot);
        walkTexts(n);
      }
    }
  };
  walkTexts(region);
  window.__remoraWatch = { mo: mos[0], mos, fresh, freshMedia, seenMedia, before, region, registerEl };
  return { ok: true, reused: false };
}

// New text and new audio/voice media since watchStart, from new or previously empty elements only.
// Clock text (47s, 11:34 PM) is ignored; "typing…" and "Loading media..." are returned separately so
// the caller can keep waiting past them.
export function watchCollect() {
  const w = window.__remoraWatch;
  if (!w) return { lost: true };
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const TICK = /\b\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)\b( ago)?|\bjust now\b|\b\d{1,2}:\d{2}(\s?[ap]m)?\b/gi;
  const CLOCK = /^(\d+\s?(s|m|h|d|w|sec|min|mins|hr|hrs)( ago)?|just now|now|ago|today|yesterday|\d{1,2}:\d{2}(\s?[ap]m)?|[·•|:\-]|sending\.*|delivered|received|seen|opened|drag\s*&\s*drop to upload|drop files? here)$/i;
  const PENDING_RE = /(typing|is writing|recording audio|loading media|…$)/i;
  const isFresh = (el) => {
    for (let e = el, i = 0; e && i < 24; e = e.parentElement || e.getRootNode?.()?.host, i++) {
      if (w.fresh.has(e)) return true;
      if (e === w.region) break;
    }
    return false;
  };
  const real = [], pending = [], media = [];
  const root = w.region.isConnected ? w.region : document.body;
  if (w.fresh.size) {
    const seen = new Set();
    const walk = (node) => {
      if (!node) return;
      for (let n = node.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          const p = n.parentElement;
          if (!p || !isFresh(p) || p.closest("script,style,noscript")) continue;
          const t = clean(n.nodeValue).slice(0, 300);
          if (!t || CLOCK.test(t) || seen.has(t) || w.before.has(t.replace(TICK, "#"))) continue;
          const r = p.getBoundingClientRect();
          if (!r.width && !r.height) continue;
          seen.add(t);
          (PENDING_RE.test(t) ? pending : real).push(t);
        } else if (n.nodeType === 1) {
          if (n.matches("script,style,noscript")) continue;
          if ((n.tagName === "AUDIO" || n.tagName === "VIDEO") && !w.seenMedia.has(n) && isFresh(n)) {
            w.freshMedia.add(n);
          }
          if (n.shadowRoot) walk(n.shadowRoot);
          walk(n);
        }
      }
    };
    walk(root);
  }
  if (w.freshMedia?.size) {
    for (const el of w.freshMedia) {
      if (!el?.isConnected || w.seenMedia.has(el)) continue;
      const ref = w.registerEl ? w.registerEl(el) : null;
      const kind = el.tagName === "VIDEO" ? "video" : "audio";
      const src = el.currentSrc || el.src || "";
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 10) / 10 : null;
      media.push({ kind, ref, hasSrc: !!src, duration: dur });
    }
  }
  let typing = /typing/i.test(document.title) || pending.some((t) => /typing|is writing|recording audio/i.test(t));
  if (!typing && root?.querySelector) {
    const ind = root.querySelector('[aria-label*="typing" i], [data-testid*="typing" i]');
    if (ind) {
      const r = ind.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) typing = true;
    }
  }
  return { real, pending, media, typing };
}

export function watchStop() {
  const w = window.__remoraWatch;
  if (w) { w.mo?.disconnect(); for (const m of w.mos || []) m.disconnect(); }
  window.__remoraWatch = null;
  return true;
}

// Viewport bounding boxes of visible interactive elements for OffscreenCanvas Set-of-Marks (SoM)
// screenshot annotation — draws numbered [N] pills without ever mutating the host page DOM.
export function collectBoxes(maxBoxes = 70) {
  const K = Symbol.for("remora.refs");
  const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
  const ensureRef = (el) => {
    let id = reg.byEl.get(el);
    if (!id) { id = String(reg.next++); reg.byEl.set(el, id); reg.byId.set(id, new WeakRef(el)); }
    else if (reg.byId.get(id)?.deref?.() !== el) reg.byId.set(id, new WeakRef(el));
    return id;
  };
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true]';
  const vw = innerWidth, vh = innerHeight;
  const out = [];
  const visit = (root) => {
    if (!root || out.length >= maxBoxes) return;
    if (root.nodeType === 1) {
      if (root.matches(INTERACTIVE)) {
        const r = root.getBoundingClientRect();
        if (r.width >= 8 && r.height >= 8 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) {
          const vis = typeof root.checkVisibility === "function"
            ? root.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            : getComputedStyle(root).visibility !== "hidden" && getComputedStyle(root).display !== "none";
          if (vis) {
            out.push({
              ref: ensureRef(root),
              x: Math.round(r.left),
              y: Math.round(r.top),
              w: Math.round(r.width),
              h: Math.round(r.height),
            });
          }
        }
      }
      if (root.shadowRoot) visit(root.shadowRoot);
    }
    for (let c = root.firstElementChild; c && out.length < maxBoxes; c = c.nextElementSibling) visit(c);
  };
  visit(document.body || document.documentElement);
  return out;
}

// Structured zero-JS page extractor: returns compact, token-efficient data for products, tables,
// articles, chat threads, links, or forms (redacting sensitive fields).
export function extractPageData(kind = "article", maxItems = 35) {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const limit = Math.min(Math.max(Number(maxItems) || 35, 1), 100);
  const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  const sensitive = (el) => (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password") ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
      (el.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)));

  if (kind === "table") {
    const tables = [...document.querySelectorAll("table, [role=table], [role=grid]")].slice(0, 5);
    const out = [];
    for (const tbl of tables) {
      const rows = [...tbl.querySelectorAll("tr, [role=row]")].slice(0, limit).map((tr) =>
        [...tr.querySelectorAll("th, td, [role=columnheader], [role=cell], [role=gridcell]")]
          .map((c) => clean(c.innerText || c.textContent).slice(0, 80))
      ).filter((r) => r.some(Boolean));
      if (rows.length) out.push(rows);
    }
    return { kind, url: location.href, count: out.length, tables: out };
  }

  if (kind === "products") {
    const PRICE_PREFIX = /(?:AED|USD|EUR|GBP|SAR|CAD|AUD|\$|€|£)\s?[\d,]+(?:\.\d{1,2})?/i;
    const PRICE_SUFFIX = /(?:^|[\s:(])([\d,]+(?:\.\d{1,2})?\s?(?:AED|USD|EUR|GBP|SAR))\b/i;
    const cards = [...document.querySelectorAll('[data-component-type="s-search-result"], [itemtype*="Product" i], article, li, [class*="product" i], [class*="card" i]')];
    const items = [];
    const seen = new Set();
    for (const c of cards) {
      if (items.length >= limit) break;
      const r = c.getBoundingClientRect();
      if (r.width < 120 || r.height < 80 || r.height > 1200) continue;
      const txt = clean(c.innerText || "");
      if (txt.length < 15 || txt.length > 1500) continue;
      const pm = txt.match(PRICE_PREFIX) || txt.match(PRICE_SUFFIX);
      const priceStr = pm ? (pm[1] || pm[0]).trim() : "";
      if (!priceStr) continue;
      const a = c.querySelector("h2 a, h3 a, a[href*='/dp/'], a[href*='/p/'], a[href*='/product'], a[href*='/shop/'], a[href]");
      const h = c.querySelector("h1, h2, h3, h4, [class*='title' i], [class*='name' i]");
      const title = clean(h?.innerText || a?.innerText || txt.slice(0, 110)).slice(0, 120);
      const href = a?.href || "";
      const key = title.toLowerCase().slice(0, 50) + "|" + priceStr;
      if (!title || seen.has(key)) continue;
      seen.add(key);
      const stock = /out of stock|unavailable|sold out/i.test(txt) ? "out_of_stock"
        : /only \d+ left/i.test(txt) ? txt.match(/only \d+ left/i)[0]
        : /in stock|add to cart|buy now/i.test(txt) ? "in_stock" : "";
      items.push({ title, price: priceStr, ...(stock ? { stock } : {}), ...(href ? { url: href } : {}) });
    }
    return { kind, url: location.href, count: items.length, items };
  }

  if (kind === "links") {
    const out = [];
    const seen = new Set();
    for (const a of document.querySelectorAll("a[href]")) {
      if (out.length >= limit) break;
      if (a.closest("nav, footer")) continue;
      const text = clean(a.innerText || a.getAttribute("aria-label") || "");
      const href = a.href;
      if (!text || !href || !/^https?:/.test(href) || seen.has(href)) continue;
      seen.add(href);
      out.push({ text: text.slice(0, 90), url: href });
    }
    return { kind, url: location.href, count: out.length, links: out };
  }

  if (kind === "chat") {
    const items = [...document.querySelectorAll('[role=listitem], [role=article], li, [class*="message" i]')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 120 && r.height > 12; })
      .map((el) => clean(el.innerText || ""))
      .filter((t) => t.length >= 1 && t.length <= 600);
    const dedup = [];
    for (const t of items) if (dedup[dedup.length - 1] !== t) dedup.push(t);
    return { kind, url: location.href, messages: dedup.slice(-limit), audioElements: document.querySelectorAll("audio").length };
  }

  if (kind === "forms") {
    const fields = [];
    for (const el of document.querySelectorAll("input:not([type=hidden]), select, textarea, [contenteditable=true]")) {
      if (fields.length >= limit) break;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const label = clean(el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.getAttribute("placeholder") || el.name || el.id || "");
      const sec = sensitive(el);
      const val = sec ? (el.value ? "(hidden)" : "") : clean(el.isContentEditable ? el.textContent : el.value).slice(0, 80);
      fields.push({ tag: el.tagName.toLowerCase(), type: el.type || "", label, ...(val ? { value: val } : {}), required: !!el.required });
    }
    return { kind, url: location.href, count: fields.length, fields };
  }

  // Default: "article" — main readable content stripped of nav/footer/cookie boilerplate.
  const main = document.querySelector("article, main, [role=main]") || document.body;
  const clone = main.cloneNode(true);
  for (const bad of clone.querySelectorAll("script,style,noscript,nav,footer,aside,[role=navigation],[aria-hidden=true]")) bad.remove();
  const text = clean(clone.innerText || clone.textContent || "").slice(0, 5000);
  return { kind: "article", title: document.title, url: location.href, text };
}

// Instant captions / subtitle fast-path for Audio v2 (reads HTML5 <track> cues or YouTube caption
// tracks in ~20ms without recording real-time audio!).
export function grabInstantCaptions() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const out = [];
  for (const v of document.querySelectorAll("video, audio")) {
    for (const tr of v.textTracks || []) {
      const cues = tr.cues ? [...tr.cues] : [];
      if (cues.length) {
        const lines = cues.slice(0, 120).map((c) => `[${Math.round(c.startTime)}s] ${clean(c.text)}`).filter(Boolean);
        out.push({ source: "html5_track", label: tr.label || tr.language || "track", lines });
      }
    }
  }
  if (out.length) return { ok: true, tracks: out };
  // Check YouTube player caption track URL if present on youtube.com.
  try {
    const resp = window.ytInitialPlayerResponse;
    const tracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (Array.isArray(tracks) && tracks.length) {
      const pick = tracks.find((t) => /^en/i.test(t.languageCode)) || tracks[0];
      return { ok: true, ytCaptionUrl: pick.baseUrl, language: pick.languageCode, title: document.title };
    }
  } catch {}
  return { ok: false };
}

// WebMCP (2026 agentic web standard) discovery & invocation in MAIN world.
export function webMcpBridge(action = "list", name = "", args = {}) {
  const mc = navigator.modelContext || document.modelContext;
  const tools = [];
  // 1. Declarative WebMCP HTML tools (form[toolname] or [data-webmcp-tool]).
  for (const el of document.querySelectorAll("form[toolname], [data-webmcp-tool]")) {
    const tName = el.getAttribute("toolname") || el.getAttribute("data-webmcp-tool");
    if (!tName) continue;
    const desc = el.getAttribute("tooldescription") || el.getAttribute("aria-label") || "";
    const params = [...el.querySelectorAll("input[name], select[name], textarea[name]")].map((i) => i.name);
    tools.push({ name: tName, description: desc, kind: "declarative", params });
  }
  // 2. Imperative WebMCP registry (navigator.modelContext / document.modelContext).
  const regList = typeof mc?.getTools === "function" ? mc.getTools()
    : Array.isArray(mc?.tools) ? mc.tools
    : mc?._tools instanceof Map ? [...mc._tools.values()] : [];
  for (const t of regList || []) {
    if (t?.name) tools.push({ name: t.name, description: t.description || "", kind: "imperative", inputSchema: t.inputSchema || null });
  }
  if (action === "list") return { ok: true, count: tools.length, tools };
  // Invoke imperative tool first.
  const imp = (regList || []).find((t) => t?.name === name);
  if (imp && typeof imp.execute === "function") {
    return Promise.resolve(imp.execute(args || {})).then((res) => ({ ok: true, kind: "imperative", result: res }), (e) => ({ ok: false, error: String(e?.message || e) }));
  }
  if (typeof mc?.callTool === "function") {
    return Promise.resolve(mc.callTool(name, args || {})).then((res) => ({ ok: true, kind: "imperative", result: res }), (e) => ({ ok: false, error: String(e?.message || e) }));
  }
  // Invoke declarative form tool.
  const form = [...document.querySelectorAll("form[toolname], [data-webmcp-tool]")].find((el) => (el.getAttribute("toolname") || el.getAttribute("data-webmcp-tool")) === name);
  if (form) {
    for (const [k, v] of Object.entries(args || {})) {
      const inp = form.querySelector(`[name="${CSS.escape(k)}"]`);
      if (inp) { inp.value = String(v); inp.dispatchEvent(new Event("input", { bubbles: true })); inp.dispatchEvent(new Event("change", { bubbles: true })); }
    }
    if (typeof form.requestSubmit === "function") form.requestSubmit(); else form.submit();
    return { ok: true, kind: "declarative", submitted: name };
  }
  return { ok: false, error: `WebMCP tool "${name}" not found on this page.` };
}

// Single-hop check for hot-focus fast path: returns whether the intended composer is ALREADY focused,
// editable, non-sensitive, and empty (for safe typing pulse). Avoids 10+ IPC/CDP hops on repeat chat turns.
export function checkFastInput(ref, targetHint) {
  const reg = window[Symbol.for("remora.refs")];
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  const isSensitive = (el) => !!el && (
    (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password") ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
      (el.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)))
  );
  const isEditable = (el) => !!el && el.isConnected && (
    el.isContentEditable ||
    el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|file|image|hidden|range|color)$/i.test(el.type || "text"))
  );
  const isEmpty = (el) => {
    if (!el) return false;
    const v = el.isContentEditable ? (el.textContent || "") : (el.value || "");
    return v.replace(/\u200B|\uFEFF/g, "").trim().length === 0;
  };
  if (!isEditable(a)) return { focused: false, secret: isSensitive(a), empty: false };
  const secret = isSensitive(a);
  if (ref != null) {
    const want = reg?.byId.get(String(ref))?.deref?.();
    const ok = !!want && want.isConnected && (a === want || want.contains(a));
    return { focused: ok, ref: ok ? String(ref) : null, secret, empty: isEmpty(a) };
  }
  if (targetHint) {
    const q = String(targetHint).trim().toLowerCase();
    const hay = [
      a.getAttribute("aria-label"), a.getAttribute("placeholder"),
      a.getAttribute("data-placeholder"), a.getAttribute("title"), a.name,
    ].filter(Boolean).join(" ").toLowerCase();
    const ok = !!q && (hay.includes(q) || q.includes(hay) && hay.length >= 3);
    const id = ok ? (reg?.byEl.get(a) || null) : null;
    return { focused: ok, ref: id, secret, empty: isEmpty(a) };
  }
  return { focused: true, ref: reg?.byEl.get(a) || null, secret, empty: isEmpty(a) };
}

// Is the field "type" writes to (the ref, else the focused element, inside shadow roots too) one whose value
// Remora never repeats back? Same rule as snapshotPage's sensitive(), so the receipt can leave out even the
// length of the text.
export function focusedSensitive(ref) {
  const reg = window[Symbol.for("remora.refs")];
  let a = ref != null ? reg?.byId.get(String(ref))?.deref?.() : document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a || !a.isConnected) return false;
  const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  return (a.tagName === "INPUT" && (a.type || "").toLowerCase() === "password") ||
    (/^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) &&
      (a.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)));
}

// Records what refs looked like in a change report the agent was shown ([[ref, "role|name"], ...]).
export function rememberSigs(pairs) {
  const K = Symbol.for("remora.refs");
  const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
  for (const [ref, sig] of pairs) reg.sigs[ref] = sig;
  return true;
}

// Is the element under (x, y) still the ref, still showing what the agent saw? Run right before a
// debugger click presses, so a list that moved can't turn the click into a click on someone else.
export function hitCheck(ref, x, y) {
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return { ok: false, why: "gone" };
  let hit = document.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
  let inside = false;
  for (let n = hit; n; n = n.parentNode || n.host) if (n === el) { inside = true; break; }
  if (!inside) return { ok: false, why: "something else is under the pointer" };
  // Also what it shows: a list can swap the row's content between the ref check and the press, and
  // a click on the wrong person is worse than a refused one.
  const want = reg?.sigs?.[ref];
  if (!want) return { ok: true };
  const first = (s) => (s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !/^\d+[smhdw]?$/.test(w))[0] || "");
  const wantName = want.split("|").slice(1).join("|");
  const byIdInRoot = (id) => {
    const root = el.getRootNode?.();
    return (root && typeof root.getElementById === "function" && root.getElementById(id)) || document.getElementById(id);
  };
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const iconNameOf = (e) => {
    const sub = e.querySelector?.("svg title, svg[aria-label], [aria-label], [title], img[alt]");
    if (sub) {
      const t = sub.tagName?.toLowerCase() === "title" ? sub.textContent
        : sub.getAttribute("aria-label") || sub.getAttribute("title") || sub.getAttribute("alt");
      if (t && clean(t)) return clean(t);
    }
    for (const attr of ["data-tooltip", "data-icon", "data-action", "data-testid"]) {
      const v = e.getAttribute(attr);
      if (!v || v.length > 48 || /^[0-9a-f_-]{12,}$/i.test(v)) continue;
      const nice = clean(v.replace(/[-_./]+/g, " "));
      if (nice && /[a-z]{2,}/i.test(nice)) return nice;
    }
    return "";
  };
  // Same naming rules as snapshotPage, so labels (checkboxes), alt text, placeholders and icon labels compare equal.
  const nowName = clean(
    el.getAttribute("aria-label") ||
    (el.getAttribute("aria-labelledby") && el.getAttribute("aria-labelledby").trim().split(/\s+/).map((id) => byIdInRoot(id)?.innerText || "").join(" ")) ||
    (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute("alt") || el.getAttribute("title") || el.getAttribute("placeholder") ||
    (el.tagName === "INPUT" && ["submit", "button"].includes(el.type) ? el.value : "") ||
    (el.tagName === "SELECT" ? [...el.options].map((o) => o.text).join(" ") : el.innerText) ||
    iconNameOf(el) || ""
  ).slice(0, 100);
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

// Phase 3: Live Core Web Vitals & resource timing telemetry (cross-browser: Chromium, Firefox, Safari).
export function collectPerfMetrics() {
  const nav = performance.getEntriesByType?.("navigation")?.[0] || null;
  const paints = performance.getEntriesByType?.("paint") || [];
  const fcp = paints.find((p) => p.name === "first-contentful-paint")?.startTime ?? null;
  const fp = paints.find((p) => p.name === "first-paint")?.startTime ?? null;
  let lcp = null;
  try {
    const lcpEntries = performance.getEntriesByType?.("largest-contentful-paint") || [];
    if (lcpEntries.length) lcp = lcpEntries[lcpEntries.length - 1].startTime;
  } catch {}
  let cls = 0;
  try {
    for (const e of performance.getEntriesByType?.("layout-shift") || []) {
      if (!e.hadRecentInput) cls += e.value || 0;
    }
  } catch {}
  let longTasks = 0, longTaskMs = 0;
  try {
    for (const e of performance.getEntriesByType?.("longtask") || []) {
      longTasks++;
      longTaskMs += e.duration || 0;
    }
  } catch {}
  const resources = (performance.getEntriesByType?.("resource") || [])
    .filter((r) => r.duration > 0)
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 5)
    .map((r) => ({
      name: String(r.name || "").slice(0, 80),
      type: r.initiatorType || "other",
      ms: Math.round(r.duration),
      kb: r.transferSize ? Math.round(r.transferSize / 102.4) / 10 : null,
    }));
  const r1 = (v) => (v != null && Number.isFinite(v) ? Math.round(v) : null);
  const mem = performance.memory ? {
    usedHeapMB: Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10,
    totalHeapMB: Math.round((performance.memory.totalJSHeapSize / 1048576) * 10) / 10,
  } : null;
  return {
    url: location.href,
    title: document.title,
    vitals: {
      ttfbMs: nav ? r1(nav.responseStart - nav.requestStart) : null,
      fpMs: r1(fp),
      fcpMs: r1(fcp),
      lcpMs: r1(lcp),
      cls: Math.round(cls * 1000) / 1000,
      domReadyMs: nav ? r1(nav.domContentLoadedEventEnd) : null,
      loadMs: nav ? r1(nav.loadEventEnd) : null,
    },
    longTasks: { count: longTasks, totalMs: Math.round(longTaskMs) },
    domNodes: document.querySelectorAll("*").length,
    ...(mem ? { memory: mem } : {}),
    slowestResources: resources,
  };
}

// Phase 3: Instant WCAG Accessibility Audit returning compact issues with live [N] refs.
export function runA11yAudit() {
  const KEY = Symbol.for("remora.refs");
  const reg = window[KEY] || (window[KEY] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: new Map() });
  const ensureRef = (el) => {
    let id = reg.byEl.get(el);
    if (!id) { id = String(reg.next++); reg.byEl.set(el, id); reg.byId.set(id, new WeakRef(el)); }
    return id;
  };
  const issues = [];
  const push = (rule, severity, message, el = null) => {
    if (issues.length >= 60) return;
    issues.push({ rule, severity, message, ...(el ? { ref: ensureRef(el) } : {}) });
  };
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity) > 0.05;
  };
  if (!document.documentElement.getAttribute("lang")?.trim()) push("html-lang", "serious", "<html> is missing a lang attribute");
  if (!document.title?.trim()) push("doc-title", "moderate", "Document has no <title>");
  if (!document.querySelector("main, [role=main]")) push("landmark-main", "moderate", "Page has no <main> landmark");

  // Missing alt on visible non-decorative images
  for (const img of document.querySelectorAll("img")) {
    if (!vis(img)) continue;
    if (img.getAttribute("aria-hidden") === "true" || img.getAttribute("role") === "presentation" || img.getAttribute("role") === "none") continue;
    if (!img.hasAttribute("alt")) push("img-alt", "serious", `<img> missing alt (${(img.getAttribute("src") || "").slice(0, 48)})`, img);
  }

  // Unlabeled interactive controls
  const hasName = (el) => {
    if ((el.getAttribute("aria-label") || "").trim()) return true;
    if ((el.getAttribute("aria-labelledby") || "").trim()) return true;
    if ((el.getAttribute("title") || "").trim()) return true;
    if ((el.getAttribute("placeholder") || "").trim()) return true;
    if (el.labels?.length && [...el.labels].some((l) => (l.innerText || "").trim())) return true;
    if ((el.innerText || "").trim()) return true;
    if (el.querySelector?.("img[alt]:not([alt='']), svg title, [aria-label]")) return true;
    return false;
  };
  for (const el of document.querySelectorAll("button, a[href], input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]), select, textarea")) {
    if (!vis(el) || el.getAttribute("aria-hidden") === "true") continue;
    if (!hasName(el)) push("control-name", "critical", `<${el.tagName.toLowerCase()}> has no accessible name`, el);
  }

  // Heading hierarchy skips
  let prevH = 0;
  for (const h of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    if (!vis(h)) continue;
    const lvl = Number(h.tagName[1]);
    if (prevH && lvl > prevH + 1) push("heading-order", "moderate", `Heading skips from h${prevH} to h${lvl}: "${(h.innerText || "").trim().slice(0, 40)}"`, h);
    prevH = lvl;
  }

  // Duplicate IDs
  const idCounts = new Map();
  for (const el of document.querySelectorAll("[id]")) {
    const id = el.id;
    if (!id) continue;
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  for (const [id, cnt] of idCounts) {
    if (cnt > 1) push("duplicate-id", "moderate", `Duplicate id="${id}" appears ${cnt} times`);
  }

  // WCAG AA contrast ratio check (sampled up to 120 visible text elements)
  const parseRgba = (str) => {
    const m = String(str || "").match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i);
    if (!m) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] != null ? Number(m[4]) : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const effectiveBg = (el) => {
    for (let p = el; p; p = p.parentElement) {
      const c = parseRgba(getComputedStyle(p).backgroundColor);
      if (c && c.a >= 0.85) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  let checkedContrast = 0;
  for (const el of document.querySelectorAll("p, span, a, button, label, h1, h2, h3, h4, li, td, th")) {
    if (checkedContrast >= 120) break;
    if (!vis(el) || el.children.length > 0) continue;
    const txt = (el.innerText || "").trim();
    if (txt.length < 2) continue;
    checkedContrast++;
    const s = getComputedStyle(el);
    const fg = parseRgba(s.color);
    const bg = effectiveBg(el);
    if (!fg || !bg || fg.a < 0.85) continue;
    const l1 = lum(fg), l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const px = parseFloat(s.fontSize) || 14;
    const bold = Number(s.fontWeight) >= 700 || s.fontWeight === "bold";
    const minRatio = (px >= 24 || (bold && px >= 18.66)) ? 3.0 : 4.5;
    if (ratio < minRatio) {
      push("color-contrast", "serious", `Low contrast ${ratio.toFixed(2)}:1 (need ${minRatio}:1) on "${txt.slice(0, 32)}"`, el);
    }
  }

  const bySeverity = { critical: 0, serious: 0, moderate: 0 };
  for (const i of issues) bySeverity[i.severity] = (bySeverity[i.severity] || 0) + 1;
  const penalty = bySeverity.critical * 18 + bySeverity.serious * 10 + bySeverity.moderate * 4;
  return {
    ok: true,
    url: location.href,
    score: Math.max(0, 100 - penalty),
    totalIssues: issues.length,
    bySeverity,
    issues,
  };
}

// In-page virtualized/container scroller (v3.0): strides through a scrollable container or document
// until `until` text appears or the bottom/top is reached, without burning extra LLM turns.
export async function scrollUntil({ until, direction = "down", ref = null, maxSteps = 25 } = {}) {
  const reg = window[Symbol.for("remora.refs")];
  let scroller = null;
  if (ref != null) {
    const el = reg?.byId.get(String(ref))?.deref?.();
    for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
      const st = getComputedStyle(cur);
      if (/(auto|scroll|overlay)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight + 8) {
        scroller = cur;
        break;
      }
    }
  }
  if (!scroller) {
    const docScroll = (document.scrollingElement || document.documentElement);
    if (docScroll.scrollHeight > innerHeight + 20) scroller = docScroll;
    else {
      let best = null, bestArea = 0;
      for (const el of document.querySelectorAll("div, main, section, ul, ol, [role=list], [role=listbox], [role=grid]")) {
        const st = getComputedStyle(el);
        if (!/(auto|scroll|overlay)/.test(st.overflowY)) continue;
        if (el.scrollHeight <= el.clientHeight + 20) continue;
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) { bestArea = area; best = el; }
      }
      scroller = best || docScroll;
    }
  }
  let re = null;
  try { re = new RegExp(String(until), "i"); } catch { re = null; }
  const needle = String(until || "").toLowerCase();
  const hasMatch = () => {
    const txt = (scroller.innerText || document.body?.innerText || "");
    return re ? re.test(txt) : txt.toLowerCase().includes(needle);
  };
  if (hasMatch()) return { found: true, steps: 0, y: Math.round(scroller.scrollTop), h: Math.round(scroller.scrollHeight) };
  const dir = direction === "up" ? -1 : 1;
  const stride = Math.max(180, Math.round((scroller.clientHeight || innerHeight) * 0.8));
  let steps = 0;
  let stuck = 0;
  for (let i = 0; i < Math.min(Math.max(1, maxSteps), 200); i++) {
    const prev = scroller.scrollTop;
    scroller.scrollTop = prev + dir * stride;
    steps++;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 18));
    if (hasMatch()) return { found: true, steps, y: Math.round(scroller.scrollTop), h: Math.round(scroller.scrollHeight) };
    if (Math.abs(scroller.scrollTop - prev) < 2) {
      stuck++;
      if (stuck >= 2) break;
    } else stuck = 0;
  }
  return { found: false, steps, y: Math.round(scroller.scrollTop), h: Math.round(scroller.scrollHeight) };
}

// Captures sibling text order around a dragged ref so drag() can report the new reordered list.
export function listOrderOf(ref) {
  const reg = window[Symbol.for("remora.refs")];
  const el = reg?.byId.get(String(ref))?.deref?.();
  if (!el || !el.isConnected) return null;
  let item = el;
  for (let p = el, i = 0; p && i < 4; p = p.parentElement, i++) {
    if (p.parentElement && p.parentElement.children.length >= 2 && p.parentElement.children.length <= 30) {
      const sameTag = [...p.parentElement.children].filter((c) => c.tagName === p.tagName).length;
      if (sameTag >= 2) { item = p; break; }
    }
  }
  const parent = item.parentElement;
  if (!parent || parent.children.length < 2 || parent.children.length > 30) return null;
  return [...parent.children].map((c) => (c.innerText || c.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40)).filter(Boolean);
}
