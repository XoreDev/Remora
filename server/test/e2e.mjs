// End-to-end test: throwaway Opera GX profile + unpacked extension + real MCP server over stdio.
// Usage (from remora/server):  node test/e2e.mjs
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT, SERVER, TOKEN, BRIDGE_DIR, extToken, cleanupKeys, sleep, results, check, startWeb, mcpClient as client, textOf, call, tabOf, driveSuite, dialogSuite, frameSuite, uploadDragSuite, agentTabsSuite, sensitiveSuite, diagSuite, nativeDialogSuite, screenshotFocusSuite, ownershipSuite, setupCheckSuite, pauseSuite, editorSuite, wave1Suite, speedSuite, siteMemorySuite, harness, approveWhenAsked } from "./shared.mjs";
import { shareSuite } from "./share.mjs";
const ONLY_DONE = new Error("REMORA_ONLY: done");

const EXT = path.join(ROOT, "extension");
// What the manifest's "key" gives every unpacked install (docs/manual-setup.md quotes it too).
const EXTENSION_ID = "cogmbhkcekhjofpchejfkmlgpneminli";
const PORT = 17399, CDP_PORT = 9333, WEB_PORT = 17398;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA, "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "remora-e2e-"));
const web = startWeb(WEB_PORT);
const mcpClient = () => client(PORT);

