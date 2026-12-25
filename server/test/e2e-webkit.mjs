// WebKit (Safari's engine) check for the page side of the dom driver, runnable on Windows/Linux.
//
// Playwright's WebKit build has no extension APIs, so this can't load the Safari extension. Instead a
// small stand-in for background.js runs the extension's real page code (dom.js, page.js,
// diagnostics.js) and its real change reports (report.js) in WebKit the way the extension injects
// them, and the shared suite drives it like any browser.
// What it covers: event dispatch, text insertion, selection, focus, scrolling, change reports, waiting,
// console capture in WebKit. What it doesn't: Safari's extension runtime (manifest, permissions,
// WebSocket, tab capture), which needs a real Safari on a Mac.
//
// Usage: $env:PLAYWRIGHT_CORE = "<dir of playwright-core>"; node test/e2e-webkit.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, results, check, startWeb, driveSuite, sensitiveSuite, wave1Suite, cleanupKeys, harness } from "./shared.mjs";
import { domInput, runUserCode, viewportInfo } from "../../extension/dom.js";
import { snapshotPage, extractPageData, webMcpBridge, collectPerfMetrics, runA11yAudit, focusedSensitive, dialogArm, dialogDisarm, dialogDisarmAll, restoreDialogs, refRect, pageText, setValue, scrollRefIntoView, settle, waitForCondition } from "../../extension/page.js";
import { tabLine, describeChanges } from "../../extension/report.js";

const PW = process.env.PLAYWRIGHT_CORE;
if (!PW || !fs.existsSync(path.join(PW, "index.mjs"))) { console.error("Set PLAYWRIGHT_CORE to the playwright-core folder"); process.exit(2); }
const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);
const WEB_PORT = 17395;
const RECORDER = fs.readFileSync(path.join(ROOT, "extension", "diagnostics.js"), "utf8");
const OVERLAY = fs.readFileSync(path.join(ROOT, "extension", "overlay.js"), "utf8");
const WF_RECORDER = fs.readFileSync(path.join(ROOT, "extension", "recorder.js"), "utf8");
const AUDIO_HOOK = fs.readFileSync(path.join(ROOT, "extension", "audio-hook.js"), "utf8");
let OLD_HOOK = null;
try {
  OLD_HOOK = (await import("node:child_process")).execSync("git show 7d1e4ee:extension/console-hook.js", { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
} catch {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Same as chrome.scripting.executeScript({ func, args }): the function's source runs in the page.
const exec = (page, fn, ...args) => page.evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);

const text = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) }] });
const notes = (r) => (r.notes?.length ? ` (note: ${r.notes.join("; ")})` : "");
const MODS = (s) => Object.fromEntries((s || "").toLowerCase().split("+").filter(Boolean).map((k) => [k === "control" ? "ctrl" : k, true]));
const norm = (ref) => (ref == null ? null : String(ref).replace(/^ref_/, ""));
function hash(b) { let h = 2166136261; for (let i = 0; i < b.length; i += 7) h = Math.imul(h ^ b[i], 16777619); return `${b.length}:${h >>> 0}`; }

