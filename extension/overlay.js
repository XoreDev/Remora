// Remora on-demand Shadow-DOM page overlay:
//   1. Ghost Halo: subtle 450ms crimson highlight ring on clicked/typed elements (zero layout shift).
//   2. ask_user Banner: clean human-in-the-loop handoff card with "Done — Resume AI" & "Pause".
//   3. Action Shield Card: explicit 1-click approval before sensitive uploads/payments/deletions.
// Injected strictly on demand and cleans itself up cleanly when idle.
(() => {
  const KEY = Symbol.for("remora.overlay");
  if (window[KEY]) return;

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
        0% { opacity: 0.95; transform: scale(0.96); box-shadow: 0 0 0 2px #ef4444, 0 0 18px rgba(239,68,68,0.55); }
        65% { opacity: 0.75; transform: scale(1.01); box-shadow: 0 0 0 3px #ef4444, 0 0 22px rgba(239,68,68,0.35); }
        100% { opacity: 0; transform: scale(1.03); box-shadow: 0 0 0 1px rgba(239,68,68,0); }
      }
      .halo {
        position: fixed; border-radius: 6px; pointer-events: none;
        background: rgba(239, 68, 68, 0.08);
        animation: remoraHalo 460ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      .card {
        position: fixed; top: 16px; right: 16px; width: 340px; max-width: calc(100vw - 32px);
        pointer-events: auto; font: 13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif;
        background: #141418; color: #f4f4f6; border: 1px solid rgba(239,68,68,0.55);
        border-radius: 12px; padding: 14px 16px; box-shadow: 0 16px 40px rgba(0,0,0,0.45);
        display: grid; gap: 10px;
      }
      .head { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 13px; }
      .badge {
        font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em;
        padding: 2px 7px; border-radius: 999px; background: rgba(239,68,68,0.18); color: #fca5a5;
        border: 1px solid rgba(239,68,68,0.4);
      }
      .msg { color: #d4d4dc; font-size: 13px; margin: 0; word-break: break-word; }
      .row { display: flex; gap: 8px; }
      button {
        flex: 1; border: 0; border-radius: 8px; padding: 8px 10px; font: inherit; font-weight: 600;
        cursor: pointer; transition: filter 120ms ease;
      }
      button:hover { filter: brightness(1.1); }
      .primary { background: #dc2626; color: #fff; }
      .secondary { background: #23232b; color: #e4e4ec; box-shadow: inset 0 0 0 1px #363642; }
    `;
    shadow.appendChild(style);
    (document.documentElement || document.body).appendChild(host);
    return host;
  }

  function cleanupIfIdle() {
    const host = document.getElementById("__remora_overlay_host");
    if (!host?.shadowRoot) return;
    if (!host.shadowRoot.querySelector(".halo, .card")) host.remove();
  }

  function flashHalo(rect, kind = "click") {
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
    setTimeout(() => { el.remove(); cleanupIfIdle(); }, 480);
    return true;
  }

  // Interactive prompt/handoff card. Stores resolution in window[KEY].pending[token] so background.js
  // can poll or resolve cleanly without needing persistent content-script message bridges.
  const pending = new Map();

  function showCard({ token, badge = "Remora", title = "Needs your input", message = "", primaryLabel = "Done — Resume AI", secondaryLabel = "Cancel" }) {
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

  Object.defineProperty(window, KEY, {
    value: { flashHalo, showCard, pollCard, dismissCard },
    configurable: false,
  });
})();