let opera, swEval, daemon;
// Kill every Opera process using the temp profile (Opera spawns a process tree).
// Waits (up to ~10s) until they're all gone, so a relaunch doesn't hit the old profile lock.
function killOpera() {
  try {
    execSync(`powershell -NoProfile -Command "for ($i = 0; $i -lt 20; $i++) { $p = Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' }; if (-not $p) { break }; $p | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 }"`, { stdio: "ignore" });
  } catch {}
}
try {
  // Always-on daemon owns the port; MCP clients relay through it (the real setup).
  daemon = spawn(process.execPath, [SERVER, "--daemon"], {
    env: { ...process.env, REMORA_PORT: String(PORT) }, stdio: ["ignore", "ignore", "pipe"],
  });
  let daemonLog = "";
  daemon.stderr.on("data", (d) => (daemonLog += d));
  for (let i = 0; i < 60 && !daemonLog.includes("daemon hub listening"); i++) await sleep(250);
  check("daemon starts and owns the port", daemonLog.includes("daemon hub listening"));

  let hub = await mcpClient();

  // --- launch Opera GX with the unpacked extension in a temp profile
  const launchOpera = () => {
    opera = spawn(OPERA, [
      `--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
      `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "about:blank",
    ], { stdio: "ignore", detached: false });
  };
  // --- find the extension service worker
  let sw;
  const findSw = async () => {
    sw = null;
    for (let i = 0; i < 60 && !sw; i++) {
      await sleep(500);
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        // Edge and others run built-in extensions with a background.js too: pick ours by its manifest name.
        for (const t of list.filter((t) => t.type === "service_worker" && t.url.endsWith("/background.js"))) {
          const name = await new Promise((resolve) => {
            const s = new WebSocket(t.webSocketDebuggerUrl);
            s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "chrome.runtime.getManifest().name", returnByValue: true } })));
            s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(m.result?.result?.value); } });
            s.on("error", () => resolve(null));
            setTimeout(() => resolve(null), 2000);
          });
          if (name === "Remora") { sw = t; break; }
        }
      } catch {}
    }
  };
  launchOpera();
  await findSw();
  check(`extension service worker loaded (${path.basename(OPERA)})`, !!sw, sw?.url);
  if (!sw) throw new Error("extension did not load");

  swEval = (expression) => new Promise((resolve, reject) => {
    const s = new WebSocket(sw.webSocketDebuggerUrl);
    s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })));
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.id !== 1) return;
      s.close();
      const r = m.result;
      if (r?.exceptionDetails) return reject(new Error("swEval: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)));
      resolve(r?.result?.value);
    });
    s.on("error", reject);
  });
  // Only the test port is seeded. The token comes from the popup's Get token button, like a real user.
  // (The worker can show up in /json/list a moment before its extension APIs exist: retry.)
  for (let i = 0; ; i++) {
    try { await swEval(`chrome.storage.local.set(${JSON.stringify({ port: PORT })})`); break; }
    catch (e) { if (i >= 20 || !/chrome is not defined/.test(e.message)) throw e; await sleep(250); }
  }

  const popupUrl = sw.url.replace(/background\.js$/, "popup.html");
  const extOrigin = popupUrl.replace(/\/popup\.html$/, "");
  const popupTarget = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${popupUrl}`, { method: "PUT" })).json();
  await sleep(1000);
  const popupEval = (expression) => new Promise((resolve, reject) => {
    const s = new WebSocket(popupTarget.webSocketDebuggerUrl);
    s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } })));
    s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(m.result?.result?.value); } });
    s.on("error", reject);
  });

  const expected = { win32: "Set-Clipboard", darwin: "pbcopy", linux: "xclip" }[process.platform];
  const helpCmd = await popupEval("document.getElementById('tokenHelpCmd').textContent");
  check("popup shows the token command for this OS", typeof helpCmd === "string" && helpCmd.includes(expected), helpCmd);
  check("auto-connect is on by default", (await popupEval("String(document.getElementById('autoConnect').checked)")) === "true");
  check("popup offers Get token while no token is set", (await popupEval("String(document.getElementById('pair').hidden)")) === "false");

  await popupEval("document.getElementById('pair').click()");
  // No trust on first use: even the first extension waits until the user approves the code its popup shows.
  const first = await approveWhenAsked(PORT, extOrigin, () => popupEval("document.getElementById('detail').textContent"));
  check("the first extension waits for approval too, and its popup shows the same code", !!first.code && first.shown?.includes(first.code), `code ${first.code}: ${first.shown}`);
  let status;
  for (let i = 0; i < 30; i++) {
    status = JSON.parse(textOf(await call(hub, "status")));
    if (status.extensionConnected) break;
    await sleep(500);
  }
  check("Get token pairs and the extension connects", status.extensionConnected, status.extension?.userAgent?.match(/OPR\/[\d.]+/)?.[0]);
  const stored = await swEval("chrome.storage.local.get('token').then((c) => c.token)");
  check("it saved the extension-only key, not the full token", stored === extToken() && stored !== TOKEN);
  check("the manifest key fixes the extension ID", extOrigin === `chrome-extension://${EXTENSION_ID}`, extOrigin);
  check("status lists the paired extension", status.pairedExtensions?.some((p) => p.origin === extOrigin && p.browser === "chromium"),
    JSON.stringify(status.pairedExtensions));
  await sleep(500);
  check("popup hides Get token once connected", (await popupEval("String(document.getElementById('pair').hidden)")) === "true");
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${popupTarget.id}`).catch(() => {});

  // The extension key can't be used to send commands, and only extensions can pair.
  const asClient = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: extToken() })));
    s.on("close", (code) => resolve(code));
    s.on("error", () => resolve(-1));
  });
  check("extension key is refused for sending commands", asClient === 4001, `close code ${asClient}`);
  const pairNoOrigin = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
    let got = null;
    s.on("open", () => s.send(JSON.stringify({ type: "pair" })));
    s.on("message", (raw) => (got = String(raw)));
    s.on("close", (code) => resolve(got ? "got token" : code));
    s.on("error", () => resolve(-1));
  });
  check("a non-extension program can't pair", pairNoOrigin === 4004, `result ${pairNoOrigin}`);

  // --- the harness: recording as the popup does it, and a "user" who answers real dialogs through the
  // browser's own debugging port (a separate connection, not Remora's).
  const OLD_HOOK = execSync("git show 7d1e4ee:extension/console-hook.js", { cwd: ROOT, encoding: "utf8" });
  const pageSession = async (tabId) => {
    const url = await swEval(`chrome.tabs.get(${tabId}).then((t) => t.url)`);
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const t = list.find((x) => x.type === "page" && x.url === url);
    if (!t) throw new Error("no page target for " + url);
    const s = new WebSocket(t.webSocketDebuggerUrl);
    await new Promise((r, j) => { s.on("open", r); s.on("error", j); });
    let n = 0;
    const waiting = new Map(), handlers = new Map();
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
      else if (m.method) handlers.get(m.method)?.(m.params);
    });
    return {
      send: (method, params = {}) => new Promise((r) => { const id = ++n; waiting.set(id, r); s.send(JSON.stringify({ id, method, params })); }),
      on: (method, fn) => handlers.set(method, fn),
      close: () => s.close(),
    };
  };
  const waitConnected = async (want) => {
    for (let i = 0; i < 40; i++) {
      const st = JSON.parse(textOf(await call(hub, "status")));
      if (st.extensionConnected === want && (await swEval("remoraState().status")) === (want ? "connected" : "off")) return;
      await sleep(250);
    }
  };
  // The popup's Pause button, pressed in a popup page opened just for it (as the person would open the popup).
  let shotN = 0;
  const inPopup = async (query, expression, shotName = "") => {
    const t = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${popupUrl}${query}`, { method: "PUT" })).json();
    await sleep(500);
    const s = new WebSocket(t.webSocketDebuggerUrl);
    const send = (id, method, params) => new Promise((resolve, reject) => {
      const on = (raw) => { const m = JSON.parse(raw); if (m.id === id) { s.off("message", on); resolve(m.result); } };
      s.on("message", on);
      s.send(JSON.stringify({ id, method, params }));
      s.once("error", reject);
    });
    await new Promise((r, j) => { s.once("open", r); s.once("error", j); });
    const v = (await send(1, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
    if (process.env.REMORA_POPUP_SHOTS && shotName) {
      await send(2, "Emulation.setDeviceMetricsOverride", { width: 300, height: 640, deviceScaleFactor: 2, mobile: false });
      const img = await send(3, "Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      fs.writeFileSync(path.join(process.env.REMORA_POPUP_SHOTS, `${String(++shotN).padStart(2, "0")}-${shotName}.png`), Buffer.from(img.data, "base64"));
    }
    s.close();
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${t.id}`).catch(() => {});
    return v;
  };
  const SHARE_PRESS = (id, minutes) => `(async () => { await new Promise((r) => setTimeout(r, 400));
    if (${id == null} ) { if (!document.getElementById("shareOff").hidden) document.getElementById("shareOff").click(); }
    else { document.getElementById("shareMinutes").value = "${minutes}"; document.getElementById("shareOn").click(); }
    await new Promise((r) => setTimeout(r, 600)); return document.getElementById("shareNote").textContent; })()`;
  const pressPause = (on) => inPopup("", `(async () => { await new Promise((r) => setTimeout(r, 400)); const b = document.getElementById("pause"); if ((b.textContent === "Resume") !== ${on}) { b.click(); await new Promise((r) => setTimeout(r, 500)); } return document.getElementById("pauseNote").textContent; })()`, on ? "paused" : "resumed");
  Object.assign(harness, {
    share: (tabId, minutes = 15) => inPopup(`?tab=${tabId}`, SHARE_PRESS(tabId, minutes), "sharing"),
    stopShare: () => inPopup("", SHARE_PRESS(null), "share-stopped"),
    pause: pressPause,
    badge: () => swEval("chrome.action.getBadgeText({})"),
    popupUrl,
    grant: (tabId, o) => swEval(`remoraRecord(${tabId}, ${JSON.stringify(o)}).then(() => true)`),
    stop: (tabId) => swEval(`remoraStopRecording(${tabId}).then(() => true)`),
    debug: async () => JSON.parse(await swEval("JSON.stringify(remoraDiagDebug())")),
    setShotDelay: (ms) => swEval(`self.__remoraTestShotDelay = ${ms}; true`),
    shotCache: () => swEval("remoraShotCache()"),
    siteMemory: async () => JSON.parse(await swEval("remoraSiteMemory().then((r) => JSON.stringify(r))")),
    clearSiteMemory: async () => JSON.parse(await swEval("remoraClearSiteMemory().then((r) => JSON.stringify(r))")),
    // Storage as 0.3.0 left it (a plain list of tab ids), then re-read as after an update.
    plantLegacyOwners: (ids) => swEval(`chrome.storage.session.set({ agentTabs: ${JSON.stringify(ids)} }).then(() => remoraReloadOwners())`),
    user: {
      async answer(tabId, selector, accept) {
        const c = await pageSession(tabId);
        let opened = null;
        c.on("Page.javascriptDialogOpening", (p) => (opened = p));
        await c.send("Page.enable");
        await c.send("Runtime.evaluate", { expression: `setTimeout(() => document.querySelector(${JSON.stringify(selector)}).click(), 0); 1` });
        for (let i = 0; i < 30 && !opened; i++) await sleep(100);
        if (opened) await c.send("Page.handleJavaScriptDialog", { accept });
        await sleep(250);
        const ans = (await c.send("Runtime.evaluate", { expression: "document.getElementById('ans').textContent", returnByValue: true })).result?.result?.value;
        c.close();
        return { native: !!opened, ans, browserShowsIt: opened?.hasBrowserHandler };
      },
      // The popup's Disconnect: the setEnabled message, which ends recording and releases the debugger.
      disconnect: async () => { await swEval("remoraSetEnabled(false)"); await waitConnected(false); },
      reconnect: async () => { await swEval("remoraSetEnabled(true)"); await waitConnected(true); },
      navigate: (tabId, url) => swEval(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(url)} }).then(() => true)`),
      async openTab(url) {
        await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${url}`, { method: "PUT" });
        for (let i = 0; i < 20; i++) {
          const id = await swEval(`chrome.tabs.query({}).then((ts) => ts.find((t) => (t.url || t.pendingUrl) === ${JSON.stringify(url)})?.id ?? null)`);
          if (id) return id;
          await sleep(150);
        }
        throw new Error("the user's tab didn't open");
      },
      async activate(tabId) {
        const url = await swEval(`chrome.tabs.get(${tabId}).then((t) => t.url)`);
        const t = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((x) => x.type === "page" && x.url === url);
        await fetch(`http://127.0.0.1:${CDP_PORT}/json/activate/${t.id}`);
      },
      async plantOldHook(tabId) {
        const c = await pageSession(tabId);
        await c.send("Runtime.evaluate", { expression: OLD_HOOK });
        c.close();
      },
      retireOldHook: () => swEval("remoraRetireOldHook()"),
    },
  });

  // REMORA_ONLY=editor or REMORA_ONLY=wave1 runs just those checks: a quick run on a busy machine.
  if (process.env.REMORA_ONLY === "editor") {
    await editorSuite(hub, WEB_PORT, "cdp", { driver: "cdp" });
    await editorSuite(hub, WEB_PORT, "chromium dom", { driver: "dom" });
    throw ONLY_DONE;
  }
  if (process.env.REMORA_ONLY === "wave1") {
    await wave1Suite(hub, WEB_PORT, "cdp", { driver: "cdp" });
    await wave1Suite(hub, WEB_PORT, "chromium dom", { driver: "dom" });
    throw ONLY_DONE;
  }
  if (process.env.REMORA_ONLY === "sitemem") {
    await siteMemorySuite(hub, WEB_PORT, "chromium");
    throw ONLY_DONE;
  }
  await wave1Suite(hub, WEB_PORT, "cdp", { driver: "cdp" });
  await wave1Suite(hub, WEB_PORT, "chromium dom", { driver: "dom" });
  await speedSuite(hub, WEB_PORT, "cdp", { driver: "cdp" });
  await speedSuite(hub, WEB_PORT, "chromium dom", { driver: "dom" });
  await siteMemorySuite(hub, WEB_PORT, "chromium");
  // Chromium-specific Wave 1 internals: panic-pause hotkey, DevTools conflict auto-fallback, per-tab serialization.
  {
    const wt = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${WEB_PORT}/counter` })).tabId;
    try {
      const snap = textOf(await call(hub, "read_page", { tabId: wt }));
      const cRef = snap.match(/\[(\d+)\] button "Count"/)?.[1];

      // Panic-pause hotkey strictly pauses (never accidentally resumes on a second press).
      await swEval(`remoraTriggerCommand("pause-remora").then(() => true)`);
      const stP = JSON.parse(textOf(await call(hub, "status")));
      const refused = await hub.callTool({ name: "click", arguments: { tabId: wt, ref: cRef } });
      await swEval(`remoraTriggerCommand("pause-remora").then(() => true)`);
      const stP2 = JSON.parse(textOf(await call(hub, "status")));
      check("panic-pause hotkey pauses immediately and never accidentally resumes [cdp]",
        stP.paused === true && refused.isError && /Paused by the user/.test(textOf(refused)) && stP2.paused === true);
      await swEval(`remoraPause(false).then(() => true)`);
      await call(hub, "read_page", { tabId: wt });

      // DevTools-attached conflict: auto falls back cleanly to dom; explicit cdp gives clear error.
      await swEval(`chrome.debugger.detach({ tabId: ${wt} }).catch(() => {}); self.__remoraTestAttachError = "Another debugger is already attached to the tab with id: ${wt}"; true`);
      const snap2 = textOf(await call(hub, "read_page", { tabId: wt }));
      const cRef2 = snap2.match(/\[(\d+)\] button "Count"/)?.[1];
      const autoRes = textOf(await call(hub, "click", { tabId: wt, ref: cRef2 }));
      const forcedErr = await hub.callTool({ name: "click", arguments: { tabId: wt, ref: cRef2, driver: "cdp" } });
      await swEval(`self.__remoraTestAttachError = null; true`);
      check("DevTools conflict: auto falls back to dom with clear note [cdp]",
        /via dom/.test(autoRes) && /DevTools is open/.test(autoRes), autoRes);
      check("DevTools conflict: explicit driver cdp reports actionable error [cdp]",
        forcedErr.isError && /DevTools/.test(textOf(forcedErr)), textOf(forcedErr));

      // Per-tab mutation serialization: concurrent clicks from two sessions execute sequentially with zero lost clicks.
      const peer = await mcpClient();
      try {
        const beforeCount = Number(textOf(await call(hub, "javascript", { tabId: wt, code: "document.getElementById('n').textContent" })));
        await Promise.all([
          call(hub, "click", { tabId: wt, ref: cRef2, changes: false }),
          call(peer, "click", { tabId: wt, ref: cRef2, changes: false }),
          call(hub, "click", { tabId: wt, ref: cRef2, changes: false }),
        ]);
        const afterCount = Number(textOf(await call(hub, "javascript", { tabId: wt, code: "document.getElementById('n').textContent" })));
        check("per-tab serialization executes concurrent mutations cleanly with zero lost clicks [cdp]",
          afterCount === beforeCount + 3, `before=${beforeCount} after=${afterCount}`);
      } finally {
        await peer.close().catch(() => {});
      }
    } finally {
      await swEval(`self.__remoraTestAttachError = null; remoraPause(false).catch(() => {})`).catch(() => {});
      await call(hub, "tabs", { action: "close", tabId: wt }).catch(() => {});
    }
  }
  await dialogSuite(hub, WEB_PORT, "cdp");
  await frameSuite(hub, WEB_PORT, "cdp");
  await uploadDragSuite(hub, WEB_PORT, "cdp");
  await diagSuite(hub, WEB_PORT, "cdp", { backend: "cdp" });
  {
    // The popup's own recording controls, on a page tab (?tab= points the popup at it).
    const net = tabOf(await call(hub, "tabs", { action: "create", url: `http://127.0.0.1:${WEB_PORT}/net` })).tabId;
    const pt = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${popupUrl}?tab=${net}`, { method: "PUT" })).json();
    await sleep(1000);
    const popupCmd = (method, params) => new Promise((resolve, reject) => {
      const s = new WebSocket(pt.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
      s.on("open", () => s.send(JSON.stringify({ id: 1, method, params })));
      s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(m.result); } });
      s.on("error", reject);
    });
    const inPopup = async (expression) => (await popupCmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
    // REMORA_SHOTS=<folder>: also save what the popup looks like (off, then recording).
    const shot = async (name) => {
      if (!process.env.REMORA_SHOTS) return;
      await popupCmd("Emulation.setDeviceMetricsOverride", { width: 300, height: 760, deviceScaleFactor: 1, mobile: false });
      const r = await popupCmd("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(process.env.REMORA_SHOTS, name), Buffer.from(r.data, "base64"));
    };
    const shown = () => inPopup("document.getElementById('diagState').textContent");
    check("popup: recording is off for a page tab by default", (await shown()) === "Off for this tab.", await shown());
    await shot("popup-record-off.png");
    check("popup: the status line is announced to screen readers", (await inPopup("document.getElementById('diagState').getAttribute('aria-live')")) === "polite");
    await inPopup("document.getElementById('diagMinutes').value = '5'; document.getElementById('diagOn').click(); true");
    await sleep(800);
    check("popup: Record this tab starts it, with the time left", /^Recording this tab: 5 min left.$/.test(await shown()), await shown());
    await shot("popup-recording.png");
    check("popup: the agent can read that tab while it's on", !/isn't recorded/.test(textOf(await call(hub, "network", { tabId: net }))));
    await inPopup("document.getElementById('diagOff').click(); true");
    await sleep(800);
    check("popup: Stop recording ends it", (await shown()) === "Off for this tab." && /the user stopped it/.test(textOf(await call(hub, "network", { tabId: net }))), await shown());
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${pt.id}`).catch(() => {});
    await call(hub, "tabs", { action: "close", tabId: net });
  }
  await sensitiveSuite(hub, WEB_PORT, "cdp", { prompt: true });
  await nativeDialogSuite(hub, WEB_PORT, "cdp", { oldHook: true });
  await screenshotFocusSuite(hub, WEB_PORT, "cdp", { driver: "cdp" });
  await screenshotFocusSuite(hub, WEB_PORT, "chromium dom capture", { driver: "dom" });
  await ownershipSuite(hub, WEB_PORT, PORT, "cdp", { popup: true });
  await setupCheckSuite(hub, PORT, "chromium", { drivers: ["cdp", "dom"] });
  await pauseSuite(hub, WEB_PORT, "chromium");
  await shareSuite(hub, WEB_PORT, "chromium");
  await agentTabsSuite(hub, WEB_PORT, "cdp", async (a, b) => {
    const r = JSON.parse(await swEval(`Promise.all([chrome.tabs.get(${a}), chrome.tabs.get(${b})]).then(async ([x, y]) => JSON.stringify({ x: x.groupId, y: y.groupId, title: x.groupId > -1 ? (await chrome.tabGroups.get(x.groupId)).title : null }))`));
    // Opera has tabs.group but ignores it; every other Chromium browser groups them.
    const opera = /OPR\//.test(await swEval("navigator.userAgent"));
    return { ok: opera ? r.x === -1 : r.x > -1 && r.x === r.y && r.title === "Remora", info: (opera ? "Opera ignores tab groups: " : "") + JSON.stringify(r) };
  });
  await editorSuite(hub, WEB_PORT, "cdp", { driver: "cdp" });
  await editorSuite(hub, WEB_PORT, "chromium dom", { driver: "dom" });
  await driveSuite(hub, "cdp", WEB_PORT);
  // Same checks with page events only: what Firefox and Safari use.
  await swEval(`chrome.storage.local.set({ driver: "dom" })`);
  // Nothing is registered to run in every page, with either input method (0.3.0 registered a hook here).
  await sleep(300);
  const registered = await swEval("chrome.scripting.getRegisteredContentScripts().then((r) => r.length)");
  check("no script is registered to run in every page", registered === 0, `${registered} registered`);
  const tabId = await driveSuite(hub, "dom", WEB_PORT);
  await dialogSuite(hub, WEB_PORT, "dom", "chromium dom");
  await diagSuite(hub, WEB_PORT, "chromium dom", { backend: "dom" });
  await sensitiveSuite(hub, WEB_PORT, "chromium dom");
  await nativeDialogSuite(hub, WEB_PORT, "chromium dom", { oldHook: true });
  await swEval(`chrome.storage.local.set({ driver: "auto" })`);

  // --- second Claude session relays through the hub
  const relay = await mcpClient();
  const rs = JSON.parse(textOf(await call(relay, "status")));
  const rtabs = textOf(await call(relay, "tabs", { action: "list" }));
  check("second MCP instance relays through hub", rs.extensionConnected && new RegExp(`^[* ]${tabId} `, "m").test(rtabs));
  await relay.close();

  // --- hammering Reconnect must end connected, with the popup state agreeing
  await swEval("for (let i = 0; i < 8; i++) remoraReconnect(); true");
  await sleep(3000);
  const afterSpam = JSON.parse(textOf(await call(hub, "status")));
  const popupState = await swEval("remoraState().status");
  const stillWorks = new RegExp(`^[* ]${tabId} `, "m").test(textOf(await call(hub, "tabs", { action: "list" })));
  check("reconnect spam: still connected, popup says connected, commands work",
    afterSpam.extensionConnected && popupState === "connected" && stillWorks, `popup=${popupState}`);

  // --- bad token is rejected
  const rejected = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: "nope" })));
    s.on("close", (code) => resolve(code));
    s.on("error", () => resolve(-1));
  });
  check("wrong token rejected", rejected === 4001, `close code ${rejected}`);

  const webOrigin = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: "https://evil.example" });
    s.on("open", () => resolve("opened"));
    s.on("error", () => resolve("refused"));
  });
  check("web-page origin refused", webOrigin === "refused");

  // --- pairing a second extension needs the user's approval
  const OTHER = "chrome-extension://otherbrowserprofile";
  const pairingCall = (params) => new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`);
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "client", token: TOKEN })));
    s.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.type === "welcome") return s.send(JSON.stringify({ id: 1, method: "__pairing", params }));
      if (m.id === 1) { s.close(); resolve(m); }
    });
  });
  const askPair = (origin) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin });
    const r = { sock: s, code: null, token: null, closed: null };
    s.on("open", () => s.send(JSON.stringify({ type: "pair", browser: "other-browser" })));
    s.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "pending") r.code = m.code; if (m.type === "paired") r.token = m.token; });
    s.on("close", (c) => (r.closed = c));
    return r;
  };
  const helloAs = (origin, token) => new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin });
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "extension", token, browser: "other-browser" })));
    s.on("message", (raw) => JSON.parse(raw).type === "welcome" && resolve({ ok: true, sock: s }));
    s.on("close", (c) => resolve({ ok: false, code: c }));
    s.on("error", () => resolve({ ok: false, code: -1 }));
  });
  const sneaky = await helloAs(OTHER, extToken());
  check("an unapproved extension can't connect with the extension key", !sneaky.ok && sneaky.code === 4001, `close ${sneaky.code}`);
  const req = askPair(OTHER);
  for (let i = 0; i < 20 && !req.code; i++) await sleep(100);
  check("a second extension's Get token waits for approval with a code", /^\d{6}$/.test(req.code || "") && !req.token, `code ${req.code}`);
  const listed = JSON.parse(textOf(await call(hub, "status")));
  check("status shows the waiting request", listed.pairingRequests?.some((q) => q.code === req.code && q.origin === OTHER));
  const wrong = await pairingCall({ action: "approve", code: "000000" });
  check("a wrong code approves nothing", !!wrong.error && !req.token, wrong.error);
  const denyReq = askPair("chrome-extension://deniedextension");
  for (let i = 0; i < 20 && !denyReq.code; i++) await sleep(100);
  await pairingCall({ action: "deny", code: denyReq.code });
  for (let i = 0; i < 20 && denyReq.closed == null; i++) await sleep(100);
  check("deny closes the request without a key", denyReq.closed === 4005 && !denyReq.token, `close ${denyReq.closed}`);
  const ok = await pairingCall({ action: "approve", code: req.code });
  for (let i = 0; i < 20 && !req.token; i++) await sleep(100);
  check("approve gives it the key", !ok.error && req.token === extToken(), ok.error || "");

  // The real extension, removed and asking again, shows the code and connects once it's approved.
  const extOriginNow = JSON.parse(textOf(await call(hub, "status"))).pairedExtensions.find((p) => p.browser === "chromium").origin;
  await pairingCall({ action: "forget", origin: extOriginNow });
  await sleep(1000);
  await swEval("remoraPair()");
  let waiting;
  for (let i = 0; i < 30; i++) { waiting = (await pairingCall({ action: "list" })).result.requests.find((q) => q.origin === extOriginNow); if (waiting) break; await sleep(200); }
  await sleep(300);
  const shown = await swEval("JSON.stringify(remoraState())");
  check("the extension shows the same code while it waits", !!waiting && shown.includes('"approval"') && shown.includes(waiting.code), shown);
  await pairingCall({ action: "approve", code: waiting?.code });
  let backOn;
  for (let i = 0; i < 30; i++) {
    backOn = JSON.parse(textOf(await call(hub, "status")));
    if (backOn.extension?.browser === "chromium" && (await swEval("remoraState().status")) === "connected") break;
    await sleep(250);
  }
  check("once approved it connects by itself", backOn.extension?.browser === "chromium" && (await swEval("remoraState().status")) === "connected", await swEval("remoraState().status"));

  // --- a second browser taking over: this one stays off until Connect (no stealing it back every retry)
  const other = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: "chrome-extension://otherbrowserprofile" });
    s.on("open", () => s.send(JSON.stringify({ type: "hello", role: "extension", token: extToken(), browser: "other-browser" })));
    s.on("message", (raw) => JSON.parse(raw).type === "welcome" && resolve(s));
    s.on("error", () => resolve(null));
  });
  await sleep(1000);
  await swEval("remoraAutoConnect()");
  await sleep(2000);
  const takenState = await swEval("remoraState().status");
  const holder = JSON.parse(textOf(await call(hub, "status"))).extension?.browser;
  check("taken over by another browser: retries don't take it back", !!other && takenState === "replaced" && holder === "other-browser", `popup=${takenState} holder=${holder}`);
  await swEval("remoraReconnect()");
  let back;
  for (let i = 0; i < 20; i++) { back = JSON.parse(textOf(await call(hub, "status"))); if (back.extension?.browser === "chromium") break; await sleep(250); }
  check("Connect takes it back", back.extension?.browser === "chromium" && (await swEval("remoraState().status")) === "connected");
  other?.close();
  const forgot = await pairingCall({ action: "forget", origin: OTHER });
  const afterForget = await helloAs(OTHER, extToken());
  check("forget removes it: it can't connect any more", forgot.result?.forgotten === OTHER && !afterForget.ok && afterForget.code === 4001, `close ${afterForget.code}`);

  // --- Disconnect stays off until Connect
  const connectedAt = JSON.parse(textOf(await call(hub, "status"))).extension.connectedAt;
  await swEval("chrome.storage.local.set({ enabled: false })");
  await sleep(1500);
  const offNow = JSON.parse(textOf(await call(hub, "status")));
  await sleep(8000); // longer than several retry/alarm cycles
  const offLater = JSON.parse(textOf(await call(hub, "status")));
  const offState = await swEval("remoraState().status");
  check("Disconnect drops the connection and it stays off", !offNow.extensionConnected && !offLater.extensionConnected && offState === "off", `popup=${offState}`);

  await swEval("chrome.storage.local.set({ enabled: true })");
  let reconn;
  for (let i = 0; i < 20; i++) { reconn = JSON.parse(textOf(await call(hub, "status"))); if (reconn.extensionConnected) break; await sleep(250); }
  check("Connect re-establishes it", reconn.extensionConnected && (await swEval("remoraState().status")) === "connected");

  // --- Claude sessions coming and going don't drop Opera's connection (daemon holds it)
  const before = JSON.parse(textOf(await call(hub, "status"))).extension.connectedAt;
  await hub.close();
  await sleep(2000);
  hub = await mcpClient();
  const after = JSON.parse(textOf(await call(hub, "status")));
  check("connection survives MCP session restart", after.extensionConnected && after.extension.connectedAt === before && before !== connectedAt);
  check("the always-on bridge holds the hub, not a session copy", after.hub?.alwaysOn === true, JSON.stringify(after.hub));

  // --- an updated bridge (newer code) takes the hub over and the extension follows it by itself
  const newer = new Client({ name: "e2e-newer", version: "0" });
  await newer.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER], stderr: "inherit",
    env: { ...process.env, REMORA_PORT: String(PORT), REMORA_STAMP: String(Date.now() + 1e9) },
  }));
  let moved;
  for (let i = 0; i < 40; i++) {
    moved = JSON.parse(textOf(await call(newer, "status")));
    if (moved.hub?.alwaysOn === false && moved.extensionConnected) break;
    await sleep(250);
  }
  check("newer code takes the hub and the extension reconnects to it", moved.hub?.alwaysOn === false && moved.extensionConnected,
    JSON.stringify(moved.hub));
  const stillWorks2 = new RegExp(`^[* ]${tabId} `, "m").test(textOf(await call(newer, "tabs", { action: "list" })));
  check("commands work through the new hub", stillWorks2);

  // --- "Connect automatically when the browser opens", with real browser restarts
  // Close Opera the way a user does (Browser.close), so it saves settings to disk first.
  const closeOpera = async () => {
    try {
      const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
      await new Promise((resolve) => {
        const s = new WebSocket(webSocketDebuggerUrl);
        s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Browser.close" })));
        s.on("close", resolve);
        s.on("error", resolve);
        setTimeout(resolve, 5000);
      });
    } catch {}
    killOpera(); // waits until every process is gone (and stops any that hang)
  };
  const restartOpera = async () => {
    await closeOpera();
    await sleep(1000);
    launchOpera();
    await findSw();
    if (!sw) throw new Error("extension did not load after restart");
    for (let i = 0; ; i++) {
      try { await swEval("chrome.storage.local.get('token').then(() => true)"); break; }
      catch (e) { if (i >= 20) throw e; await sleep(250); }
    }
  };
  const waitStatus = async (pred, seconds) => {
    let st;
    for (let i = 0; i < seconds * 4; i++) {
      st = JSON.parse(textOf(await call(newer, "status")));
      if (pred(st)) break;
      await sleep(250);
    }
    return st;
  };
  await swEval("chrome.storage.local.set({ enabled: false })"); // Disconnect pressed before closing the browser
  await waitStatus((st) => !st.extensionConnected, 5);
  await restartOpera();
  let st = await waitStatus((s) => s.extensionConnected, 20);
  check("auto-connect on: connects when the browser opens, even after Disconnect",
    st.extensionConnected && (await swEval("remoraState().status")) === "connected", `popup=${await swEval("remoraState().status")}`);

  await swEval("chrome.storage.local.set({ autoConnect: false })");
  await restartOpera();
  const kept = await swEval("chrome.storage.local.get('autoConnect').then((c) => String(c.autoConnect))");
  check("the auto-connect setting survives a browser restart", kept === "false", kept);
  await sleep(6000);
  st = JSON.parse(textOf(await call(newer, "status")));
  const offAfterRestart = await swEval("remoraState().status");
  check("auto-connect off: stays disconnected when the browser opens", !st.extensionConnected && offAfterRestart === "off",
    `popup=${offAfterRestart}`);
  await swEval("chrome.storage.local.set({ enabled: true })"); // Connect pressed
  st = await waitStatus((s) => s.extensionConnected, 10);
  check("auto-connect off: pressing Connect still connects", st.extensionConnected);
  await newer.close();

  await call(hub, "tabs", { action: "close", tabId }).catch(() => {});
  await hub.close();
} catch (e) {
  if (e !== ONLY_DONE) results.failures++;
  if (e !== ONLY_DONE) console.log("FAIL  exception:", e.message);
} finally {
  web.close();
  daemon?.kill();
  // The outdated daemon restarts itself when newer code takes over: stop that copy too.
  try {
    const dlog = fs.readFileSync(path.join(BRIDGE_DIR, "daemon.log"), "utf8");
    for (const m of dlog.matchAll(/restarting on the new code as pid (\d+)/g)) try { process.kill(Number(m[1])); } catch {}
  } catch {}
  killOpera();
  await sleep(1000);
  try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); }
  catch (e) { console.log(`note: couldn't delete the temp profile ${PROFILE}: ${e.code}`); }
  cleanupKeys();
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
