// Functions injected into pages with chrome.scripting.executeScript.
// Each must be self-contained (no closures over module scope).

export function snapshotPage(filter, query, maxChars) {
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
  ).slice(0, 120);

  let next = window.__gxNextRef || 1;
  const inter = new Set(document.querySelectorAll(INTERACTIVE));
  const nodes = filter === "all" ? document.querySelectorAll(INTERACTIVE + "," + CONTENT) : inter;
  const vw = innerWidth, vh = innerHeight;
  const q = query ? query.toLowerCase() : null;
  const lines = [];
  let size = 0, truncated = false;

  for (const el of nodes) {
    if (!visible(el)) continue;
    let line;
    if (inter.has(el)) {
      if (!el.dataset.gxRef) el.dataset.gxRef = String(next++);
      const role = roleOf(el);
      line = `[ref_${el.dataset.gxRef}] ${role} "${nameOf(el)}"`;
      if (role === "link" && el.getAttribute("href")) line += ` href=${el.getAttribute("href").slice(0, 150)}`;
      if (["textbox", "combobox", "searchbox"].includes(role) && el.value) line += ` value="${String(el.value).slice(0, 80)}"`;
      if (el.type === "checkbox" || el.type === "radio") line += el.checked ? " (checked)" : " (unchecked)";
      if (el.disabled) line += " (disabled)";
    } else {
      const text = el.tagName === "IMG" ? el.alt : clean(el.innerText);
      if (!text) continue;
      line = `${roleOf(el)}: ${text.slice(0, 200)}`;
    }
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) line += " (offscreen)";
    if (q && !line.toLowerCase().includes(q)) continue;
    if (size + line.length > maxChars) { truncated = true; break; }
    lines.push(line);
    size += line.length + 1;
  }
  window.__gxNextRef = next;
  const frames = document.querySelectorAll("iframe").length;
  return (
    `URL: ${location.href}\nTitle: ${document.title}\nViewport: ${vw}x${vh}, scrollY ${Math.round(scrollY)} of ${document.documentElement.scrollHeight}\n` +
    (frames ? `Note: ${frames} iframe(s) not included.\n` : "") +
    "\n" + (lines.join("\n") || (q ? `No elements match "${query}".` : "No visible elements.")) +
    (truncated ? "\n...[truncated]" : "")
  );
}

export function refCenter(ref, scroll) {
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
  if (!el) return null;
  if (scroll) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

export function pageText(maxChars) {
  const root = document.querySelector("article") || document.querySelector("main") || document.body;
  const text = (root?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return `URL: ${location.href}\nTitle: ${document.title}\n\n` + (text.length > maxChars ? text.slice(0, maxChars) + "\n...[truncated]" : text);
}

export function setValue(ref, value) {
  const el = document.querySelector(`[data-gx-ref="${ref}"]`);
  if (!el) return { ok: false, error: `ref_${ref} not found; call read_page again` };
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
    return { ok: false, error: `ref_${ref} is a ${el.tagName.toLowerCase()}, not a form field` };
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
