// WebKit (Safari's engine) check for the page side of the dom driver, runnable on Windows/Linux.
//
// Playwright's WebKit build has no extension APIs, so this can't load the Safari extension. Instead a
// small stand-in for background.js runs the extension's real page code (dom.js, page.js,
// console-hook.js) in WebKit the way the extension injects it, and the shared suite drives it.
// What it covers: event dispatch, text insertion, selection, focus, scrolling, console capture in WebKit.
// What it doesn't: Safari's extension runtime (manifest, permissions, WebSocket, tab capture).
//
// Usage: $env:PLAYWRIGHT_CORE = "<dir of playwright-core>"; node test/e2e-webkit.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, results, check, startWeb, textOf, driveSuite, cleanupKeys } from "./shared.mjs";
import { domInput, runUserCode, readConsole, viewportInfo } from "../../extension/dom.js";
import { snapshotPage, pageText, setValue, scrollRefIntoView } from "../../extension/page.js";

const PW = process.env.PLAYWRIGHT_CORE;
if (!PW || !fs.existsSync(path.join(PW, "index.mjs"))) { console.error("Set PLAYWRIGHT_CORE to the playwright-core folder"); process.exit(2); }
const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);
const WEB_PORT = 17395;
const HOOK = fs.readFileSync(path.join(ROOT, "extension", "console-hook.js"), "utf8");

// Same as chrome.scripting.executeScript({ func, args }): the function's source runs in the page.
const exec = (page, fn, ...args) => page.evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);

const text = (v) => ({ content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const fail = (msg) => ({ content: [{ type: "text", text: "Error: " + msg }], isError: true });
const notes = (r) => (r.notes?.length ? ` (note: ${r.notes.join("; ")})` : "");
const MODS = (s) => Object.fromEntries((s || "").toLowerCase().split("+").filter(Boolean).map((k) => [k === "control" ? "ctrl" : k, true]));

let browser;
const web = startWeb(WEB_PORT);
try {
  browser = await webkit.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(HOOK); // like the MAIN-world content script at document_start
  const pages = new Map();
  let nextId = 1;
  const pageOf = (id) => { const p = pages.get(id); if (!p) throw new Error(`no tab ${id}`); return p; };
  const dom = async (page, action, args) => {
    const r = await exec(page, domInput, action, args);
    if (!r?.ok) throw new Error(r?.error || `${action} failed`);
    return r;
  };

  // Stand-in for background.js handlers, dom driver only, same result text.
  const tools = {
    async tabs_create({ url }) {
      const page = await context.newPage();
      const tabId = nextId++;
      pages.set(tabId, page);
      await page.goto(url);
      return text({ tabId, title: await page.title(), url: page.url() });
    },
    tabs_list: async () => text([...pages].map(([tabId, p]) => ({ tabId, url: p.url() }))),
    tabs_close: async ({ tabId }) => { await pageOf(tabId).close(); pages.delete(tabId); return text(`closed tab ${tabId}`); },
    async navigate({ tabId, url }) {
      const page = pageOf(tabId);
      if (url === "back") await exec(page, () => history.back()); else await page.goto(url);
      await page.waitForLoadState("load");
      await page.waitForTimeout(300);
      return text({ tabId, title: await page.title(), url: page.url() });
    },
    read_page: async ({ tabId, filter = "interactive" }) => text(`tabId: ${tabId}\n` + await exec(pageOf(tabId), snapshotPage, filter, null, 40_000)),
    find: async ({ tabId, query }) => text(`tabId: ${tabId}\n` + await exec(pageOf(tabId), snapshotPage, "all", query, 20_000)),
    get_page_text: async ({ tabId }) => text(await exec(pageOf(tabId), pageText, 50_000)),
    async click({ tabId, ref, x, y, button = "left", clickCount = 1, modifiers }) {
      const r = await dom(pageOf(tabId), "click", { ref: ref ? String(ref).replace(/^ref_/, "") : null, x, y, button, clickCount, mods: MODS(modifiers) });
      return text(`clicked ${ref ? "ref " + ref + " " : ""}at (${Math.round(r.x)}, ${Math.round(r.y)}) on ${r.target} in tab ${tabId} via dom${notes(r)}`);
    },
    async hover({ tabId, ref, x, y }) {
      const r = await dom(pageOf(tabId), "hover", { ref: ref ? String(ref).replace(/^ref_/, "") : null, x, y });
      return text(`hovering at (${Math.round(r.x)}, ${Math.round(r.y)}) via dom${notes(r)}`);
    },
    type: async ({ tabId, text: t }) => text(`typed ${t.length} chars via dom${notes(await dom(pageOf(tabId), "type", { text: t }))}`),
    key: async ({ tabId, keys, repeat = 1 }) => text(`pressed ${keys} via dom${notes(await dom(pageOf(tabId), "key", { combos: keys.trim().split(/\s+/), repeat }))}`),
    async scroll({ tabId, direction = "down", amount = 3, ref }) {
      const page = pageOf(tabId);
      if (ref) { await exec(page, scrollRefIntoView, String(ref).replace(/^ref_/, "")); return text("scrolled"); }
      const d = amount * 100;
      const [dx, dy] = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] }[direction];
      const vp = await exec(page, viewportInfo);
      return text(`scrolled via dom${notes(await dom(page, "scroll", { x: vp.w / 2, y: vp.h / 2, dx, dy }))}`);
    },
    async form_input({ tabId, ref, value }) {
      const r = await exec(pageOf(tabId), setValue, String(ref).replace(/^ref_/, ""), value);
      if (!r?.ok) throw new Error(r?.error);
      return text(`set ref ${ref}`);
    },
    async javascript({ tabId, code }) {
      const r = await exec(pageOf(tabId), runUserCode, code);
      if (!r?.ok) throw new Error(r?.error);
      return text(r.undef ? "undefined" : r.value);
    },
    async console_messages({ tabId }) {
      const buf = await exec(pageOf(tabId), readConsole, false);
      return text(buf?.length ? buf : "No console messages");
    },
    async screenshot({ tabId }) {
      // Playwright's capture, not Safari's tabs.captureVisibleTab: only checks the size bookkeeping.
      const page = pageOf(tabId);
      const data = (await page.screenshot({ type: "jpeg", quality: 70 })).toString("base64");
      const vp = await exec(page, viewportInfo);
      return { content: [{ type: "image", data, mimeType: "image/jpeg" }, { type: "text", text: `tab ${tabId}: ${vp.w}x${vp.h} CSS px via dom` }] };
    },
  };
  const hub = {
    async callTool({ name, arguments: args }) {
      try { return await tools[name](args ?? {}); } catch (e) { return fail(e.message); }
    },
  };

  check("WebKit launches", true, `WebKit ${browser.version()}`);
  const ua = await (await context.newPage()).evaluate(() => navigator.userAgent);
  check("user agent is Safari-like (what platform.js keys on)", /Safari\//.test(ua) && !/(Chrome|Chromium|Edg|OPR)\//.test(ua), ua);
  await driveSuite(hub, "dom", WEB_PORT, "webkit");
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
