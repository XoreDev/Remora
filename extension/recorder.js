// Remora Phase 4: Human-Demonstrated 0-Token Workflow Recorder (injected strictly on demand).
// Captures user clicks and non-sensitive form inputs as parameterized semantic steps ({{var}}),
// strictly skipping password/OTP/card fields, with a tiny Shadow-DOM status pill.
(() => {
  const KEY = Symbol.for("remora.recorder");
  if (window[KEY]) return;

  const SECRET_RE = /^(current-password|new-password|one-time-code|cc-.+)$/i;
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const slug = (s, fallback) => {
    const out = clean(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 28);
    return out || fallback;
  };
  const isSensitive = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").trim().split(/\s+/);
    return ac.some((t) => SECRET_RE.test(t));
  };
  const labelOf = (el) => {
    if (!el || el.nodeType !== 1) return "";
    const aria = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder");
    if (clean(aria)) return clean(aria).slice(0, 64);
    if (el.labels?.length) {
      const lt = clean(el.labels[0].innerText);
      if (lt) return lt.slice(0, 64);
    }
    if (el.tagName === "INPUT" && ["submit", "button"].includes((el.type || "").toLowerCase())) return clean(el.value).slice(0, 64);
    const txt = clean(el.innerText || el.textContent);
    if (txt) return txt.slice(0, 64);
    return clean(el.getAttribute("name") || el.id || "").slice(0, 48);
  };

  const state = { active: false, steps: [], defaults: {}, usedVars: new Set(), stopRequested: false };
  let pillHost = null;

  function uniqueVar(base) {
    let name = base;
    let n = 2;
    while (state.usedVars.has(name)) name = `${base}_${n++}`;
    state.usedVars.add(name);
    return name;
  }

  function renderPill() {
    if (!state.active) {
      if (pillHost) { pillHost.remove(); pillHost = null; }
      return;
    }
    if (!pillHost || !pillHost.isConnected) {
      pillHost = document.createElement("div");
      pillHost.id = "__remora_rec_pill";
      pillHost.style.cssText = "position:fixed;bottom:14px;right:14px;z-index:2147483647;pointer-events:auto;";
      const sh = pillHost.attachShadow({ mode: "open" });
      sh.innerHTML = `<style>
        .pill{display:flex;align-items:center;gap:8px;padding:7px 11px;border-radius:999px;background:#141418;color:#f4f4f6;
        border:1px solid rgba(239,68,68,.65);box-shadow:0 8px 24px rgba(0,0,0,.45);font:12px/1.2 system-ui,-apple-system,sans-serif;}
        .dot{width:8px;height:8px;border-radius:50%;background:#ef4444;}
        button{border:0;border-radius:999px;padding:3px 9px;background:#dc2626;color:#fff;font:inherit;font-weight:600;cursor:pointer;}
      </style><div class="pill"><span class="dot"></span><span id="txt">Rec: 0 steps</span><button id="stop" type="button">Stop</button></div>`;
      sh.getElementById("stop").addEventListener("click", (e) => {
        e.stopPropagation();
        state.stopRequested = true;
        stop();
      });
      (document.documentElement || document.body).appendChild(pillHost);
    }
    const txt = pillHost.shadowRoot?.getElementById("txt");
    if (txt) txt.textContent = `Rec: ${state.steps.length} step${state.steps.length === 1 ? "" : "s"}`;
  }

  const CLICKABLE = 'button,a[href],[role="button"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],summary';
  function onClick(ev) {
    if (!state.active) return;
    if (pillHost && ev.composedPath?.().includes(pillHost)) return;
    const raw = ev.target?.nodeType === 1 ? ev.target : ev.target?.parentElement;
    const el = raw?.closest?.(CLICKABLE);
    if (!el || isSensitive(el)) return;
    const target = labelOf(el);
    if (!target) return;
    const last = state.steps[state.steps.length - 1];
    if (last && last.tool === "click" && last.args?.target === target && Date.now() - (last._at || 0) < 400) return;
    state.steps.push({ tool: "click", args: { target }, _at: Date.now() });
    renderPill();
  }

  function onInputCommit(ev) {
    if (!state.active) return;
    const el = ev.target;
    if (!el || el.nodeType !== 1 || isSensitive(el)) return;
    const tag = el.tagName;
    if (!["INPUT", "TEXTAREA", "SELECT"].includes(tag) && !el.isContentEditable) return;
    const type = (el.type || "").toLowerCase();
    if (["submit", "button", "reset", "file", "hidden"].includes(type)) return;
    const target = labelOf(el);
    if (!target) return;
    const val = type === "checkbox" || type === "radio" ? !!el.checked : (el.isContentEditable ? clean(el.textContent) : String(el.value ?? ""));
    if (val === "" && type !== "checkbox") return;
    const last = state.steps[state.steps.length - 1];
    if (last && last._el === el) {
      const vName = last._varName;
      state.defaults[vName] = val;
      return;
    }
    const vName = uniqueVar(slug(target, `field_${state.steps.length + 1}`));
    state.defaults[vName] = val;
    if (tag === "SELECT" || type === "checkbox" || type === "radio") {
      state.steps.push({ tool: "form_input", args: { target, value: `{{${vName}}}` }, _el: el, _varName: vName, _at: Date.now() });
    } else {
      state.steps.push({ tool: "type", args: { target, text: `{{${vName}}}`, clear: true }, _el: el, _varName: vName, _at: Date.now() });
    }
    renderPill();
  }

  function start() {
    if (state.active) return status();
    state.active = true;
    state.stopRequested = false;
    state.steps = [];
    state.defaults = {};
    state.usedVars.clear();
    document.addEventListener("click", onClick, true);
    document.addEventListener("change", onInputCommit, true);
    renderPill();
    return status();
  }

  function drain() {
    const steps = state.steps.map(({ tool, args }) => ({ tool, args }));
    const defaults = { ...state.defaults };
    state.steps = [];
    state.defaults = {};
    return { steps, defaults };
  }

  function stop() {
    state.active = false;
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("change", onInputCommit, true);
    renderPill();
    return { ...drain(), stopRequested: state.stopRequested };
  }

  function status() {
    return { active: state.active, count: state.steps.length, stopRequested: state.stopRequested };
  }

  Object.defineProperty(window, KEY, {
    value: { start, stop, drain, status },
    configurable: false,
  });
})();
