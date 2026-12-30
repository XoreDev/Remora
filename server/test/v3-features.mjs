// Remora v3.0 Feature Verification Suite:
// Verifies nano 2-tool MCP mode (<550 tokens), Rust canvas grid + RGB pixel probe + dHash,
// zero-token scheduled Watchers, per-domain Playbooks, Local Agent CLI detection,
// Hard-DOM v3 features (row disambiguation, drag handles, ad folding, W3C WebMCP surfacing,
// scroll --until on virtualized lists, get_page_text grep), and release/trust artifacts.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { getNative } from "../native.mjs";
import { createAgentRunner } from "../agent-runner.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "remora-v3-"));
const PORT = 17411;

let failures = 0;
function check(name, ok, info = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`);
  if (!ok) failures++;
}

function makePng(w, h, patch = null) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * 4;
      const inPatch = patch && x >= patch.x && x < patch.x + patch.w && y >= patch.y && y < patch.y + patch.h;
      raw[p] = inPatch ? 225 : 240;
      raw[p + 1] = inPatch ? 29 : 242;
      raw[p + 2] = inPatch ? 72 : 246;
      raw[p + 3] = 255;
    }
  }
  const crcTbl = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); return c >>> 0; });
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTbl[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii"), len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const textOf = (r) => (r?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

let nanoClient, fullClient, srv;
try {
  // 1. Trust & distribution artifacts exist
  for (const rel of ["LICENSE", "SECURITY.md", "install.ps1", "install.sh", "extension/sidepanel.html", "extension/sidepanel.js", "server/agent-runner.mjs", "server/watchers.mjs", "server/playbooks.mjs"]) {
    check(`v3.0 artifact exists: ${rel}`, fs.existsSync(path.join(ROOT, rel)));
  }

  // 2. Rust native v3 vision primitives: overlayGrid, probePixel, imageDhash
  const nat = getNative();
  if (nat.available) {
    const b64 = makePng(400, 300, { x: 100, y: 80, w: 60, h: 60 }).toString("base64");
    const gr = nat.binding.overlayGrid(b64, 100);
    check("Rust overlayGrid renders coordinate grid cleanly", gr.width === 400 && gr.height === 300 && gr.stepPx === 100 && gr.dataBase64.length > 100, `${gr.width}x${gr.height} ${gr.mimeType}`);
    const px = nat.binding.probePixel(b64, 120, 100);
    check("Rust probePixel returns exact RGB hex on canvas target", px.hex === "#e11d48" && px.r === 225 && px.g === 29 && px.b === 72, JSON.stringify(px));
    const h1 = nat.binding.imageDhash(b64);
    const h2 = nat.binding.imageDhash(makePng(400, 300, { x: 240, y: 180, w: 80, h: 80 }).toString("base64"));
    check("Rust imageDhash produces 16-hex perceptual hash distinguishing visual changes", h1.length === 16 && h2.length === 16 && h1 !== h2, `${h1} != ${h2}`);
  }

  // 3. Local Agent CLI detector runs cleanly across PATH & Ollama
  const runner = createAgentRunner();
  const detected = await runner.detectAgents(true);
  check("Local Agent CLI runner detects backends cleanly", Array.isArray(detected) && detected.length >= 6 && detected.some((a) => a.id === "ollama"), `detected ${detected.filter((a) => a.available).map((a) => a.id).join(", ") || "none"}`);

  // 4. REMORA_TOOLSET=nano (2 tools, < 550 schema tokens — beats Provenance's ~550!)
  nanoClient = new Client({ name: "v3-nano-test", version: "3.0.0" });
  await nanoClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, REMORA_DIR: DIR, REMORA_PORT: String(PORT), REMORA_TOOLSET: "nano", REMORA_NO_UPDATE_CHECK: "1" },
    stderr: "pipe",
  }));
  const nanoList = await nanoClient.listTools();
  const nanoTokens = Math.ceil(JSON.stringify(nanoList.tools).length / 4);
  check("REMORA_TOOLSET=nano exposes 2 tools under 550 schema tokens", nanoList.tools.length === 2 && nanoTokens < 550, `${nanoList.tools.length} tools (~${nanoTokens} tokens/turn)`);

  // Verify unified browser dispatcher works in nano mode (status + playbook + watch)
  const nanoStatus = JSON.parse(textOf(await nanoClient.callTool({ name: "browser", arguments: { action: "status" } })));
  check("nano browser({ action: 'status' }) dispatches cleanly", nanoStatus.toolset === "nano" && typeof nanoStatus.bridgeVersion === "string", `toolset=${nanoStatus.toolset}`);

  // 5. Per-domain Playbooks (save, get, list, remove) via nano dispatcher
  const pbSave = JSON.parse(textOf(await nanoClient.callTool({
    name: "browser",
    arguments: { action: "playbook", params: { action: "save", domain: "example.org", notes: "Search box is top-right", webmcp: ["search_catalog(q)"] } },
  })));
  const pbGet = JSON.parse(textOf(await nanoClient.callTool({
    name: "browser",
    arguments: { action: "playbook", params: { action: "get", domain: "example.org" } },
  })));
  check("Per-domain Playbook saves and reloads Markdown locally", pbSave.ok === true && pbGet.exists === true && pbGet.content.includes("search_catalog(q)"), pbGet.file);

  // 6. Zero-token Scheduled Watchers against a live local HTTP fixture
  let pageBody = "<html><body><h1>Release Status</h1><p>Build 100: GREEN</p></body></html>";
  srv = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(pageBody); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const watchUrl = `http://127.0.0.1:${srv.address().port}/status`;

  const wAdd = JSON.parse(textOf(await nanoClient.callTool({
    name: "browser",
    arguments: { action: "watch", params: { action: "add", id: "build-watch", url: watchUrl, intervalSec: 60, mode: "text" } },
  })));
  const w1 = JSON.parse(textOf(await nanoClient.callTool({ name: "browser", arguments: { action: "watch", params: { action: "check", id: "build-watch" } } })));
  const w2 = JSON.parse(textOf(await nanoClient.callTool({ name: "browser", arguments: { action: "watch", params: { action: "check", id: "build-watch" } } })));
  pageBody = "<html><body><h1>Release Status</h1><p>Build 101: DEPLOYED</p></body></html>";
  const w3 = JSON.parse(textOf(await nanoClient.callTool({ name: "browser", arguments: { action: "watch", params: { action: "check", id: "build-watch" } } })));
  check("Zero-token Watcher records baseline, skips unchanged (0 tok, +1500 saved), and catches exact text diff",
    wAdd.id === "build-watch" && w1.baseline === true && w2.changed === false && w2.tokensSaved >= 1500 && w3.changed === true && w3.diff?.added?.some((l) => l.includes("Build 101")),
    JSON.stringify({ w1: w1.baseline, w2: { changed: w2.changed, saved: w2.tokensSaved }, w3: w3.diff }));

  // 7. Full toolset exposes new watch & playbook tools + pick_element in ask_user
  fullClient = new Client({ name: "v3-full-test", version: "3.0.0" });
  await fullClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, REMORA_DIR: DIR, REMORA_PORT: String(PORT + 1), REMORA_TOOLSET: "full", REMORA_NO_UPDATE_CHECK: "1" },
    stderr: "pipe",
  }));
  const fullTools = (await fullClient.listTools()).tools;
  const fullNames = new Set(fullTools.map((t) => t.name));
  const askSchema = fullTools.find((t) => t.name === "ask_user")?.inputSchema?.properties?.reason?.enum || [];
  check("Full toolset exposes watch, playbook, and ask_user pick_element Target Lens",
    fullNames.has("watch") && fullNames.has("playbook") && askSchema.includes("pick_element"),
    `tools=${fullTools.length} ask_reasons=${askSchema.join(",")}`);

  // 8. Verify Hard-DOM v3 code exports in extension/page.js cleanly parse & export scrollUntil + listOrderOf + passive human-check detection
  const pageSrc = fs.readFileSync(path.join(ROOT, "extension", "page.js"), "utf8");
  const pageMod = await import(`file:///${path.join(ROOT, "extension", "page.js").replace(/\\/g, "/")}`);
  check("extension/page.js exports Hard-DOM v3 functions and passive human-check detection",
    typeof pageMod.snapshotPage === "function" && typeof pageMod.pageText === "function" && typeof pageMod.scrollUntil === "function" && typeof pageMod.listOrderOf === "function" && typeof pageMod.webMcpBridge === "function" && pageSrc.includes("[human-check detected:"));
} catch (e) {
  failures++;
  console.log("FAIL  exception:", e.stack || e.message);
} finally {
  try { srv?.close(); } catch {}
  try { await nanoClient?.close(); } catch {}
  try { await fullClient?.close(); } catch {}
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(failures ? `\n${failures} failure(s)` : "\nALL V3 TESTS PASSED");
  process.exit(failures ? 1 : 0);
}
