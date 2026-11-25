// End-to-end test: throwaway Opera GX profile + unpacked extension + real MCP server over stdio.
// Usage (from opera-bridge/server):  node test/e2e.mjs
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, SERVER, TOKEN, sleep, results, check, startWeb, mcpClient as client, textOf, call, driveSuite } from "./shared.mjs";

const EXT = path.join(ROOT, "extension");
const PORT = 17399, CDP_PORT = 9333, WEB_PORT = 17398;
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA, "Programs", "Opera GX", "opera.exe");
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "gx-bridge-e2e-"));
const web = startWeb(WEB_PORT);
const mcpClient = () => client(PORT);

let opera, swEval, daemon;
try {
  // Always-on daemon owns the port; MCP clients relay through it (the real setup).
  daemon = spawn(process.execPath, [SERVER, "--daemon"], {
    env: { ...process.env, OPERA_BRIDGE_PORT: String(PORT) }, stdio: ["ignore", "ignore", "pipe"],
  });
  let daemonLog = "";
  daemon.stderr.on("data", (d) => (daemonLog += d));
  for (let i = 0; i < 20 && !daemonLog.includes("daemon hub listening"); i++) await sleep(250);
  check("daemon starts and owns the port", daemonLog.includes("daemon hub listening"));

  let hub = await mcpClient();

  // --- launch Opera GX with the unpacked extension in a temp profile
  opera = spawn(OPERA, [
    `--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "about:blank",
  ], { stdio: "ignore", detached: false });

  // --- find the extension service worker and seed its token/port
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      sw = list.find((t) => t.type === "service_worker" && t.url.endsWith("/background.js"));
    } catch {}
  }
  check("extension service worker loaded in Opera GX", !!sw, sw?.url);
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
  // The worker can show up in /json/list a moment before its extension APIs exist: retry.
  for (let i = 0; ; i++) {
    try { await swEval(`chrome.storage.local.set(${JSON.stringify({ token: TOKEN, port: PORT })})`); break; }
    catch (e) { if (i >= 20 || !/chrome is not defined/.test(e.message)) throw e; await sleep(250); }
  }

  let status;
  for (let i = 0; i < 30; i++) {
    status = JSON.parse(textOf(await call(hub, "status")));
    if (status.extensionConnected) break;
    await sleep(500);
  }
  check("extension connects to bridge", status.extensionConnected, status.extension?.userAgent?.match(/OPR\/[\d.]+/)?.[0]);

  // Popup shows the token-copy command for this OS.
  const popupUrl = sw.url.replace(/background\.js$/, "popup.html");
  const popupTarget = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${popupUrl}`, { method: "PUT" })).json();
  await sleep(1000);
  const helpCmd = await new Promise((resolve, reject) => {
    const s = new WebSocket(popupTarget.webSocketDebuggerUrl);
    s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.getElementById('tokenHelpCmd').textContent", returnByValue: true } })));
    s.on("message", (raw) => { const m = JSON.parse(raw); if (m.id === 1) { s.close(); resolve(m.result?.result?.value); } });
    s.on("error", reject);
  });
  const expected = { win32: "Set-Clipboard", darwin: "pbcopy", linux: "xclip" }[process.platform];
  check("popup shows the token command for this OS", typeof helpCmd === "string" && helpCmd.includes(expected), helpCmd);
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${popupTarget.id}`).catch(() => {});

  await driveSuite(hub, "cdp", WEB_PORT);
  // Same checks with page events only: what Firefox and Safari use.
  await swEval(`chrome.storage.local.set({ driver: "dom" })`);
  await sleep(500);
  const tabId = await driveSuite(hub, "dom", WEB_PORT);
  await swEval(`chrome.storage.local.set({ driver: "auto" })`);

  // --- second Claude session relays through the hub
  const relay = await mcpClient();
  const rs = JSON.parse(textOf(await call(relay, "status")));
  const rtabs = JSON.parse(textOf(await call(relay, "tabs_list")));
  check("second MCP instance relays through hub", rs.extensionConnected && rtabs.some((t) => t.tabId === tabId));
  await relay.close();

  // --- hammering Reconnect must end connected, with the popup state agreeing
  await swEval("for (let i = 0; i < 8; i++) gxReconnect(); true");
  await sleep(3000);
  const afterSpam = JSON.parse(textOf(await call(hub, "status")));
  const popupState = await swEval("gxState().status");
  const stillWorks = JSON.parse(textOf(await call(hub, "tabs_list"))).some((t) => t.tabId === tabId);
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

  // --- Disconnect stays off until Connect
  const connectedAt = JSON.parse(textOf(await call(hub, "status"))).extension.connectedAt;
  await swEval("chrome.storage.local.set({ enabled: false })");
  await sleep(1500);
  const offNow = JSON.parse(textOf(await call(hub, "status")));
  await sleep(8000); // longer than several retry/alarm cycles
  const offLater = JSON.parse(textOf(await call(hub, "status")));
  const offState = await swEval("gxState().status");
  check("Disconnect drops the connection and it stays off", !offNow.extensionConnected && !offLater.extensionConnected && offState === "off", `popup=${offState}`);

  await swEval("chrome.storage.local.set({ enabled: true })");
  let reconn;
  for (let i = 0; i < 20; i++) { reconn = JSON.parse(textOf(await call(hub, "status"))); if (reconn.extensionConnected) break; await sleep(250); }
  check("Connect re-establishes it", reconn.extensionConnected && (await swEval("gxState().status")) === "connected");

  // --- Claude sessions coming and going don't drop Opera's connection (daemon holds it)
  const before = JSON.parse(textOf(await call(hub, "status"))).extension.connectedAt;
  await hub.close();
  await sleep(2000);
  hub = await mcpClient();
  const after = JSON.parse(textOf(await call(hub, "status")));
  check("connection survives MCP session restart", after.extensionConnected && after.extension.connectedAt === before && before !== connectedAt);

  await call(hub, "tabs_close", { tabId });
  await hub.close();
} catch (e) {
  results.failures++;
  console.log("FAIL  exception:", e.message);
} finally {
  web.close();
  daemon?.kill();
  // Kill every Opera process using the temp profile (Opera spawns a process tree).
  try {
    execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`, { stdio: "ignore" });
  } catch {}
  await sleep(1000);
  fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  console.log(results.failures ? `\n${results.failures} failure(s)` : "\nALL PASSED");
  process.exit(results.failures ? 1 : 0);
}
