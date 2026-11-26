// Runs in the page's own world at document_start when the dom driver is in use
// (browsers without a debugger). Keeps the last 500 console lines and errors for console_messages.
(() => {
  const KEY = Symbol.for("remora.console");
  if (window[KEY]) return;
  const buf = [];
  const fmt = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack || String(v);
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  const push = (level, text, url) => {
    buf.push({ level, text: String(text).slice(0, 2000), url, ts: new Date().toISOString() });
    if (buf.length > 500) buf.shift();
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    console[level] = function (...args) {
      try { push(level === "warn" ? "warning" : level, args.map(fmt).join(" ")); } catch {}
      return orig.apply(this, args);
    };
  }
  addEventListener("error", (e) => {
    if (e.target && e.target !== window) push("error", `Failed to load ${e.target.src || e.target.href || e.target.tagName}`);
    // Firefox stacks don't repeat the message, Chromium's do: keep both without doubling it.
    else {
      const stack = e.error?.stack || "";
      push("error", stack.includes(e.message.replace(/^Uncaught /, "")) ? stack : `${e.message}\n${stack}`.trim(), e.filename);
    }
  }, true);
  addEventListener("unhandledrejection", (e) => push("error", "Unhandled rejection: " + fmt(e.reason)));
  Object.defineProperty(window, KEY, {
    value: { dump(clear) { const out = buf.slice(); if (clear) buf.length = 0; return out; } },
  });
})();

// Native alert/confirm/prompt freeze the page, and without a debugger an extension can't answer them.
// Replaced while the dom driver is in use: they answer at once (Cancel unless the action passed
// dialog:"accept") and are reported with the action's result.
(() => {
  const KEY = Symbol.for("remora.dialog");
  if (window[KEY]) return;
  const state = { answer: null, seen: [] };
  const note = (type, message, answered) => {
    state.seen.push({ type, message: String(message ?? "").slice(0, 500), answered });
    if (state.seen.length > 20) state.seen.shift();
  };
  window.alert = function (message) { note("alert", message, "OK"); };
  window.confirm = function (message) {
    const ok = state.answer?.accept === true;
    note("confirm", message, ok ? "OK" : "Cancel");
    return ok;
  };
  window.prompt = function (message, def) {
    const ok = state.answer?.accept === true;
    const value = ok ? String(state.answer.text ?? def ?? "") : null;
    note("prompt", message, ok ? "OK" : "Cancel"); // the answer itself is never repeated back
    return value;
  };
  Object.defineProperty(window, KEY, {
    value: {
      arm(answer) { state.answer = answer; state.seen.length = 0; },
      take() { const out = state.seen.slice(); state.seen.length = 0; state.answer = null; return out; },
    },
  });
})();

// Network capture for the network tool when there's no debugger: fetch and XMLHttpRequest calls with
// status, timing and (small, text) response bodies. Other resources come from the Performance API.
(() => {
  const KEY = Symbol.for("remora.network");
  if (window[KEY]) return;
  const log = [];
  let seq = 0;
  const BODY_MAX = 20000;
  const add = (e) => { e.id = "p" + ++seq; log.push(e); if (log.length > 300) log.shift(); return e; };
  const textish = (type) => /json|text|xml|javascript|form-urlencoded|graphql/i.test(type || "");
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return String(u); } };
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      const url = abs(input instanceof Request ? input.url : input);
      const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
      const e = add({ method, url, type: "fetch", t0: performance.now() });
      return origFetch.apply(this, arguments).then((res) => {
        Object.assign(e, { status: res.status, mime: res.headers.get("content-type") || "", ms: Math.round(performance.now() - e.t0) });
        const len = Number(res.headers.get("content-length")) || 0;
        if (textish(e.mime) && (!len || len <= BODY_MAX)) res.clone().text().then((t) => { e.size = t.length; e.body = t.slice(0, BODY_MAX); }, () => {});
        else e.size = len || undefined;
        return res;
      }, (err) => { Object.assign(e, { failed: String(err?.message || err), ms: Math.round(performance.now() - e.t0) }); throw err; });
    };
  }
  const XHR = window.XMLHttpRequest?.prototype;
  if (XHR) {
    const open = XHR.open, send = XHR.send;
    XHR.open = function (method, url) { this.__remoraNet = { method: String(method).toUpperCase(), url: abs(url), type: "xhr" }; return open.apply(this, arguments); };
    XHR.send = function () {
      const meta = this.__remoraNet;
      if (meta) {
        const e = add({ ...meta, t0: performance.now() });
        this.addEventListener("loadend", () => {
          e.ms = Math.round(performance.now() - e.t0);
          if (!this.status) { e.failed = "network error"; return; }
          e.status = this.status;
          e.mime = this.getResponseHeader("content-type") || "";
          if ((this.responseType === "" || this.responseType === "text") && textish(e.mime)) {
            e.size = this.responseText.length;
            if (e.size <= BODY_MAX) e.body = this.responseText;
          }
        });
      }
      return send.apply(this, arguments);
    };
  }
  Object.defineProperty(window, KEY, {
    value: {
      dump(clear) {
        const out = log.map(({ t0, ...e }) => e);
        // Everything else the page loaded (images, scripts, styles): from resource timing.
        const seen = new Set(out.map((e) => e.url));
        for (const r of performance.getEntriesByType("resource")) {
          if (seen.has(r.name) || r.initiatorType === "fetch" || r.initiatorType === "xmlhttprequest") continue;
          out.push({ id: "r" + Math.round(r.startTime), method: "GET", url: r.name, type: r.initiatorType, status: r.responseStatus || undefined,
            size: r.transferSize || r.encodedBodySize || undefined, ms: Math.round(r.duration), at: r.startTime });
        }
        if (clear) { log.length = 0; performance.clearResourceTimings(); }
        return out;
      },
    },
  });
})();
