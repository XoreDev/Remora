// End-to-end test in Firefox: throwaway profile + dist/firefox as a temporary add-on + real MCP server.
// Firefox's own WebDriver BiDi (--remote-debugging-port) installs the add-on and presses Get token;
// everything else goes through the bridge exactly as an agent would use it.
// Usage (from remora/server):  FIREFOX_EXE=path\to\firefox.exe node test/e2e-firefox.mjs
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, SERVER, TOKEN, extToken, cleanupKeys, sleep, results, check, startWeb, mcpClient, textOf, call, driveSuite, dialogSuite, frameSuite, uploadDragSuite, agentTabsSuite, sensitiveSuite, diagSuite, nativeDialogSuite, screenshotFocusSuite, ownershipSuite, setupCheckSuite, pauseSuite, editorSuite, wave1Suite, speedSuite, siteMemorySuite, harness, approveWhenAsked } from "./shared.mjs";
import { shareSuite } from "./share.mjs";
const ONLY_DONE = new Error("REMORA_ONLY: done");

const FIREFOX = process.env.FIREFOX_EXE;
if (!FIREFOX || !fs.existsSync(FIREFOX)) { console.error("Set FIREFOX_EXE to firefox.exe"); process.exit(2); }
const PORT = 17397, WEB_PORT = 17396, BIDI_PORT = 9334;
const ADDON_ID = "remora@xore.dev";
const ADDON_UUID = "3c1d9a52-7e0b-4f39-9a64-2b8e5d0c7f11"; // pinned so the test knows the moz-extension:// host
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "remora-ff-e2e-"));
const DIST = path.join(ROOT, "dist", "firefox");

execSync(`"${process.execPath}" "${path.join(ROOT, "build", "build.mjs")}" firefox`, { stdio: "inherit" });

fs.writeFileSync(path.join(PROFILE, "user.js"), [
  `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [ADDON_ID]: ADDON_UUID }))});`,
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  'user_pref("browser.aboutwelcome.enabled", false);',
  'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
  'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  'user_pref("app.update.disabledForTesting", true);',
  'user_pref("browser.tabs.warnOnClose", false);',
].join("\n"));

const web = startWeb(WEB_PORT);
let ff, daemon, bidi;

// Minimal WebDriver BiDi client.
function bidiConnect(url) {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(url);
    let id = 0;
    const pending = new Map(), listeners = new Set();
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.type === "event") { for (const fn of listeners) fn(m); return; }
      if (m.id == null || !pending.has(m.id)) return;
      const p = pending.get(m.id); pending.delete(m.id);
      m.type === "error" ? p.reject(new Error(`${m.error}: ${m.message}`)) : p.resolve(m.result);
    });
    s.on("open", () => resolve({
      // Every command is time-limited, so a stuck one fails the test instead of hanging it.
      send: (method, params = {}, ms = 15_000) => new Promise((res, rej) => {
        const n = ++id;
        const t = setTimeout(() => { pending.delete(n); rej(new Error(`BiDi ${method} got no answer in ${ms / 1000} s`)); }, ms);
        pending.set(n, { resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); rej(e); } });
        s.send(JSON.stringify({ id: n, method, params }));
      }),
      onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      close: () => s.close(),
    }));
    s.on("error", reject);
  });
}

