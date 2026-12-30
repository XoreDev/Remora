// Remora on-demand Shadow-DOM page overlay (v3.0):
//   1. Live Visual Presence: smooth crimson focus frame, gliding cursor dot, and auto-fading
//      status pill ("Remora · Clicking ... · Alt+Shift+P to pause"), auto-masked during screenshots.
//   2. Target Lens ("Point & Pick", Alt+Shift+E): hover-to-pick any element (pierces Shadow DOM,
//      ArrowUp widens to parent, ArrowDown narrows to child, Esc cancels, blocks click leakage).
//   3. ask_user Banner & Action Shield Card: clean 1-click human handoff / approval UI.
// Injected strictly on demand and cleans itself up cleanly when idle.
(() => {
  const KEY = Symbol.for("remora.overlay");
  if (window[KEY]?.v === 5) return;
  try { window[KEY]?.stopLens?.(); } catch {}

  let lastCursor = null;
  let cursorAnim = null;
  let cursorFadeTimer = null;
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
        0% { opacity: 0.92; transform: scale(0.97); box-shadow: 0 0 0 2px #e11d48, 0 0 18px rgba(225,29,72,0.5); }
        65% { opacity: 0.72; transform: scale(1.01); box-shadow: 0 0 0 2.5px #e11d48, 0 0 22px rgba(225,29,72,0.3); }
        100% { opacity: 0; transform: scale(1.03); box-shadow: 0 0 0 1px rgba(225,29,72,0); }
      }
      @keyframes remoraRipple {
        0% { opacity: 0.85; transform: translate(-50%, -50%) scale(0.28); }
        100% { opacity: 0; transform: translate(-50%, -50%) scale(2.4); }
      }
      @keyframes remoraTrail {
        0% { opacity: 0.48; transform: translate(-50%, -50%) scale(1); }
        100% { opacity: 0; transform: translate(-50%, -50%) scale(0.25); }
      }
      @keyframes remoraPillIn {
        from { opacity: 0; transform: translateY(6px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .halo {
        position: fixed; border-radius: 8px; pointer-events: none;
        background: rgba(225, 29, 72, 0.08);
        animation: remoraHalo 520ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      .cursor-wrap {
        position: fixed; left: 0; top: 0; pointer-events: none;
        will-change: transform, opacity;
        transition: opacity 260ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .cursor-wrap.out { opacity: 0; }
      .cursor-inner {
        position: relative;
        transform-origin: 2px 2px;
        transition: transform 110ms cubic-bezier(0.22, 1, 0.36, 1);
        filter: drop-shadow(0 4px 10px rgba(225, 29, 72, 0.5)) drop-shadow(0 1px 2px rgba(0, 0, 0, 0.55));
      }
      .cursor-inner.pressing { transform: scale(0.82); }
      .cursor-svg { display: block; width: 22px; height: 22px; }
      .cursor-tag {
        position: absolute; left: 16px; top: 17px; white-space: nowrap;
        font: 600 10.5px/1.2 system-ui, -apple-system, Segoe UI, sans-serif;
        letter-spacing: 0.01em; color: #fff;
        background: linear-gradient(135deg, #e11d48, #be123c);
        border: 1px solid rgba(255, 255, 255, 0.28);
        border-radius: 999px; padding: 2.5px 8px;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
      }
      .cursor-ripple {
        position: fixed; width: 24px; height: 24px; border-radius: 50%;
        pointer-events: none; border: 2px solid #fb7185;
        background: rgba(225, 29, 72, 0.16);
        box-shadow: 0 0 14px rgba(225, 29, 72, 0.5);
        animation: remoraRipple 440ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
      }
      .cursor-trail {
        position: fixed; width: 8px; height: 8px; border-radius: 50%;
        pointer-events: none; background: rgba(225, 29, 72, 0.55);
        box-shadow: 0 0 10px rgba(225, 29, 72, 0.5);
        animation: remoraTrail 260ms ease-out forwards;
      }
      .pill {
        position: fixed; bottom: 16px; right: 16px; pointer-events: none;
        display: flex; align-items: center; gap: 8px;
        font: 600 12px/1.3 system-ui, -apple-system, Segoe UI, sans-serif;
        background: rgba(18, 18, 22, 0.92); color: #f4f4f6;
        border: 1px solid rgba(225, 29, 72, 0.55); border-radius: 999px;
        padding: 7px 13px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
        animation: remoraPillIn 160ms ease forwards;
        transition: opacity 260ms ease, transform 260ms ease;
      }
      .pill.out { opacity: 0; transform: translateY(6px); }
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
        pointer-events: auto; display: flex; align-items: center; gap: 10px;
        font: 600 12px/1.3 system-ui, -apple-system, Segoe UI, sans-serif;
        background: rgba(15, 23, 42, 0.94); color: #f8fafc;
        border: 1px solid #38bdf8; border-radius: 999px; padding: 6px 10px 6px 14px;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      }
      .lens-cancel {
        flex: none; border: 0; border-radius: 999px; padding: 3px 9px;
        font: 600 11px/1.2 system-ui, -apple-system, Segoe UI, sans-serif;
        background: rgba(225, 29, 72, 0.9); color: #fff; cursor: pointer;
      }
      .lens-cancel:hover { filter: brightness(1.12); }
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
    if (!host.shadowRoot.querySelector(".halo, .card, .pill, .cursor-wrap, .cursor-ripple, .cursor-trail, .lens-box, .lens-bar")) {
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
    pill.classList.remove("out");
    pill.querySelector(".pill-text").textContent = String(label || "Remora active").slice(0, 60);
    clearTimeout(pillTimer);
    clearTimeout(cursorFadeTimer);
    pillTimer = setTimeout(() => {
      const root = document.getElementById("__remora_overlay_host")?.shadowRoot;
      const p = root?.querySelector(".pill");
      const c = root?.querySelector(".cursor-wrap");
      if (p) p.classList.add("out");
      if (c) c.classList.add("out");
      cursorFadeTimer = setTimeout(() => {
        if (p?.classList.contains("out")) p.remove();
        if (c?.classList.contains("out")) c.remove();
        cleanupIfIdle();
      }, 300);
    }, 2600);
  }

  function spawnRipple(host, x, y) {
    const r = document.createElement("div");
    r.className = "cursor-ripple";
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    host.shadowRoot.appendChild(r);
    setTimeout(() => { r.remove(); cleanupIfIdle(); }, 460);
  }

  function spawnTrail(host, x, y) {
    const t = document.createElement("div");
    t.className = "cursor-trail";
    t.style.left = `${x}px`;
    t.style.top = `${y}px`;
    host.shadowRoot.appendChild(t);
    setTimeout(() => { t.remove(); cleanupIfIdle(); }, 280);
  }

  function ensureCursor(host, startX, startY) {
    let wrap = host.shadowRoot.querySelector(".cursor-wrap");
    if (wrap) {
      wrap.classList.remove("out");
      return wrap;
    }
    wrap = document.createElement("div");
    wrap.className = "cursor-wrap out";
    wrap.style.transform = `translate3d(${startX}px, ${startY}px, 0)`;
    const inner = document.createElement("div");
    inner.className = "cursor-inner";
    inner.innerHTML = `<svg class="cursor-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4.2 2.8L19.6 11.1C20.6 11.6 20.4 13.1 19.3 13.4L13.1 15.0L10.2 20.6C9.7 21.6 8.2 21.4 8.0 20.3L3.1 4.1C2.8 3.2 3.4 2.4 4.2 2.8Z" fill="#e11d48" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/></svg><span class="cursor-tag">Remora</span>`;
    wrap.appendChild(inner);
    host.shadowRoot.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.remove("out"));
    return wrap;
  }

  function glideCursor(host, tx, ty, kind, verb) {
    if (cursorAnim?.raf) cancelAnimationFrame(cursorAnim.raf);
    const sx = cursorAnim ? cursorAnim.x : (lastCursor ? lastCursor.x : Math.min(innerWidth - 24, tx + 110));
    const sy = cursorAnim ? cursorAnim.y : (lastCursor ? lastCursor.y : Math.min(innerHeight - 24, ty + 85));
    const wrap = ensureCursor(host, sx, sy);
    const inner = wrap.querySelector(".cursor-inner");
    const tag = wrap.querySelector(".cursor-tag");
    if (tag) tag.textContent = verb ? `Remora · ${verb}` : "Remora";

    const dx = tx - sx;
    const dy = ty - sy;
    const dist = Math.hypot(dx, dy);

    // Quadratic Bezier control point gives a natural hand-curved sweep instead of robotic linear motion.
    const nx = dist > 1 ? -dy / dist : 0;
    const ny = dist > 1 ? dx / dist : 0;
    const bend = Math.min(46, Math.max(8, dist * 0.14)) * (dx >= 0 ? -1 : 1);
    const cx = (sx + tx) / 2 + nx * bend;
    const cy = (sy + ty) / 2 + ny * bend;

    const dur = Math.min(440, Math.max(200, Math.round(180 + dist * 0.28)));
    const t0 = performance.now();
    let lastTrailAt = 0;

    const state = { x: sx, y: sy, raf: 0 };
    cursorAnim = state;

    const onArrive = () => {
      state.x = tx;
      state.y = ty;
      lastCursor = { x: tx, y: ty };
      wrap.style.transform = `translate3d(${tx}px, ${ty}px, 0) rotate(0deg)`;
      if (kind === "click" || kind === "drag") {
        inner.classList.add("pressing");
        spawnRipple(host, tx, ty);
        setTimeout(() => inner.classList.remove("pressing"), 115);
      }
      if (cursorAnim === state) cursorAnim = null;
    };

    if (dist < 4) {
      onArrive();
      return;
    }

    const step = (now) => {
      const u = Math.min(1, (now - t0) / dur);
      // Smooth quintic ease-out: quick launch, silky damped landing.
      const ease = 1 - Math.pow(1 - u, 3.6);
      const inv = 1 - ease;
      const x = inv * inv * sx + 2 * inv * ease * cx + ease * ease * tx;
      const y = inv * inv * sy + 2 * inv * ease * cy + ease * ease * ty;
      // Subtle velocity-coupled bank/tilt while sweeping, smoothly settling back to 0 deg on arrival.
      const vx = x - state.x;
      const tilt = Math.max(-11, Math.min(11, vx * 0.55)) * (1 - ease);
      state.x = x;
      state.y = y;
      wrap.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) rotate(${tilt.toFixed(1)}deg)`;

      if (dist > 60 && u > 0.08 && u < 0.85 && now - lastTrailAt > 42) {
        lastTrailAt = now;
        spawnTrail(host, x + 2, y + 2);
      }
      if (u < 1) {
        state.raf = requestAnimationFrame(step);
      } else {
        onArrive();
      }
    };
    state.raf = requestAnimationFrame(step);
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

    const tx = Math.round(rect.x + rect.width / 2);
    const ty = Math.round(rect.y + rect.height / 2);
    const verb = kind === "type" ? "Typing" : kind === "drag" ? "Dragging" : kind === "hover" ? "Hovering" : "Clicking";
    glideCursor(host, tx, ty, kind, verb);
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
    if (s.token) {
      const cur = lensPending.get(s.token);
      if (cur && cur.status === "waiting") lensPending.set(s.token, { status: "cancelled" });
    }
    window.removeEventListener("mousemove", s.onMove, true);
    window.removeEventListener("pointerdown", s.blockEvent, true);
    window.removeEventListener("mousedown", s.blockEvent, true);
    window.removeEventListener("mouseup", s.blockEvent, true);
    window.removeEventListener("click", s.onClick, true);
    window.removeEventListener("contextmenu", s.onContextMenu, true);
    window.removeEventListener("keydown", s.onKey, true);
    document.removeEventListener("keydown", s.onKey, true);
    s.box?.remove();
    s.tag?.remove();
    s.bar?.remove();
    lensState = null;
    cleanupIfIdle();
    return true;
  }

  const lensPending = new Map();

  function startLens({ token, message = "Click any element to pick (Up/Down resize, Esc or right-click to cancel)" } = {}) {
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
    const barMsg = document.createElement("span");
    barMsg.textContent = message;
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "lens-cancel";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      lensPending.set(tok, { status: "cancelled" });
      stopLens();
    });
    bar.append(barMsg, cancelBtn);
    host.shadowRoot.append(box, tag, bar);

    let current = null;
    const history = [];

    const isOverlayTarget = (ev) => ev.target?.id === "__remora_overlay_host" || ev.composedPath?.().includes(bar);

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
      if (isOverlayTarget(ev)) return;
      const el = deepElementAt(ev.clientX, ev.clientY);
      if (!el || el.id === "__remora_overlay_host") return;
      history.length = 0;
      paint(el);
    };

    const blockEvent = (ev) => {
      if (isOverlayTarget(ev)) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      ev.stopPropagation();
    };

    const onContextMenu = (ev) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      lensPending.set(tok, { status: "cancelled" });
      stopLens();
    };

    const onClick = (ev) => {
      if (isOverlayTarget(ev)) return;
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
    lensState = { token: tok, box, tag, bar, onMove, blockEvent, onClick, onContextMenu, onKey };
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("pointerdown", blockEvent, true);
    window.addEventListener("mousedown", blockEvent, true);
    window.addEventListener("mouseup", blockEvent, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("keydown", onKey, true);
    return { started: true, token: tok };
  }

  function pollLens(token) {
    const st = lensPending.get(token);
    if (!st) return { status: "gone" };
    if (st.status !== "waiting") { lensPending.delete(token); return st; }
    return st;
  }

  Object.defineProperty(window, KEY, {
    value: { v: 5, flashHalo, showPill, setHidden, showCard, pollCard, dismissCard, startLens, pollLens, stopLens },
    configurable: true,
  });
})();
