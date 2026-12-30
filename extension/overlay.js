// Remora on-demand Shadow-DOM page overlay (v3.0):
//   1. Live Visual Presence: smooth crimson focus frame, gliding cursor dot, and auto-fading
//      status pill ("Remora · Clicking ... · Alt+Shift+P to pause"), auto-masked during screenshots.
//   2. Target Lens ("Point & Pick", Alt+Shift+E): hover-to-pick any element (pierces Shadow DOM,
//      ArrowUp widens to parent, ArrowDown narrows to child, Esc cancels, blocks click leakage).
//   3. ask_user Banner & Action Shield Card: clean 1-click human handoff / approval UI.
// Injected strictly on demand and cleans itself up cleanly when idle.
(() => {
  const KEY = Symbol.for("remora.overlay");
  if (window[KEY]?.v === 3) return;

  let lastCursor = null;
  let pillTimer = null;
  let hiddenForShot = false;

  function ensureHost() {
    let host = document.getElementById("__remora_overlay_host");
    if (host && host.isConnected && host.shadowRoot) return host;
    host = document.createElement("div");
    host.id = "__remora_overlay_host";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      @keyframes remoraHalo {
        0% { opacity: 0.96; transform: scale(0.96); box-shadow: 0 0 0 2px #e11d48, 0 0 18px rgba(225,29,72,0.55); }
        65% { opacity: 0.78; transform: scale(1.01); box-shadow: 0 0 0 3px #e11d48, 0 0 22px rgba(225,29,72,0.35); }
        100% { opacity: 0; transform: scale(1.03); box-shadow: 0 0 0 1px rgba(225,29,72,0); }
      }
      @keyframes remoraPillIn {
        from { opacity: 0; transform: translateY(6px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .halo {
        position: fixed; border-radius: 7px; pointer-events: none;
        background: rgba(225, 29, 72, 0.09);
        animation: remoraHalo 520ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      .cursor {
        position: fixed; width: 14px; height: 14px; margin: -7px 0 0 -7px;
        border-radius: 50%; pointer-events: none;
        background: #e11d48; border: 2px solid #fff;
        box-shadow: 0 2px 10px rgba(225, 29, 72, 0.65);
        transition: left 180ms cubic-bezier(0.22, 1, 0.36, 1), top 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
      }
      .pill {
        position: fixed; bottom: 16px; right: 16px; pointer-events: none;
        display: flex; align-items: center; gap: 8px;
        font: 600 12px/1.3 system-ui, -apple-system, Segoe UI, sans-serif;
        background: rgba(18, 18, 22, 0.92); color: #f4f4f6;
        border: 1px solid rgba(225, 29, 72, 0.55); border-radius: 999px;
        padding: 7px 13px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
        animation: remoraPillIn 160ms ease forwards;
      }
      .pill-dot {
        width: 7px; height: 7px; border-radius: 50%; background: #e11d48;
        box-shadow: 0 0 8px #e11d48;
      }
      .pill-hint { color: #a1a1aa; font-weight: 500; font-size: 11px; }
      .lens-box {
        position: fixed; pointer-events: none; border-radius: 6px;
        border: 2px solid #38bdf8; background: rgba(56, 189, 248, 0.14);
        box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.7), 0 0 16px rgba(56, 189, 248, 0.35);
        transition: left 60ms ease, top 60ms ease, width 60ms ease, height 60ms ease;
      }
      .lens-tag {
        position: fixed; pointer-events: none;
        font: 600 11px/1.3 ui-monospace, SFMono-Regular, Consolas, monospace;
        background: #0f172a; color: #e0f2fe; border: 1px solid #38bdf8;
        border-radius: 6px; padding: 3px 8px; max-width: 340px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45);
      }
      .lens-bar {
        position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
        pointer-events: none; font: 600 12px/1.3 system-ui, -apple-system, Segoe UI, sans-serif;
        background: rgba(15, 23, 42, 0.94); color: #f8fafc;
        border: 1px solid #38bdf8; border-radius: 999px; padding: 7px 14px;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      }
      .card {
        position: fixed; top: 16px; right: 16px; width: 340px; max-width: calc(100vw - 32px);
        pointer-events: auto; font: 13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif;
        background: #141418; color: #f4f4f6; border: 1px solid rgba(225,29,72,0.55);
        border-radius: 12px; padding: 14px 16px; box-shadow: 0 16px 40px rgba(0,0,0,0.45);
        display: grid; gap: 10px;
      }
      .head { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 13px; }
      .badge {
        font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em;
        padding: 2px 7px; border-radius: 999px; background: rgba(225,29,72,0.18); color: #fda4af;
        border: 1px solid rgba(225,29,72,0.4);
      }
      .msg { color: #d4d4dc; font-size: 13px; margin: 0; word-break: break-word; }
      .row { display: flex; gap: 8px; }
      button {
        flex: 1; border: 0; border-radius: 8px; padding: 8px 10px; font: inherit; font-weight: 600;
        cursor: pointer; transition: filter 120ms ease;
      }
      button:hover { filter: brightness(1.1); }
      .primary { background: #e11d48; color: #fff; }
      .secondary { background: #23232b; color: #e4e4ec; box-shadow: inset 0 0 0 1px #363642; }
    `;
    shadow.appendChild(style);
    if (hiddenForShot) host.style.visibility = "hidden";
    (document.documentElement || document.body).appendChild(host);
    return host;
  }

  function cleanupIfIdle() {
    const host = document.getElementById("__remora_overlay_host");
    if (!host?.shadowRoot) return;
    if (!host.shadowRoot.querySelector(".halo, .card, .pill, .cursor, .lens-box, .lens-bar")) {
      host.remove();
    }
  }

  function setHidden(flag) {
    hiddenForShot = !!flag;
    const host = document.getElementById("__remora_overlay_host");
    if (host) host.style.visibility = hiddenForShot ? "hidden" : "visible";
    return true;
  }

  function showPill(label) {
    const host = ensureHost();
    let pill = host.shadowRoot.querySelector(".pill");
    if (!pill) {
      pill = document.createElement("div");
      pill.className = "pill";
      const dot = document.createElement("span");
      dot.className = "pill-dot";
      const text = document.createElement("span");
      text.className = "pill-text";
      const hint = document.createElement("span");
      hint.className = "pill-hint";
      hint.textContent = "Alt+Shift+P pause";
      pill.append(dot, text, hint);
      host.shadowRoot.appendChild(pill);
    }
    pill.querySelector(".pill-text").textContent = String(label || "Remora active").slice(0, 60);
    clearTimeout(pillTimer);
    pillTimer = setTimeout(() => {
      const p = document.getElementById("__remora_overlay_host")?.shadowRoot?.querySelector(".pill");
      if (p) p.remove();
      const c = document.getElementById("__remora_overlay_host")?.shadowRoot?.querySelector(".cursor");
      if (c) c.remove();
      cleanupIfIdle();
    }, 1800);
  }

  function flashHalo(rect, kind = "click", label = "") {
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return false;
    const host = ensureHost();
    const el = document.createElement("div");
    el.className = "halo";
    const pad = kind === "type" ? 3 : 4;
    el.style.left = `${Math.max(0, rect.x - pad)}px`;
    el.style.top = `${Math.max(0, rect.y - pad)}px`;
    el.style.width = `${Math.max(12, rect.width + pad * 2)}px`;
    el.style.height = `${Math.max(12, rect.height + pad * 2)}px`;
    host.shadowRoot.appendChild(el);
    setTimeout(() => { el.remove(); cleanupIfIdle(); }, 540);

    // Gliding cursor dot
    const tx = Math.round(rect.x + rect.width / 2);
    const ty = Math.round(rect.y + rect.height / 2);
    let cur = host.shadowRoot.querySelector(".cursor");
    if (!cur) {
      cur = document.createElement("div");
      cur.className = "cursor";
      cur.style.left = `${lastCursor ? lastCursor.x : tx}px`;
      cur.style.top = `${lastCursor ? lastCursor.y : ty}px`;
      host.shadowRoot.appendChild(cur);
    }
    requestAnimationFrame(() => {
      cur.style.left = `${tx}px`;
      cur.style.top = `${ty}px`;
    });
    lastCursor = { x: tx, y: ty };

    const verb = kind === "type" ? "Typing" : kind === "drag" ? "Dragging" : kind === "hover" ? "Hovering" : "Clicking";
    showPill(label ? `Remora · ${verb} ${label}` : `Remora · ${verb}`);
    return true;
  }

  // Interactive prompt/handoff card
  const pending = new Map();

  function showCard({ token, badge = "Remora", title = "Needs your input", message = "", primaryLabel = "Done - Resume AI", secondaryLabel = "Cancel" }) {
    const host = ensureHost();
    for (const old of host.shadowRoot.querySelectorAll(".card")) old.remove();
    pending.set(token, { status: "waiting", choice: null });
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", title);

    const head = document.createElement("div");
    head.className = "head";
    const b = document.createElement("span");
    b.className = "badge";
    b.textContent = badge;
    const t = document.createElement("span");
    t.textContent = title;
    head.append(b, t);

    const msg = document.createElement("p");
    msg.className = "msg";
    msg.textContent = message;

    const row = document.createElement("div");
    row.className = "row";
    const btnOk = document.createElement("button");
    btnOk.className = "primary";
    btnOk.textContent = primaryLabel;
    const btnNo = document.createElement("button");
    btnNo.className = "secondary";
    btnNo.textContent = secondaryLabel;

    const finish = (choice) => {
      pending.set(token, { status: "done", choice });
      card.remove();
      cleanupIfIdle();
    };
    btnOk.addEventListener("click", () => finish("ok"));
    btnNo.addEventListener("click", () => finish("cancel"));

    row.append(btnOk, btnNo);
    card.append(head, msg, row);
    host.shadowRoot.appendChild(card);
    return { shown: true, token };
  }

  function pollCard(token) {
    const st = pending.get(token);
    if (!st) return { status: "gone" };
    if (st.status === "done") { pending.delete(token); return st; }
    return st;
  }

  function dismissCard(token) {
    pending.delete(token);
    const host = document.getElementById("__remora_overlay_host");
    if (host?.shadowRoot) {
      for (const old of host.shadowRoot.querySelectorAll(".card")) old.remove();
      cleanupIfIdle();
    }
    return true;
  }

  // Target Lens ("Point & Pick", Alt+Shift+E / Side Panel / MCP ask_user pick_element)
  let lensState = null;

  function deepElementAt(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) return `#${el.id}`;
    const parts = [];
    for (let cur = el, d = 0; cur && cur.nodeType === 1 && cur !== document.body && d < 5; cur = cur.parentElement, d++) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id && /^[a-zA-Z][\w-]*$/.test(cur.id)) { parts.unshift(`#${cur.id}`); break; }
      const dt = cur.getAttribute("data-testid") || cur.getAttribute("aria-label");
      if (dt && dt.length <= 40) {
        const attr = cur.hasAttribute("data-testid") ? "data-testid" : "aria-label";
        parts.unshift(`${seg}[${attr}="${dt.replace(/"/g, '\\"')}"]`);
        break;
      }
      if (cur.parentElement) {
        const same = [...cur.parentElement.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) seg += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(seg);
    }
    return parts.join(" > ");
  }

  function stopLens() {
    if (!lensState) return false;
    const s = lensState;
    window.removeEventListener("mousemove", s.onMove, true);
    window.removeEventListener("pointerdown", s.blockEvent, true);
    window.removeEventListener("mousedown", s.blockEvent, true);
    window.removeEventListener("mouseup", s.blockEvent, true);
    window.removeEventListener("click", s.onClick, true);
    window.removeEventListener("keydown", s.onKey, true);
    s.box?.remove();
    s.tag?.remove();
    s.bar?.remove();
    lensState = null;
    cleanupIfIdle();
    return true;
  }

  const lensPending = new Map();

  function startLens({ token, message = "Click any element to pick it (Up = parent, Down = child, Esc = cancel)" } = {}) {
    stopLens();
    const tok = token || `lens-${Date.now().toString(36)}`;
    const host = ensureHost();
    const box = document.createElement("div");
    box.className = "lens-box";
    box.style.display = "none";
    const tag = document.createElement("div");
    tag.className = "lens-tag";
    tag.style.display = "none";
    const bar = document.createElement("div");
    bar.className = "lens-bar";
    bar.textContent = message;
    host.shadowRoot.append(box, tag, bar);

    let current = null;
    const history = [];

    const paint = (el) => {
      if (!el || !el.isConnected) return;
      current = el;
      const r = el.getBoundingClientRect();
      box.style.display = "block";
      box.style.left = `${Math.max(0, r.left - 2)}px`;
      box.style.top = `${Math.max(0, r.top - 2)}px`;
      box.style.width = `${Math.max(8, r.width + 4)}px`;
      box.style.height = `${Math.max(8, r.height + 4)}px`;
      const role = el.getAttribute("role") || el.tagName.toLowerCase();
      const label = (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 40);
      tag.textContent = label ? `${role} "${label}"` : role;
      tag.style.display = "block";
      tag.style.left = `${Math.max(8, Math.min(innerWidth - 220, r.left))}px`;
      tag.style.top = `${r.top > 34 ? r.top - 28 : Math.min(innerHeight - 30, r.bottom + 6)}px`;
    };

    const onMove = (ev) => {
      const el = deepElementAt(ev.clientX, ev.clientY);
      if (!el || el.id === "__remora_overlay_host") return;
      history.length = 0;
      paint(el);
    };

    const blockEvent = (ev) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      ev.stopPropagation();
    };

    const onClick = (ev) => {
      blockEvent(ev);
      const el = current || deepElementAt(ev.clientX, ev.clientY);
      if (!el || el.id === "__remora_overlay_host") return;
      const r = el.getBoundingClientRect();
      const K = Symbol.for("remora.refs");
      const reg = window[K] || (window[K] = { next: 1, byId: new Map(), byEl: new WeakMap(), sigs: {} });
      let refId = reg.byEl.get(el);
      if (!refId) { refId = String(reg.next++); reg.byEl.set(el, refId); reg.byId.set(refId, new WeakRef(el)); }
      const role = el.getAttribute("role") || el.tagName.toLowerCase();
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200);
      const name = (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || text).slice(0, 100);
      lensPending.set(tok, {
        status: "done",
        picked: {
          ref: Number(refId),
          tag: el.tagName.toLowerCase(),
          role,
          name,
          text,
          selector: buildSelector(el),
          rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
          url: location.href,
          title: document.title,
        },
      });
      stopLens();
    };

    const onKey = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        lensPending.set(tok, { status: "cancelled" });
        stopLens();
      } else if (ev.key === "ArrowUp" && current) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        const parent = current.parentElement || current.getRootNode?.()?.host;
        if (parent && parent !== document.documentElement) {
          history.push(current);
          paint(parent);
        }
      } else if (ev.key === "ArrowDown" && history.length) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        paint(history.pop());
      }
    };

    lensPending.set(tok, { status: "waiting" });
    lensState = { token: tok, box, tag, bar, onMove, blockEvent, onClick, onKey };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("pointerdown", blockEvent, true);
    window.addEventListener("mousedown", blockEvent, true);
    window.addEventListener("mouseup", blockEvent, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKey, true);
    return { started: true, token: tok };
  }

  function pollLens(token) {
    const st = lensPending.get(token);
    if (!st) return { status: "gone" };
    if (st.status !== "waiting") { lensPending.delete(token); return st; }
    return st;
  }

  Object.defineProperty(window, KEY, {
    value: { v: 3, flashHalo, showPill, setHidden, showCard, pollCard, dismissCard, startLens, pollLens, stopLens },
    configurable: true,
  });
})();
