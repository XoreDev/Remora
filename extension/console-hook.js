// Runs in the page's own world at document_start when the dom driver is in use
// (browsers without a debugger). Keeps the last 500 console lines and errors for console_messages.
(() => {
  const KEY = Symbol.for("agent-bridge.console");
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