try {
  daemon = spawn(process.execPath, [SERVER, "--daemon"], {
    env: { ...process.env, REMORA_PORT: String(PORT) }, stdio: ["ignore", "ignore", "pipe"],
  });
  let daemonLog = "";
  daemon.stderr.on("data", (d) => (daemonLog += d));
  for (let i = 0; i < 60 && !daemonLog.includes("daemon hub listening"); i++) await sleep(250);
  check("daemon starts and owns the port", daemonLog.includes("daemon hub listening"));
  const hub = await mcpClient(PORT);

  ff = spawn(FIREFOX, ["-profile", PROFILE, "-no-remote", "--remote-debugging-port", String(BIDI_PORT), "about:blank"], {
    stdio: "ignore",
    // Test-only: lets BiDi run script in the extension's own setup page to seed the token.
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  });
  // A busy machine can take a while to start Firefox: up to 60 s.
  for (let i = 0; i < 120 && !bidi; i++) {
    await sleep(500);
    try { bidi = await bidiConnect(`ws://127.0.0.1:${BIDI_PORT}/session`); } catch {}
  }
  check("Firefox starts with WebDriver BiDi", !!bidi);
  if (!bidi) throw new Error("Firefox remote agent not reachable");
  // "ignore": real dialogs stay open for the test to answer as a user would (the default dismisses them).
  await bidi.send("session.new", { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } } } }, 60_000);

  const inst = await bidi.send("webExtension.install", { extensionData: { type: "path", path: DIST } }, 60_000);
  check("dist/firefox installs as a temporary add-on", inst.extension === ADDON_ID, inst.extension);

  // The extension opens its setup page on first install. Only the test port is seeded there; the token
  // comes from the page's Get token button, like a real user.
  let ctx;
  for (let i = 0; i < 20 && !ctx; i++) {
    const { contexts } = await bidi.send("browsingContext.getTree", {});
    ctx = contexts.find((c) => c.url.startsWith(`moz-extension://${ADDON_UUID}/popup.html`))?.context;
    if (!ctx) await sleep(250);
  }
  check("first install opens the setup page", !!ctx);
  if (!ctx) throw new Error("setup page did not open");
  const popupEval = async (expression) => (await bidi.send("script.evaluate", { expression, target: { context: ctx }, awaitPromise: true })).result?.value;
  const granted = await popupEval(`browser.storage.local.set(${JSON.stringify({ port: PORT })}).then(() => browser.permissions.contains({ origins: ["<all_urls>"] }))`);
  check("all-sites access granted", granted === true, `<all_urls> granted: ${granted}`);
  let pairShown;
  for (let i = 0; i < 20; i++) { pairShown = await popupEval("String(document.getElementById('pair').hidden)"); if (pairShown === "false") break; await sleep(250); }
  check("setup page offers Get token while no token is set", pairShown === "false", `pair hidden: ${pairShown}`);

  await popupEval("document.getElementById('pair').click()");
  const first = await approveWhenAsked(PORT, `moz-extension://${ADDON_UUID}`, () => popupEval("document.getElementById('detail').textContent"));
  check("the first extension waits for approval too, and its setup page shows the same code", !!first.code && first.shown?.includes(first.code), `code ${first.code}: ${first.shown}`);
  let status;
  for (let i = 0; i < 40; i++) {
    status = JSON.parse(textOf(await call(hub, "status")));
    if (status.extensionConnected) break;
    await sleep(500);
  }
  const stored = await popupEval("browser.storage.local.get('token').then((c) => c.token)");
  check("Get token saved the extension-only key, not the full token", stored === extToken() && stored !== TOKEN);
  check("status lists the paired Firefox extension",
    status.pairedExtensions?.some((p) => p.origin === `moz-extension://${ADDON_UUID}` && p.browser === "firefox"), JSON.stringify(status.pairedExtensions));
  let bgState = "";
  if (!status.extensionConnected) {
    const r = await bidi.send("script.evaluate", {
      expression: "browser.runtime.sendMessage({ type: 'getState' }).then((s) => JSON.stringify(s), (e) => 'background unreachable: ' + e.message)",
      target: { context: ctx }, awaitPromise: true,
    }).catch((e) => ({ result: { value: "evaluate failed: " + e.message } }));
    bgState = " background state: " + r.result?.value;
    bgState += "\n  daemon log: " + daemonLog.trim().split("\n").slice(-6).join(" | ");
  }
  check("Firefox extension connects to bridge", status.extensionConnected && status.extension?.browser === "firefox",
    `${status.extension?.browser} ${status.extension?.userAgent?.match(/Firefox\/[\d.]+/)?.[0]} drivers=${status.extension?.drivers}${bgState}`);

  // --- the harness: recording through the popup's own message, and a "user" who answers real dialogs
  // through WebDriver BiDi (Firefox's automation, not Remora).
  const OLD_HOOK = execSync("git show 7d1e4ee:extension/console-hook.js", { cwd: ROOT, encoding: "utf8" });
  await bidi.send("session.subscribe", { events: ["browsingContext.userPromptOpened"] });
  // The tab's BiDi context, found by URL (a tab that was just switched can take a moment to show up).
  const contextOf = async (tabId) => {
    for (let i = 0; i < 20; i++) {
      const url = await popupEval(`browser.tabs.get(${tabId}).then((t) => t.url)`);
      const { contexts } = await bidi.send("browsingContext.getTree", {});
      const c = contexts.find((x) => x.url === url)?.context;
      if (c) return c;
      await sleep(200);
    }
    throw new Error(`no browsing context for tab ${tabId}`);
  };
  const inPage = async (context, expression) => (await bidi.send("script.evaluate", { expression, target: { context }, awaitPromise: false })).result?.value;
  const message = (m) => popupEval(`browser.runtime.sendMessage(${JSON.stringify(m)}).then((r) => JSON.stringify(r ?? null))`);
  const waitConnected = async (want) => {
    for (let i = 0; i < 40; i++) {
      const st = JSON.parse(textOf(await call(hub, "status")));
      if (st.extensionConnected === want) return;
      await sleep(250);
    }
  };
  Object.assign(harness, {
    // The setup page is Remora's popup in a tab: its Pause button, pressed as the person would.
    share: async (tabId, minutes = 15) => { await message({ type: "share", action: "start", tabId, minutes }); return popupEval("new Promise((r) => setTimeout(r, 400)).then(() => document.getElementById('shareNote').textContent)"); },
    stopShare: () => message({ type: "share", action: "stop" }),
    pause: (on) => popupEval(`(async () => { await new Promise((r) => setTimeout(r, 400)); const b = document.getElementById("pause"); if ((b.textContent === "Resume") !== ${on}) { b.click(); await new Promise((r) => setTimeout(r, 500)); } return document.getElementById("pauseNote").textContent; })()`),
    badge: () => popupEval("browser.action.getBadgeText({})"),
    popupUrl: `moz-extension://${ADDON_UUID}/popup.html`,
    grant: (tabId, o) => message({ type: "diag", action: "start", tabId, ...o }),
    stop: (tabId) => message({ type: "diag", action: "stop", tabId }),
    setShotDelay: (ms) => popupEval(`browser.runtime.getBackgroundPage().then((w) => { w.__remoraTestShotDelay = ${ms}; return true; })`),
    plantLegacyOwners: (ids) => popupEval(`browser.storage.session.set({ agentTabs: ${JSON.stringify(ids)} }).then(() => browser.runtime.getBackgroundPage()).then((w) => w.remoraReloadOwners())`),
    shotCache: async () => JSON.parse(await popupEval("browser.runtime.getBackgroundPage().then((w) => JSON.stringify(w.remoraShotCache()))")),
    siteMemory: async () => JSON.parse(await popupEval("browser.runtime.getBackgroundPage().then((w) => w.remoraSiteMemory()).then((r) => JSON.stringify(r))")),
    clearSiteMemory: async () => JSON.parse(await popupEval("browser.runtime.getBackgroundPage().then((w) => w.remoraClearSiteMemory()).then((r) => JSON.stringify(r))")),
    user: {
      async answer(tabId, selector, accept) {
        const context = await contextOf(tabId);
        let opened = null;
        const off = bidi.onEvent((m) => { if (m.method === "browsingContext.userPromptOpened" && m.params.context === context) opened = m.params; });
        await inPage(context, `setTimeout(() => document.querySelector(${JSON.stringify(selector)}).click(), 0); 1`);
        for (let i = 0; i < 30 && !opened; i++) await sleep(100);
        off();
        if (opened) await bidi.send("browsingContext.handleUserPrompt", { context, accept });
        await sleep(250);
        return { native: !!opened, ans: await inPage(context, "document.getElementById('ans').textContent") };
      },
      disconnect: async () => { await message({ type: "setEnabled", enabled: false }); await waitConnected(false); },
      reconnect: async () => { await message({ type: "setEnabled", enabled: true }); await waitConnected(true); },
      plantOldHook: async (tabId) => inPage(await contextOf(tabId), OLD_HOOK),
      // A tab switch like the user's click (BiDi's browsingContext.activate sometimes never answers here).
      navigate: (tabId, url) => popupEval(`browser.tabs.update(${tabId}, { url: ${JSON.stringify(url)} }).then(() => true)`),
      openTab: (url) => popupEval(`browser.tabs.create({ url: ${JSON.stringify(url)}, active: false }).then((t) => t.id)`),
      activate: (tabId) => popupEval(`browser.tabs.update(${tabId}, { active: true }).then(() => true)`),
      retireOldHook: () => message({ type: "retireOldHook" }),
    },
  });

  // REMORA_ONLY=editor runs just the rich-editor checks: a quick run on a busy machine.
  if (process.env.REMORA_ONLY === "editor") {
    await editorSuite(hub, WEB_PORT, "firefox", { driver: "dom" });
    throw ONLY_DONE;
  }
  await dialogSuite(hub, WEB_PORT, "dom", "firefox");
  await frameSuite(hub, WEB_PORT, "firefox");
  await uploadDragSuite(hub, WEB_PORT, "firefox");
  await diagSuite(hub, WEB_PORT, "firefox", { backend: "dom" });
  await sensitiveSuite(hub, WEB_PORT, "firefox");
  await nativeDialogSuite(hub, WEB_PORT, "firefox", { oldHook: true });
  await screenshotFocusSuite(hub, WEB_PORT, "firefox");
  await ownershipSuite(hub, WEB_PORT, PORT, "firefox");
  await setupCheckSuite(hub, PORT, "firefox", { drivers: ["dom"] });
  await pauseSuite(hub, WEB_PORT, "firefox");
  await shareSuite(hub, WEB_PORT, "firefox");
  await editorSuite(hub, WEB_PORT, "firefox", { driver: "dom" });
  await wave1Suite(hub, WEB_PORT, "firefox", { driver: "dom" });
  await speedSuite(hub, WEB_PORT, "firefox", { driver: "dom" });
  await siteMemorySuite(hub, WEB_PORT, "firefox");
  await agentTabsSuite(hub, WEB_PORT, "firefox", async (a, b) => {
    const r = await popupEval(`Promise.all([browser.tabs.get(${a}), browser.tabs.get(${b})]).then(([x, y]) => JSON.stringify({ group: typeof browser.tabs.group, x: x.groupId, y: y.groupId }))`);
    const v = JSON.parse(r);
    return { ok: v.group !== "function" || (v.x > -1 && v.x === v.y), info: r };
  });
  const tabId = await driveSuite(hub, "dom", WEB_PORT, "firefox");

  const cdpErr = await hub.callTool({ name: "click", arguments: { tabId, x: 10, y: 10, driver: "cdp" } });
  check("asking for cdp in Firefox gives a clear error", cdpErr.isError && /doesn't give extensions/.test(textOf(cdpErr)), textOf(cdpErr));

  await call(hub, "tabs", { action: "close", tabId });
  await hub.close();
} catch (e) {
  if (e !== ONLY_DONE) results.failures++;
  if (e !== ONLY_DONE) console.log("FAIL  exception:", e.message);
} finally {
  web.close();
  daemon?.kill();
  try { await Promise.race([bidi?.send("browser.close"), sleep(5000)]); } catch {}
  bidi?.close();
  await sleep(1500);
  try {
    execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='firefox.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`, { stdio: "ignore" });
  } catch {}
  await sleep(1000);
  try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (e) { console.log(`(left the temp profile behind: ${e.code})`); }
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
