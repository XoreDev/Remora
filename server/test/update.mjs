// Auto-update & version-sync checks (Node only, real hub + relay + fake extension).
// Verifies Chrome Web Store staged updates, extension-ahead-of-connector, connector-ahead-of-extension,
// relay propagation, zero noise when up to date, and setup/update.mjs CLI.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const UPDATE_CLI = path.join(ROOT, "setup", "update.mjs");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "remora-update-"));
const PORT = 17387;

let failures = 0;
function check(name, ok, info = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`);
  if (!ok) failures++;
}

const baseEnv = { ...process.env, REMORA_DIR: DIR, REMORA_PORT: String(PORT), REMORA_NO_UPDATE_CHECK: "1" };

function connectMockExt({ version, pendingUpdate = null, storeInstall = true, onMethod = () => "ok" }) {
  const token = fs.readFileSync(path.join(DIR, "token"), "utf8").trim();
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
    let welcome = null;
    const t = setTimeout(() => reject(new Error("mock extension welcome timeout")), 5000);
    sock.on("open", () => {
      sock.send(JSON.stringify({
        type: "hello", role: "extension", token, version, storeInstall, browser: "chromium", drivers: ["cdp", "dom"],
        ...(pendingUpdate ? { pendingUpdate } : {}),
      }));
    });
    sock.on("message", (raw) => {
      const m = JSON.parse(raw);
      if (m.type === "welcome") { clearTimeout(t); welcome = m; resolve({ sock, welcome }); return; }
      if (m.id != null && m.method) {
        try {
          const result = onMethod(m.method, m.params || {});
          sock.send(JSON.stringify({ id: m.id, result }));
        } catch (e) {
          sock.send(JSON.stringify({ id: m.id, error: e.message }));
        }
      }
    });
    sock.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}

const textOf = (res) => (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

let hubClient, relayClient, extSock;
try {
  // Start hub (0.5.0) + relay client
  hubClient = new Client({ name: "update-hub-test", version: "0" });
  await hubClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...baseEnv, REMORA_VERSION: "0.5.0" }, stderr: "pipe" }));
  relayClient = new Client({ name: "update-relay-test", version: "0" });
  await relayClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...baseEnv, REMORA_VERSION: "0.5.0" }, stderr: "pipe" }));

  // 1. Same version (0.5.0 === 0.5.0): zero update noise
  let appliedCalls = 0;
  let ext = await connectMockExt({
    version: "0.5.0",
    onMethod(method) {
      if (method === "tabs") return "1 tab\n*1 Example | https://example.com";
      if (method === "__check_update") return { status: "update_available", version: "0.5.1", currentVersion: "0.5.0", pendingUpdate: "0.5.1" };
      if (method === "__apply_update") { appliedCalls++; return { reloading: true, currentVersion: "0.5.0", pendingUpdate: "0.5.1" }; }
      return "ok";
    },
  });
  extSock = ext.sock;
  check("welcome reports bridgeVersion to extension", ext.welcome.bridgeVersion === "0.5.0", JSON.stringify(ext.welcome));

  const stSame = JSON.parse(textOf(await hubClient.callTool({ name: "status", arguments: {} })));
  check("up-to-date status omits update field", stSame.bridgeVersion === "0.5.0" && !stSame.update);
  const tabsSame = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("up-to-date tool call has zero [Remora Update] noise", !tabsSame.includes("[Remora Update]"), tabsSame);

  // 2. Chrome Web Store stages v0.5.1 via state push (onUpdateAvailable)
  extSock.send(JSON.stringify({ type: "state", paused: false, share: null, pendingUpdate: "0.5.1" }));
  await new Promise((r) => setTimeout(r, 80));

  const stPending = await hubClient.callTool({ name: "status", arguments: {} });
  const stPendingObj = JSON.parse(stPending.content[0].text);
  check("staged CWS update reported in status", stPendingObj.update?.kind === "extension_update_ready" && stPendingObj.update?.availableVersion === "0.5.1", JSON.stringify(stPendingObj.update));
  const hubTabsPending = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("hub tool call appends [Remora Update] for staged CWS update", hubTabsPending.includes("[Remora Update]") && hubTabsPending.includes("v0.5.1"), hubTabsPending);
  const relayTabsPending = textOf(await relayClient.callTool({ name: "tabs", arguments: {} }));
  check("relay tool call also appends [Remora Update]", relayTabsPending.includes("[Remora Update]") && relayTabsPending.includes("v0.5.1"), relayTabsPending);

  // 3. setup/update.mjs --check and --apply-extension (async so the in-process mock extension can answer)
  const cliCheck = JSON.parse((await execFileAsync(process.execPath, [UPDATE_CLI, "--check"], { env: baseEnv, encoding: "utf8" })).stdout);
  check("setup/update.mjs --check reports staged update",
    cliCheck.ok === true && cliCheck.pendingUpdate === "0.5.1" && cliCheck.extensionCheck?.status === "update_available" && cliCheck.update?.kind === "extension_update_ready",
    JSON.stringify(cliCheck));
  const cliApply = JSON.parse((await execFileAsync(process.execPath, [UPDATE_CLI, "--apply-extension"], { env: baseEnv, encoding: "utf8" })).stdout);
  check("setup/update.mjs --apply-extension triggers __apply_update", cliApply.ok === true && appliedCalls === 1, JSON.stringify(cliApply));

  // 4. Chrome Web Store auto-updated extension to 0.6.0 ahead of 0.5.0 local connector
  extSock.close();
  await new Promise((r) => setTimeout(r, 80));
  ext = await connectMockExt({ version: "0.6.0", onMethod: () => "1 tab\n*1 Example | https://example.com" });
  extSock = ext.sock;
  const hubTabsOutdated = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("CWS auto-update ahead of local connector triggers loud connector_outdated prompt",
    hubTabsOutdated.includes("[Remora Update] ACTION REQUIRED") && hubTabsOutdated.includes("Yes/No") && hubTabsOutdated.includes("v0.6.0") && hubTabsOutdated.includes("v0.5.0") && hubTabsOutdated.includes("update.mjs"),
    hubTabsOutdated);
  const hubTabsOutdated2 = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("subsequent calls in same session keep repeating ACTION REQUIRED until updated",
    hubTabsOutdated2.includes("[Remora Update] ACTION REQUIRED") && hubTabsOutdated2.includes("repeat every turn until updated"),
    hubTabsOutdated2);
  const relayTabsOutdated = textOf(await relayClient.callTool({ name: "tabs", arguments: {} }));
  check("relay propagates connector_outdated notice", relayTabsOutdated.includes("[Remora Update]") && relayTabsOutdated.includes("v0.6.0"), relayTabsOutdated);

  // 5. Reconnect back at matching 0.5.0 -> notice disappears immediately
  extSock.close();
  await new Promise((r) => setTimeout(r, 80));
  ext = await connectMockExt({ version: "0.5.0", onMethod: () => "1 tab\n*1 Example | https://example.com" });
  extSock = ext.sock;
  const hubTabsClean = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  const relayTabsClean = textOf(await relayClient.callTool({ name: "tabs", arguments: {} }));
  check("notice clears immediately on both hub and relay once synced",
    !hubTabsClean.includes("[Remora Update]") && !relayTabsClean.includes("[Remora Update]"));

  // 6. Connector ahead of store extension (bridge 0.6.0 vs ext 0.5.0)
  extSock.close();
  await relayClient.close();
  await hubClient.close();
  relayClient = null;
  hubClient = new Client({ name: "update-hub-newer", version: "0" });
  await hubClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...baseEnv, REMORA_VERSION: "0.6.0" }, stderr: "pipe" }));
  ext = await connectMockExt({ version: "0.5.0", storeInstall: true, onMethod: () => "1 tab\n*1 Example | https://example.com" });
  extSock = ext.sock;
  const hubTabsExtOld = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("connector ahead of store extension triggers --apply-extension notice",
    hubTabsExtOld.includes("[Remora Update]") && hubTabsExtOld.includes("--apply-extension") && hubTabsExtOld.includes("v0.6.0") && hubTabsExtOld.includes("v0.5.0"),
    hubTabsExtOld);

  // 7. Connector ahead of manual/unpacked extension (storeInstall: false) -> --reload-extension instead of --apply-extension
  extSock.close();
  await new Promise((r) => setTimeout(r, 80));
  ext = await connectMockExt({ version: "0.5.0", storeInstall: false, onMethod: () => "1 tab\n*1 Example | https://example.com" });
  extSock = ext.sock;
  const hubTabsManualOld = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("connector ahead of manual/unpacked extension suggests --reload-extension",
    hubTabsManualOld.includes("[Remora Update]") && hubTabsManualOld.includes("--reload-extension") && !hubTabsManualOld.includes("--apply-extension"),
    hubTabsManualOld);

  // 8. npx install behind extension -> suggests npx -y remora-mcp@latest instead of setup/update.mjs
  extSock.close();
  await hubClient.close();
  hubClient = new Client({ name: "update-hub-npx", version: "0" });
  await hubClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...baseEnv, REMORA_VERSION: "0.5.0", REMORA_INSTALL_KIND: "npx" }, stderr: "pipe" }));
  ext = await connectMockExt({ version: "0.6.0", storeInstall: true, onMethod: () => "1 tab\n*1 Example | https://example.com" });
  extSock = ext.sock;
  const hubTabsNpx = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("npx connector outdated suggests npx -y remora-mcp@latest",
    hubTabsNpx.includes("[Remora Update]") && hubTabsNpx.includes("npx -y remora-mcp@latest") && !hubTabsNpx.includes("update.mjs"),
    hubTabsNpx);

  // 9. Matching versions with newer GitHub release available -> release_available notice
  extSock.close();
  await hubClient.close();
  hubClient = new Client({ name: "update-hub-release", version: "0" });
  await hubClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...baseEnv, REMORA_VERSION: "0.5.0", REMORA_LATEST_VERSION: "1.1.0" }, stderr: "pipe" }));
  ext = await connectMockExt({ version: "0.5.0", storeInstall: false, onMethod: () => "1 tab\n*1 Example | https://example.com" });
  extSock = ext.sock;
  const hubTabsRel = textOf(await hubClient.callTool({ name: "tabs", arguments: {} }));
  check("matching local versions with newer release triggers release_available notice",
    hubTabsRel.includes("[Remora Update]") && hubTabsRel.includes("v1.1.0") && hubTabsRel.includes("v0.5.0"),
    hubTabsRel);

  // 10. setup/init.mjs --npx --dry-run writes remora-mcp@latest so future restarts auto-update
  const initOut = JSON.parse((await execFileAsync(process.execPath, [path.join(ROOT, "setup", "init.mjs"), "--npx", "--dry-run"], { env: baseEnv, encoding: "utf8" })).stdout);
  check("setup/init.mjs --npx configures remora-mcp@latest for automatic updates",
    initOut.ok === true && initOut.entry?.args?.includes("remora-mcp@latest") && initOut.claudeCodeCmd?.includes("remora-mcp@latest"),
    JSON.stringify(initOut.entry));
} catch (e) {
  failures++;
  console.log("FAIL  exception:", e.stack || e.message);
} finally {
  try { extSock?.close(); } catch {}
  try { await relayClient?.close(); } catch {}
  try { await hubClient?.close(); } catch {}
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(failures ? `\n${failures} failure(s)` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}