let browser;
const web = startWeb(WEB_PORT);
try {
  browser = await webkit.launch();
  // 1024 px wide: the default screenshot width, so images aren't scaled here.
  const context = await browser.newContext({ viewport: { width: 1024, height: 700 } });
  const pages = new Map();
  const lastShot = new Map();
  let nextId = 1;
  const pageOf = (id) => { const p = pages.get(id); if (!p) throw new Error(`no tab ${id}`); return p; };
  const info = async (tabId, active = true) => {
    const p = pageOf(tabId);
    return tabLine({ id: tabId, active, title: await p.title(), url: p.url() });
  };
  const dom = async (page, action, args) => {
    const r = await exec(page, domInput, action, args);
    if (!r?.ok) throw new Error(r?.error || `${action} failed`);
    return r;
  };
  // Same flow as background.js withChanges: state before, act, let the page settle, state after.
  const state = (page) => exec(page, snapshotPage, { mode: "state", scope: "page", maxChars: 1e7 }).catch(() => null);
  async function withChanges(page, changes, run) {
    if (changes === false) return run();
    const before = await state(page);
    const result = await run();
    await sleep(80);
    if (before && page.url() !== before.url) await page.waitForLoadState("load").catch(() => {});
    else await exec(page, settle, 150, 1500).catch(() => {});
    return result + describeChanges(before, await state(page), []);
  }

  // Stand-in for background.js handlers (dom driver) and the server's batch, with the same result text.
  const tools = {
    async tabs({ action = "list", tabId, url, query }) {
      if (action === "create") {
        const page = await context.newPage();
        const id = nextId++;
        pages.set(id, page);
        await page.goto(url);
        return text(await info(id));
      }
      if (action === "close") { await pageOf(tabId).close(); pages.delete(tabId); return text(`closed tab ${tabId}`); }
      let lines = [];
      for (const [id] of pages) lines.push(await info(id, false));
      if (query) lines = lines.filter((l) => l.toLowerCase().includes(query.toLowerCase()));
      return text(`${lines.length} tabs${query ? ` matching "${query}"` : ""} (* = active; id title | url)\n${lines.join("\n")}`);
    },
    async navigate({ tabId, url }) {
      const page = pageOf(tabId);
      if (url === "back") await exec(page, () => history.back()); else await page.goto(url);
      await page.waitForLoadState("load");
      await sleep(300);
      return text(await info(tabId));
    },
    read_page: async ({ tabId, filter = "interactive", scope = "viewport", diff = false }) =>
      text(await exec(pageOf(tabId), snapshotPage, { filter, scope, maxChars: 12000, mode: diff ? "diff" : "text" })),
    find: async ({ tabId, query }) => text(await exec(pageOf(tabId), snapshotPage, { filter: "all", query, maxChars: 4000, scope: "page" })),
    get_page_text: async ({ tabId, maxChars = 6000, offset = 0 }) => text(await exec(pageOf(tabId), pageText, maxChars, offset)),
    async click({ tabId, ref, x, y, button = "left", clickCount = 1, modifiers, changes }) {
      const page = pageOf(tabId);
      return text(await withChanges(page, changes, async () => {
        const r = await dom(page, "click", { ref: norm(ref), x, y, button, clickCount, mods: MODS(modifiers) });
        return `clicked ${ref != null ? `[${norm(ref)}] ` : ""}${r.target} at (${Math.round(r.x)}, ${Math.round(r.y)}) via dom${notes(r)}`;
      }));
    },
    async hover({ tabId, ref, x, y, changes }) {
      const page = pageOf(tabId);
      return text(await withChanges(page, changes, async () => `hovering over ${(await dom(page, "hover", { ref: norm(ref), x, y })).target} via dom`));
    },
    type: async ({ tabId, ref, text: t, changes }) => {
      const page = pageOf(tabId);
      const r = norm(ref);
      const what = (await exec(page, focusedSensitive, r)) ? "typed into a hidden-value field" : `typed ${t.length} chars`;
      return text(await withChanges(page, changes, async () => `${what} via dom${notes(await dom(page, "type", { text: t, ref: r }))}`));
    },
    key: async ({ tabId, keys, repeat = 1, changes }) => {
      const page = pageOf(tabId);
      return text(await withChanges(page, changes, async () =>
        `pressed ${keys} via dom${notes(await dom(page, "key", { combos: keys.trim().split(/\s+/), repeat }))}`));
    },
    async form_input({ tabId, ref, value, changes }) {
      const page = pageOf(tabId);
      return text(await withChanges(page, changes, async () => {
        const r = await exec(page, setValue, norm(ref), value);
        if (!r?.ok) throw new Error(r?.error);
        return `set [${norm(ref)}]`;
      }));
    },
    async scroll({ tabId, direction = "down", amount = 3, ref }) {
      const page = pageOf(tabId);
      const where = async () => { const v = await exec(page, viewportInfo); return ` → ${v.scrollY}/${v.height}`; };
      if (ref != null) { await exec(page, scrollRefIntoView, norm(ref)); return text(`scrolled [${norm(ref)}] into view` + await where()); }
      const d = amount * 100;
      const [dx, dy] = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] }[direction];
      const vp = await exec(page, viewportInfo);
      const r = await dom(page, "scroll", { x: vp.w / 2, y: vp.h / 2, dx, dy });
      return text(`scrolled ${direction} ${amount}${await where()} via dom${notes(r)}`);
    },
    async javascript({ tabId, code }) {
      const r = await exec(pageOf(tabId), runUserCode, code);
      if (!r?.ok) throw new Error(r?.error);
      return text(r.undef ? "undefined" : r.value);
    },
    async console_messages({ tabId }) {
      const r = await pageOf(tabId).evaluate(() => window[Symbol.for("remora.diag")]?.console({}) ?? null);
      if (!r) return text("The console isn't recorded for this tab.");
      return text(r.list.length ? r.list.map((e) => `[${e.level}] ${e.text}`).join("\n") : "No console messages since recording began.");
    },
    async wait({ tabId, text: t, selector, gone = false, timeout = 10 }) {
      const start = Date.now();
      const r = await exec(pageOf(tabId), waitForCondition, { text: t, selector, gone }, timeout * 1000);
      return text(r >= 0 ? `ok: ${gone ? "gone" : "found"} after ${((Date.now() - start) / 1000).toFixed(1)}s` : `timed out after ${timeout}s`);
    },
    async screenshot({ tabId, ref, force = false }) {
      // Playwright's capture stands in for Safari's tabs.captureVisibleTab: this checks the size,
      // element-crop and unchanged-image bookkeeping, not Safari's capture itself.
      const page = pageOf(tabId);
      const vp = await exec(page, viewportInfo);
      let clip;
      if (ref != null) {
        const r = await exec(page, refRect, norm(ref));
        const x = Math.max(0, r.x - 8), y = Math.max(0, r.y - 8);
        clip = { x, y, width: Math.min(vp.w - x, r.width + 16), height: Math.min(vp.h - y, r.height + 16) };
      }
      const buf = await page.screenshot({ type: "jpeg", quality: 70, ...(clip ? { clip } : {}) });
      const key = `${ref ?? "full"}:${hash(buf)}`;
      if (!force && lastShot.get(tabId) === key) return text(`unchanged since the last screenshot of tab ${tabId} (force: true resends it)`);
      lastShot.set(tabId, key);
      const w = Math.round(clip ? clip.width : vp.w), h = Math.round(clip ? clip.height : vp.h);
      const note = ref != null ? `element [${norm(ref)}] ${w}x${h}; act on it by ref` : `tab ${tabId} ${w}x${h}`;
      return { content: [{ type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" }, { type: "text", text: `${note} via dom` }] };
    },
    async batch({ steps }) {
      const content = [];
      for (let i = 0; i < steps.length; i++) {
        const { tool, args = {} } = steps[i];
        const last = i === steps.length - 1;
        const a = !last && ["click", "hover", "type", "key", "form_input"].includes(tool) && args.changes === undefined ? { ...args, changes: false } : args;
        const r = await hub.callTool({ name: tool, arguments: a });
        for (const c of r.content) content.push(c.type === "text" ? { type: "text", text: `${i + 1}. ${c.text}` } : c);
        if (r.isError) return { content, isError: true };
      }
      return { content };
    },
  };
  const hub = {
    async callTool({ name, arguments: args }) {
      try {
        if (!tools[name]) throw new Error(`unknown tool ${name}`);
        return await tools[name](args ?? {});
      } catch (e) { return { content: [{ type: "text", text: "Error: " + e.message }], isError: true }; }
    },
  };

  check("WebKit launches", true, `WebKit ${browser.version()}`);
  const ua = await (await context.newPage()).evaluate(() => navigator.userAgent);
  check("user agent is Safari-like (what platform.js and theme.js key on)", /Safari\//.test(ua) && !/(Chrome|Chromium|Edg|OPR)\//.test(ua), ua);
  // The popup's Record this tab, as the background does it for the dom backend: inject, then start.
  harness.grant = async (tabId, { minutes = 15, bodies = false } = {}) => {
    const page = pageOf(tabId);
    await page.evaluate(RECORDER);
    await page.evaluate(([until, b]) => window[Symbol.for("remora.diag")].start({ until, bodies: b }), [Date.now() + minutes * 60_000, bodies]);
  };
  harness.stop = (tabId) => pageOf(tabId).evaluate(() => window[Symbol.for("remora.diag")]?.stop());
  await driveSuite(hub, "dom", WEB_PORT, "webkit");

  // Page side of action-scoped dialogs in WebKit: Playwright's dialog event is the real dialog a user sees.
  {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${WEB_PORT}/dialogs`);
    const userAnswers = async (accept) => {
      let opened = false;
      const h = (d) => { opened = true; accept ? d.accept() : d.dismiss(); };
      page.once("dialog", h);
      await page.evaluate(() => setTimeout(() => document.getElementById("c").click(), 0));
      await sleep(400);
      page.off("dialog", h);
      return { native: opened, ans: await page.evaluate(() => document.getElementById("ans").textContent) };
    };
    const real = (r, accept) => r.native && r.ans === `answer:${accept}`;
    check("[webkit] idle page: a real confirm, the user's answer", real(await userAnswers(true), true));
    await exec(page, dialogArm, "t1", { accept: true }, 60_000);
    await page.evaluate(() => document.getElementById("c").click());
    const seen = await exec(page, dialogDisarm, "t1");
    check("[webkit] armed action: answered in the page and reported", (await page.evaluate(() => document.getElementById("ans").textContent)) === "answer:true" &&
      seen.length === 1 && seen[0].answered === "OK", JSON.stringify(seen));
    check("[webkit] after disarm: real dialog again", real(await userAnswers(false), false));
    check("[webkit] disarming twice is harmless", (await exec(page, dialogDisarm, "t1")).length === 0);
    // Nested: outer explicit answer, inner without: the outer answer holds; both see the dialog.
    await exec(page, dialogArm, "outer", { accept: true }, 60_000);
    await exec(page, dialogArm, "inner", null, 60_000);
    await page.evaluate(() => document.getElementById("c").click());
    const inner = await exec(page, dialogDisarm, "inner");
    const stillArmed = await page.evaluate(() => confirm.name === "confirm" && String(confirm).includes("live()"));
    const outer = await exec(page, dialogDisarm, "outer");
    check("[webkit] nested arms: the outer answer holds and both report it", inner.length === 1 && outer.length === 1 && outer[0].answered === "OK" && stillArmed);
    // The page wraps confirm during an action: after disarm its wrapper runs, over the real dialog.
    await exec(page, dialogArm, "w", null, 60_000);
    await page.evaluate(() => { const prev = window.confirm; window.confirm = function (m) { window.__wrapped = (window.__wrapped || 0) + 1; return prev.call(window, m); }; });
    await exec(page, dialogDisarm, "w");
    const w = await userAnswers(true);
    check("[webkit] a wrapper the page added during an action keeps working", real(w, true) && (await page.evaluate(() => window.__wrapped)) === 1, JSON.stringify(w));
    // An arm that is never disarmed (the extension was killed) expires by itself.
    await exec(page, dialogArm, "lost", null, 300);
    await sleep(500);
    check("[webkit] an abandoned arm expires by itself", real(await userAnswers(true), true));
    await exec(page, dialogArm, "x", null, 60_000);
    check("[webkit] disarm-all (Disconnect) ends every arm", (await exec(page, dialogDisarmAll)) === 1 && real(await userAnswers(false), false));
    // A page that still runs 0.3.0's hook gets its real dialogs back.
    if (OLD_HOOK) {
      await page.evaluate(OLD_HOOK);
      const hooked = await userAnswers(true);
      check("[webkit] (precondition) 0.3.0's hook answers by itself", !hooked.native && hooked.ans === "answer:false", JSON.stringify(hooked));
      check("[webkit] restoreDialogs repairs it", (await exec(page, restoreDialogs)) === true && real(await userAnswers(true), true));
    }
    await page.close();
  }
  await sensitiveSuite(hub, WEB_PORT, "webkit", { frames: false, sameWorld: true });
  await wave1Suite(hub, WEB_PORT, "webkit", { driver: "dom" });

  // Remora v1.0 WebKit checks: nav folding, duplicate-button disambiguation, structured extract,
  // WebMCP bridge, macOS clear+burst typing, typing_pulse, Shadow-DOM overlay, and Engine A audio capture.
  {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><html><body>
      <nav aria-label="Main">${Array.from({ length: 16 }, (_, i) => `<a href="#n${i}">NavItem${i}</a>`).join(" ")}</nav>
      <main>
        <section>
          <article class="card"><h3>Samsung DDR5 16GB</h3><p>AED 189.00</p><button>Add to cart</button></article>
          <article class="card"><h3>Crucial DDR5 16GB</h3><p>AED 215.50</p><button>Add to cart</button></article>
        </section>
        <table><thead><tr><th>Item</th><th>Price</th></tr></thead><tbody><tr><td>RAM</td><td>189</td></tr></tbody></table>
        <form id="f"><label for="q">Search</label><input id="q" value="old text" /><button type="submit">Go</button></form>
      </main>
    </body></html>`);

    const snap = await exec(page, snapshotPage, { filter: "interactive", scope: "viewport", maxChars: 12000, mode: "text" });
    check("[webkit v1] nav folding collapses 16-link nav bar", /16 links folded/i.test(snap) && !snap.includes("NavItem15"), snap.slice(0, 300));
    check("[webkit v1] duplicate buttons disambiguated with card context", snap.includes("Samsung DDR5 16GB") && snap.includes("Crucial DDR5 16GB"), snap);

    const extProducts = await exec(page, extractPageData, "products", 10);
    const extTable = await exec(page, extractPageData, "table", 10);
    const extForms = await exec(page, extractPageData, "forms", 10);
    check("[webkit v1] extract(products) parses cards & prices", extProducts?.kind === "products" && extProducts.items?.length >= 2 && /189/.test(JSON.stringify(extProducts.items)), JSON.stringify(extProducts));
    check("[webkit v1] extract(table) reads header/rows", extTable?.kind === "table" && extTable.tables?.[0]?.[1]?.[0] === "RAM", JSON.stringify(extTable));
    check("[webkit v1] extract(forms) detects form fields", extForms?.kind === "forms" && extForms.fields?.length >= 1, JSON.stringify(extForms));

    // WebMCP bridge
    await page.evaluate(() => {
      navigator.modelContext = {
        getTools: () => [{ name: "ping_webkit", description: "Echo test" }],
        callTool: async (name, args) => ({ ok: true, echo: `${name}:${args?.v}` }),
      };
    });
    const wmList = await exec(page, webMcpBridge, "list");
    const wmCall = await exec(page, webMcpBridge, "call", "ping_webkit", { v: "safari" });
    check("[webkit v1] webMcpBridge lists & invokes page tools", wmList?.ok && wmList.tools?.[0]?.name === "ping_webkit" && wmCall?.result?.echo === "ping_webkit:safari", JSON.stringify({ wmList, wmCall }));

    // Clear + burst typing (uses meta+a on macOS, ctrl+a elsewhere) + typing_pulse
    await page.focus("#q");
    const typed = await exec(page, domInput, "type", { text: "hello mac", clear: true, burst: true });
    const valAfter = await page.evaluate(() => document.getElementById("q").value);
    check("[webkit v1] domInput type clear+burst replaces value cleanly", typed?.ok && valAfter === "hello mac", `val="${valAfter}" res=${JSON.stringify(typed)}`);
    const pulseSkipped = await exec(page, domInput, "typing_pulse", {});
    await page.evaluate(() => { document.getElementById("q").value = ""; });
    const pulsed = await exec(page, domInput, "typing_pulse", {});
    const valAfterPulse = await page.evaluate(() => document.getElementById("q").value);
    check("[webkit v1] domInput typing_pulse skips non-empty and pulses empty cleanly", pulseSkipped?.skipped === "not_empty" && pulsed?.ok && valAfterPulse === "", `skip=${JSON.stringify(pulseSkipped)} pulse=${JSON.stringify(pulsed)} val="${valAfterPulse}"`);

    // Shadow-DOM overlay card & auto-cleanup
    await page.evaluate(OVERLAY);
    await page.evaluate(() => window[Symbol.for("remora.overlay")].showCard({ token: "wk1", title: "Confirm", message: "Test WebKit card" }));
    const waiting = await page.evaluate(() => window[Symbol.for("remora.overlay")].pollCard("wk1"));
    await page.evaluate(() => document.getElementById("__remora_overlay_host").shadowRoot.querySelector(".primary").click());
    const done = await page.evaluate(() => window[Symbol.for("remora.overlay")].pollCard("wk1"));
    const cleaned = await page.evaluate(() => !document.getElementById("__remora_overlay_host"));
    check("[webkit v1] Shadow-DOM overlay card resolves and cleans up", waiting?.status === "waiting" && done?.status === "done" && done?.choice === "ok" && cleaned, JSON.stringify({ waiting, done, cleaned }));

    // Engine A audio-hook.js WAV blob capture in WebKit
    await page.evaluate(AUDIO_HOOK);
    const grabRes = await page.evaluate(async () => {
      const hook = window[Symbol.for("remora.audio")];
      hook.arm();
      // Minimal valid 1KB RIFF/WAVE header + silence
      const bytes = new Uint8Array(1024);
      bytes.set([0x52, 0x49, 0x46, 0x46, 0xf8, 0x03, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45], 0);
      const blob = new Blob([bytes], { type: "audio/wav" });
      const u = URL.createObjectURL(blob);
      await new Promise((r) => setTimeout(r, 80));
      const got = await hook.grab({ waitMs: 500 });
      URL.revokeObjectURL(u);
      hook.disarm();
      return got;
    });
    check("[webkit v1] Engine A audio-hook captures WAV blob in WebKit", grabRes?.ok === true && grabRes.mime === "audio/wav" && grabRes.size === 1024 && !!grabRes.base64, JSON.stringify(grabRes ? { ok: grabRes.ok, mime: grabRes.mime, size: grabRes.size } : null));

    // Remora v1.1 WebKit checks: stealth-hidden injection strip, perf/a11y audit, and Workflow Recorder
    await page.setContent(`<!doctype html><html><head><title></title></head><body style="background:#fff">
      <p>Visible WebKit text</p>
      <span style="opacity:0">HIDDEN_WEBKIT_TRAP</span>
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="20" height="20">
      <label for="w_in">Note</label><input id="w_in" type="text">
      <input id="w_pw" type="password">
      <button id="w_go">Submit</button>
    </body></html>`);
    const wkTxt = await exec(page, pageText, 4000, 0, false);
    check("[webkit v1.1] stealth 0-opacity trap stripped in WebKit pageText", wkTxt.includes("Visible WebKit text") && !wkTxt.includes("HIDDEN_WEBKIT_TRAP"), wkTxt);
    const wkPerf = await exec(page, collectPerfMetrics);
    const wkA11y = await exec(page, runA11yAudit);
    check("[webkit v1.1] collectPerfMetrics & runA11yAudit work in WebKit", wkPerf.domNodes > 3 && wkA11y.ok && wkA11y.issues.some((i) => i.rule === "img-alt"), JSON.stringify({ nodes: wkPerf.domNodes, issues: wkA11y.issues?.length }));
    await page.evaluate(WF_RECORDER);
    const wkRec = await page.evaluate(() => {
      const r = window[Symbol.for("remora.recorder")];
      r.start();
      const inp = document.getElementById("w_in"); inp.value = "hello"; inp.dispatchEvent(new Event("change", { bubbles: true }));
      const pw = document.getElementById("w_pw"); pw.value = "secretpw"; pw.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("w_go").click();
      return r.stop();
    });
    const wkRecStr = JSON.stringify(wkRec);
    check("[webkit v1.1] workflow recorder captures steps & skips password in WebKit", wkRec.steps.length === 2 && wkRecStr.includes("{{note}}") && !wkRecStr.includes("secretpw"), wkRecStr);

    await page.close();
  }
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  web.close();
  await browser?.close();
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
