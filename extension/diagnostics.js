// Console and network recording for ONE tab the user chose in the popup, for a limited time (the
// diagnostics grant in background.js). Injected into that tab's page world only while the grant lasts,
// never registered for every page. Used where there's no debugger (Firefox, Safari, or Chromium with
// the "Page events" input method); Chromium's debugger records the same through CDP instead.
//
// It keeps metadata by default (method, URL, status, type, size, time; console level and text). Response
// bodies only when the user also ticked "Include response bodies": text responses, read up to 20 kB from
// a clone of the stream and then cancelled, so a large or endless response is never read to the end.
// Bounded: 300 requests, 500 console lines (2,000 characters each), 1 MB of bodies in all.
// stop() ends it: the wrappers go back to the originals where nothing wrapped them since, and otherwise
// pass straight through; the buffers are emptied. Clearing never touches the site's own Resource Timing.
(() => {
  const KEY = Symbol.for("remora.diag");
  if (window[KEY]) return;
  const MAX_REQ = 300, MAX_LOG = 500, MAX_TEXT = 2000, BODY_MAX = 20_000, BODIES_MAX = 1_000_000;
  const st = { on: false, bodies: false, since: 0, until: 0, seq: 0, net: [], log: [], bodyBytes: 0 };
  const live = () => st.on && Date.now() < st.until;
  const textish = (type) => /json|text|xml|javascript|form-urlencoded|graphql/i.test(type || "");
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return String(u); } };
  const addNet = (e) => {
    e.id = "p" + ++st.seq;
    st.net.push(e);
    if (st.net.length > MAX_REQ) { const old = st.net.shift(); st.bodyBytes -= old.body?.length || 0; }
    return e;
  };
  const keepBody = (e, text) => {
    const t = text.slice(0, BODY_MAX);
    while (st.net.length && st.bodyBytes + t.length > BODIES_MAX) {
      const victim = st.net.find((x) => x.body != null);
      if (!victim) break;
      st.bodyBytes -= victim.body.length;
      victim.body = undefined;
      victim.bodyDropped = true;
    }
    e.body = t;
    e.truncated = text.length > BODY_MAX || undefined;
    st.bodyBytes += t.length;
  };
  // Reads at most BODY_MAX bytes of a clone, then cancels it (the page's own copy is unaffected).
  async function sample(res, e) {
    const reader = res.clone().body?.getReader?.();
    if (!reader) return;
    const dec = new TextDecoder();
    let text = "", bytes = 0, more = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        text += dec.decode(value, { stream: true });
        if (bytes >= BODY_MAX) { more = true; break; }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    if (!live()) return;
    keepBody(e, text);
    if (more) e.truncated = true;
    e.size = e.size ?? (more ? undefined : bytes);
  }

  const ours = {};
  const orig = { fetch: window.fetch, log: {} };
  if (orig.fetch) {
    ours.fetch = function (input, init) {
      if (!live()) return orig.fetch.apply(this, arguments);
      const url = abs(input instanceof Request ? input.url : input);
      const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
      const e = addNet({ method, url, type: "fetch", t0: performance.now() });
      return orig.fetch.apply(this, arguments).then((res) => {
        const len = Number(res.headers.get("content-length")) || undefined;
        Object.assign(e, { status: res.status, mime: res.headers.get("content-type") || "", ms: Math.round(performance.now() - e.t0), size: len });
        if (st.bodies && textish(e.mime) && !(len > BODY_MAX * 50)) sample(res, e).catch(() => {});
        return res;
      }, (err) => { Object.assign(e, { failed: String(err?.message || err), ms: Math.round(performance.now() - e.t0) }); throw err; });
    };
  }
  const XHR = window.XMLHttpRequest?.prototype;
  if (XHR) {
    orig.open = XHR.open; orig.send = XHR.send;
    ours.open = function (method, url) {
      if (live()) this.__remoraDiag = { method: String(method).toUpperCase(), url: abs(url), type: "xhr" };
      return orig.open.apply(this, arguments);
    };
    ours.send = function () {
      const meta = this.__remoraDiag;
      if (meta && live()) {
        const e = addNet({ ...meta, t0: performance.now() });
        this.addEventListener("loadend", () => {
          e.ms = Math.round(performance.now() - e.t0);
          if (!this.status) { e.failed = "network error"; return; }
          e.status = this.status;
          e.mime = this.getResponseHeader("content-type") || "";
          if (this.responseType === "" || this.responseType === "text") {
            e.size = this.responseText.length;
            if (st.bodies && live() && textish(e.mime)) keepBody(e, this.responseText);
          }
        });
      }
      return orig.send.apply(this, arguments);
    };
  }

  const fmt = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack || String(v);
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  const push = (level, text, url) => {
    if (!live()) return;
    st.log.push({ level, text: String(text).slice(0, MAX_TEXT), url, ts: new Date().toISOString() });
    if (st.log.length > MAX_LOG) st.log.shift();
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const o = console[level];
    if (typeof o !== "function") continue;
    orig.log[level] = o;
    ours[level] = function (...args) {
      if (live()) try { push(level === "warn" ? "warning" : level, args.map(fmt).join(" ")); } catch {}
      return orig.log[level].apply(this, args);
    };
  }
  const onError = (e) => {
    if (!live()) return;
    if (e.target && e.target !== window) return push("error", `Failed to load ${e.target.src || e.target.href || e.target.tagName}`);
    // Firefox stacks don't repeat the message, Chromium's do: keep both without doubling it.
    const stack = e.error?.stack || "";
    push("error", stack.includes(String(e.message).replace(/^Uncaught /, "")) ? stack : `${e.message}\n${stack}`.trim(), e.filename);
  };
  const onRejection = (e) => push("error", "Unhandled rejection: " + fmt(e.reason));
  // Wrappers go in on start and come out on stop, so a stopped page runs exactly its own code again.
  // What we replaced goes back unless the page wrapped it since; then ours stays in the chain and, being
  // off, passes straight through (and isn't wrapped a second time on the next start).
  const slots = [
    ...(ours.fetch ? [[window, "fetch", "fetch"]] : []),
    ...(XHR ? [[XHR, "open", "open"], [XHR, "send", "send"]] : []),
    ...Object.keys(orig.log).map((level) => [console, level, level]),
  ];
  const inChain = {};
  let listening = false;
  function wrap() {
    for (const [obj, key, name] of slots) {
      if (inChain[name]) continue;
      if (name in orig.log) orig.log[name] = obj[key]; else orig[name] = obj[key];
      obj[key] = ours[name];
      inChain[name] = true;
    }
    if (!listening) { addEventListener("error", onError, true); addEventListener("unhandledrejection", onRejection); listening = true; }
  }
  function unwrap() {
    for (const [obj, key, name] of slots) {
      if (inChain[name] && obj[key] === ours[name]) { obj[key] = name in orig.log ? orig.log[name] : orig[name]; inChain[name] = false; }
    }
    if (listening) { removeEventListener("error", onError, true); removeEventListener("unhandledrejection", onRejection); listening = false; }
  }

  const matches = (e, f) => (!f.filter || e.url.includes(f.filter)) && (!f.types?.length || f.types.includes(e.type)) &&
    (!f.onlyErrors || e.failed || e.status >= 400);
  Object.defineProperty(window, KEY, {
    value: {
      start({ until, bodies }) {
        if (!st.on) st.since = performance.now();
        wrap();
        Object.assign(st, { on: true, until, bodies: !!bodies });
      },
      stop() {
        Object.assign(st, { on: false, until: 0, net: [], log: [], bodyBytes: 0 });
        unwrap();
      },
      status: () => ({ on: live(), bodies: st.bodies, requests: st.net.length, lines: st.log.length, bodyBytes: st.bodyBytes }),
      // Metadata only, newest last, at most `limit` entries after filtering.
      requests(f = {}) {
        const out = st.net.filter((e) => matches(e, f)).map(({ t0, body, ...e }) => ({ ...e, hasBody: body != null }));
        // Everything else the page loaded since recording began (images, scripts, styles): Resource Timing.
        const seen = new Set(st.net.map((e) => e.url));
        for (const r of performance.getEntriesByType("resource")) {
          if (r.startTime < st.since || seen.has(r.name) || r.initiatorType === "fetch" || r.initiatorType === "xmlhttprequest") continue;
          const e = { id: "r" + Math.round(r.startTime), method: "GET", url: r.name, type: r.initiatorType, status: r.responseStatus || undefined,
            size: r.transferSize || r.encodedBodySize || undefined, ms: Math.round(r.duration), at: r.startTime };
          if (matches(e, f)) out.push(e);
        }
        return { total: out.length, list: out.slice(-(f.limit || 40)) };
      },
      body(id) {
        const e = st.net.find((x) => x.id === id);
        return e ? { method: e.method, status: e.status, url: e.url, mime: e.mime, body: e.body, truncated: e.truncated, dropped: e.bodyDropped } : null;
      },
      console(f = {}) {
        let out = st.log;
        if (f.onlyErrors) out = out.filter((e) => e.level === "error");
        if (f.pattern) out = out.filter((e) => e.text.includes(f.pattern));
        return { total: out.length, list: out.slice(-(f.limit || 30)) };
      },
      // Clears Remora's records only. The site's own performance.getEntriesByType("resource") stays.
      clear(what) {
        if (what !== "console") { st.net = []; st.bodyBytes = 0; st.since = performance.now(); }
        if (what !== "network") st.log = [];
      },
    },
  });
})();
