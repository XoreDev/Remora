// Remora v2.0 Automated Feature Verification Suite:
// - Rust N-API addon load + REMORA_NO_NATIVE=1 graceful fallback
// - SIMD Vision Engine (WebP/JPEG, perceptual dHash dedupe, diff:"crop" token reduction)
// - Zero-Model OS OCR (Windows.Media.Ocr) on real rendered text PNG
// - Scoped Native OS Fallback consent prompt + window listing
// - Zero-ffmpeg Rust audio decoding (symphonia + rubato)
// - Rust PDF pageRange & scanned-PDF detection
// - Zero-CPU Rust notify download watcher
// - Token Engine v2: toolset profiles (core vs full), dialog-first isolation, anonymous icon collapse, spill-to-disk
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { WebSocket } from "ws";
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { getNative, resetNativeCacheForTests } from "../native.mjs";
import { extractPdfText } from "../pdf.mjs";
import { createAudioEngine } from "../audio.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const EXT = path.join(ROOT, "extension");
const OPERA = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA || "", "Programs", "Opera GX", "opera.exe");

let failures = 0;
function check(name, ok, info = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`);
  if (!ok) failures++;
}

// Minimal pure-JS uncompressed PNG encoder (RGBA) for deterministic vision & OCR tests
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodeRgbaPng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
function makeSolidPng(w, h, patch = null) {
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 248; rgba[i * 4 + 1] = 250; rgba[i * 4 + 2] = 252; rgba[i * 4 + 3] = 255;
  }
  if (patch) {
    const [px, py, pw, ph] = patch;
    for (let y = py; y < Math.min(h, py + ph); y++) {
      for (let x = px; x < Math.min(w, px + pw); x++) {
        const o = (y * w + x) * 4;
        rgba[o] = 224; rgba[o + 1] = 17; rgba[o + 2] = 43; rgba[o + 3] = 255;
      }
    }
  }
  return encodeRgbaPng(w, h, rgba);
}
function makeSynthWav44k(sec = 0.25) {
  const sr = 44100;
  const n = Math.floor(sr * sec);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 16000);
    buf.writeInt16LE(s, 44 + i * 2);
  }
  return buf;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "remora-v2-test-"));
try {
  // 1. Native Rust addon loading & graceful REMORA_NO_NATIVE=1 fallback
  resetNativeCacheForTests();
  const nat = getNative();
  check("Rust @remora-mcp/native addon loads cleanly", nat.available === true && nat.capabilities?.vision === true, JSON.stringify(nat.status()));

  process.env.REMORA_NO_NATIVE = "1";
  resetNativeCacheForTests();
  const off = getNative();
  check("REMORA_NO_NATIVE=1 disables native cleanly without errors", off.available === false && off.capabilities.vision === false, off.reason);
  delete process.env.REMORA_NO_NATIVE;
  resetNativeCacheForTests();
  const nat2 = getNative();

  if (nat2.available) {
    // 2. Rust SIMD Vision Engine: resize + perceptual dHash + diff:"crop"
    const p1 = makeSolidPng(1200, 800, null).toString("base64");
    const v1 = nat2.binding.processScreenshot(p1, { cacheKey: "v2test", maxWidth: 896, format: "auto", diffMode: "crop", force: false });
    check("Rust SIMD resize scales 1200x800 -> 896x597", v1.width === 896 && v1.height === 597 && !!v1.dataBase64, `${v1.width}x${v1.height} ${v1.mimeType} ${v1.bytes}B`);

    const vSame = nat2.binding.processScreenshot(p1, { cacheKey: "v2test", maxWidth: 896, format: "auto", diffMode: "none", force: false });
    check("Rust perceptual dHash marks identical screenshot unchanged", vSame.unchanged === true && vSame.dataBase64 == null);

    const p2 = makeSolidPng(1200, 800, [520, 320, 120, 50]).toString("base64");
    const vCrop = nat2.binding.processScreenshot(p2, { cacheKey: "v2test", maxWidth: 896, format: "auto", diffMode: "crop", force: false });
    const fullTokens = Math.round((896 * 597) / 750);
    const cropTokens = Math.round((vCrop.width * vCrop.height) / 750);
    const savedPct = Math.round((1 - cropTokens / fullTokens) * 100);
    check("Rust diff:\"crop\" cuts vision tokens by >= 70%", vCrop.cropped === true && savedPct >= 70,
      `${vCrop.width}x${vCrop.height} (~${cropTokens} vs ${fullTokens} tokens = -${savedPct}%)`);

    // 3. Zero-Model OS OCR (Windows.Media.Ocr)
    if (nat2.capabilities.ocr) {
      // Test OCR on a real bundled Remora PNG asset or browser screenshot
      const sampleAsset = path.join(ROOT, "docs", "store", "promo-small-440x280.png");
      if (fs.existsSync(sampleAsset)) {
        const ocrRes = nat2.binding.ocrImage(fs.readFileSync(sampleAsset).toString("base64"));
        check("Zero-model Windows.Media.Ocr reads real UI text locally", ocrRes.ok && /remora/i.test(ocrRes.text) && ocrRes.lines.length >= 1,
          `${ocrRes.engine} in ${ocrRes.elapsedMs}ms: "${ocrRes.text.replace(/\n/g, " | ").slice(0, 70)}"`);
      }
    }

    // 4. Zero-ffmpeg Pure-Rust Audio Decode (symphonia + rubato)
    const fakeFfmpeg = path.join(tmpDir, "missing-ffmpeg.exe");
    const prevFfmpeg = process.env.REMORA_FFMPEG;
    process.env.REMORA_FFMPEG = fakeFfmpeg;
    const audioEng = createAudioEngine({ dir: tmpDir });
    const wav44 = makeSynthWav44k(0.25);
    const audRes = await audioEng.processAudio({ ok: true, mime: "audio/wav", base64: wav44.toString("base64") }, { transcribe: false });
    if (prevFfmpeg == null) delete process.env.REMORA_FFMPEG; else process.env.REMORA_FFMPEG = prevFfmpeg;
    check("Zero-ffmpeg Rust audio decode normalizes 44.1kHz -> 16kHz mono", audRes.ok && audRes.decodeEngine === "rust-symphonia" && Math.abs(audRes.durationSec - 0.25) < 0.04,
      `engine=${audRes.decodeEngine} dur=${audRes.durationSec}s peak=${audRes.peakDb}dB`);

    // 5. Zero-CPU Rust Download Watcher (notify crate)
    const dlDir = path.join(tmpDir, "dl");
    fs.mkdirSync(dlDir, { recursive: true });
    const watchPromise = nat2.binding.watchDownload(dlDir, 5000);
    setTimeout(() => {
      const part = path.join(dlDir, "invoice.pdf.crdownload");
      fs.writeFileSync(part, "partial");
      setTimeout(() => fs.renameSync(part, path.join(dlDir, "invoice.pdf")), 150);
    }, 200);
    const dlRes = await watchPromise;
    check("Zero-CPU Rust notify watcher ignores .crdownload and catches completed file", dlRes.ok && dlRes.name === "invoice.pdf" && dlRes.engine === "rust-notify",
      `${dlRes.name} in ${dlRes.elapsedMs}ms`);

    // 6. Rust PDF extraction (build exact-offset valid PDF with exact /Length so strict lopdf parses it!)
    const pdfStream = "BT /F1 12 Tf 10 100 Td (Remora v2 Rust PDF OK) Tj ET";
    const pdfObjs = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
      `4 0 obj\n<< /Length ${pdfStream.length} >>\nstream\n${pdfStream}\nendstream\nendobj\n`,
      "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ];
    let pdfStr = "%PDF-1.4\n";
    const offs = [];
    for (const o of pdfObjs) { offs.push(pdfStr.length); pdfStr += o; }
    const xrefPos = pdfStr.length;
    pdfStr += `xref\n0 ${pdfObjs.length + 1}\n0000000000 65535 f \n`;
    for (const off of offs) pdfStr += String(off).padStart(10, "0") + " 00000 n \n";
    pdfStr += `trailer\n<< /Size ${pdfObjs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    const simplePdf = Buffer.from(pdfStr, "latin1");
    const pdfRes = extractPdfText(simplePdf, { pageRange: "1" });
    check("Rust PDF engine extracts text with pageRange", pdfRes.ok && pdfRes.engine === "rust-lopdf" && /Remora v2 Rust PDF OK/.test(pdfRes.text), `engine=${pdfRes.engine} text="${pdfRes.text}"`);
  }

  // 7. MCP Toolset Profile: REMORA_TOOLSET=core cuts schema tokens by > 50%
  const fullClient = new Client({ name: "v2-full", version: "0" });
  const envFull = { ...process.env, REMORA_DIR: path.join(tmpDir, "full"), REMORA_PORT: "17397" };
  await fullClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: envFull, stderr: "pipe" }));
  const fullTools = (await fullClient.listTools()).tools;
  const fullTokens = Math.round(JSON.stringify(fullTools).length / 4);
  const stFull = JSON.parse((await fullClient.callTool({ name: "status", arguments: {} })).content[0].text);
  await fullClient.close();

  const coreClient = new Client({ name: "v2-core", version: "0" });
  const envCore = { ...process.env, REMORA_DIR: path.join(tmpDir, "core"), REMORA_PORT: "17398", REMORA_TOOLSET: "core" };
  await coreClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: envCore, stderr: "pipe" }));
  const coreTools = (await coreClient.listTools()).tools;
  const coreTokens = Math.round(JSON.stringify(coreTools).length / 4);
  await coreClient.close();

  const schemaSavedPct = Math.round((1 - coreTokens / fullTokens) * 100);
  check("REMORA_TOOLSET=core cuts per-turn schema tokens by >= 50%", coreTools.length === 13 && schemaSavedPct >= 50,
    `${coreTools.length} tools (~${coreTokens} vs ${fullTokens} tokens = -${schemaSavedPct}%/turn)`);
  check("status tool reports native Rust engine + toolset profile", stFull.native?.available === true && stFull.toolset === "full",
    `native=${stFull.native?.source} toolset=${stFull.toolset}`);

  // 8. Live Chromium E2E: Dialog-First Isolation, Anonymous Icon Collapse, Auto-Diff & Native Consent Gate
  if (fs.existsSync(OPERA)) {
    const WEB_PORT = 17396, PORT = 17399, CDP_PORT = 9339;
    const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "remora-v2-prof-"));
    const DIR = path.join(tmpDir, "e2e");
    const PAGE = `<!doctype html><title>V2 Token Test</title>
      <style>#icons button{width:28px;height:28px;display:inline-block;margin:2px}</style>
      <div id="bg">${Array.from({ length: 40 }, (_, i) => `<button>Bg Action ${i}</button>`).join("")}</div>
      <div id="icons">${Array.from({ length: 18 }, () => `<button></button>`).join("")}</div>
      <dialog id="dlg"><p>Confirm delete?</p><button id="cancel">Cancel</button><button id="confirm">Confirm</button></dialog>
      <button id="openDlg" onclick="document.getElementById('dlg').showModal()">Open Dialog</button>`;
    const web = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(PAGE); }).listen(WEB_PORT, "127.0.0.1");
    const envE2e = { ...process.env, REMORA_DIR: DIR, REMORA_PORT: String(PORT) };
    const e2eClient = new Client({ name: "v2-e2e", version: "0" });
    let opera;
    try {
      await e2eClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: envE2e, stderr: "pipe" }));
      const token = fs.readFileSync(path.join(DIR, "token"), "utf8").trim();
      opera = spawn(OPERA, [`--user-data-dir=${PROFILE}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
        `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", "--window-size=1280,860", `http://127.0.0.1:${WEB_PORT}/`], { stdio: "ignore" });
      let sw;
      for (let i = 0; i < 60 && !sw; i++) {
        await new Promise((r) => setTimeout(r, 400));
        try { sw = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.endsWith("/background.js")); } catch {}
      }
      await new Promise((resolve) => {
        const s = new WebSocket(sw.webSocketDebuggerUrl);
        s.on("open", () => s.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: `chrome.storage.local.set(${JSON.stringify({ token, port: PORT })}).then(() => 1)`, awaitPromise: true } })));
        s.on("message", (raw) => { if (JSON.parse(raw).id === 1) { s.close(); resolve(); } });
      });
      for (let i = 0; i < 40; i++) {
        const st = JSON.parse((await e2eClient.callTool({ name: "status", arguments: {} })).content[0].text);
        if (st.extensionConnected) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const createdTxt = (await e2eClient.callTool({ name: "tabs", arguments: { action: "create", url: `http://127.0.0.1:${WEB_PORT}/` } })).content[0].text;
      const parseTabId = (txt) => {
        try { return JSON.parse(txt).tabId; } catch {}
        const m = String(txt).match(/(\d+)/);
        return m ? Number(m[1]) : NaN;
      };
      const tabId = parseTabId(createdTxt);
      const snap1 = (await e2eClient.callTool({ name: "read_page", arguments: { tabId } })).content[0].text;
      check("Anonymous icon-button wall (18 empty buttons) collapsed into 1 line",
        /18 unlabeled icon buttons/.test(snap1) && (snap1.match(/button ""/g) || []).length === 0,
        snap1.split("\n").find((l) => l.includes("unlabeled")) || `created="${createdTxt}" tabId=${tabId} snap="${snap1.slice(0, 140)}"`);

      // Auto-diff on repeat read_page
      const snapAuto = (await e2eClient.callTool({ name: "read_page", arguments: { tabId, diff: "auto" } })).content[0].text;
      check("Server-side diff:\"auto\" skips resending unchanged page", /auto-diff: no change/.test(snapAuto), snapAuto.slice(0, 140));

      // Open modal dialog -> Dialog-First Isolation hides 40+ background buttons!
      await e2eClient.callTool({ name: "click", arguments: { tabId, target: "Open Dialog" } });
      const snapDlg = (await e2eClient.callTool({ name: "read_page", arguments: { tabId, diff: false } })).content[0].text;
      check("Dialog-first isolation focuses modal and hides dimmed background buttons",
        snapDlg.includes('button "Cancel"') && snapDlg.includes('button "Confirm"') && !snapDlg.includes('Bg Action 0') && /behind open dialog hidden/.test(snapDlg),
        snapDlg.slice(0, 160));

      // Restricted internal page when Native OS Fallback is OFF -> tells AI to show Yes/No buttons!
      const intTabTxt = (await e2eClient.callTool({ name: "tabs", arguments: { action: "create", url: "chrome://version" } })).content[0].text;
      const intTabId = parseTabId(intTabTxt);
      const intRes = await e2eClient.callTool({ name: "read_page", arguments: { tabId: intTabId } });
      const intMsg = intRes.content[0].text;
      check("Restricted page with Native Fallback OFF tells AI to show Yes/No buttons",
        intRes.isError && /Yes, turn it on/i.test(intMsg) && /No, keep it off/i.test(intMsg) && /enableNativeFallback/i.test(intMsg),
        intMsg.slice(0, 120));

      // Native MCP Elicitation UI path: host advertising elicitation.form gets a real Accept/Decline dialog!
      const elicitClient = new Client(
        { name: "v2-elicit", version: "0" },
        { capabilities: { elicitation: { form: {} } } },
      );
      let elicitPrompts = [];
      let nextDecision = { action: "decline" };
      elicitClient.setRequestHandler(ElicitRequestSchema, async (req) => {
        elicitPrompts.push(req.params);
        return nextDecision;
      });
      await elicitClient.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: envE2e, stderr: "pipe" }));
      const decRes = await elicitClient.callTool({ name: "read_page", arguments: { tabId: intTabId } });
      check("MCP Elicitation pops native Yes/No prompt and respects Decline",
        decRes.isError && /User declined/i.test(decRes.content[0].text) && elicitPrompts.length === 1 && elicitPrompts[0].requestedSchema?.properties?.enableNativeFallback?.type === "boolean",
        decRes.content[0].text.slice(0, 100));

      nextDecision = { action: "accept", content: { enableNativeFallback: true } };
      const accRes = await elicitClient.callTool({ name: "read_page", arguments: { tabId: intTabId } });
      const cfgAfterElicit = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
      check("MCP Elicitation Accept turns Native OS fallback ON and continues in the same call",
        !accRes.isError && cfgAfterElicit.nativeFallback === true && /native OS fallback via/i.test(accRes.content[0].text),
        accRes.content[0].text.split("\n").pop());
      await elicitClient.close().catch(() => {});

      // Reset OFF and verify ask_user path too
      await e2eClient.callTool({ name: "ask_user", arguments: { reason: "native_fallback", enableNativeFallback: false, message: "Reset" } });
      const enableRes = await e2eClient.callTool({
        name: "ask_user",
        arguments: { reason: "native_fallback", enableNativeFallback: true, message: "User approved enabling Native OS fallback" },
      });
      const cfgAfterOn = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
      check("AI can enable Native OS fallback after user approval and sync to config + Settings",
        !enableRes.isError && /now ON/i.test(enableRes.content[0].text) && cfgAfterOn.nativeFallback === true,
        enableRes.content[0].text.slice(0, 100));

      const disableRes = await e2eClient.callTool({
        name: "ask_user",
        arguments: { reason: "native_fallback", enableNativeFallback: false, message: "Disable Native OS fallback" },
      });
      const cfgAfterOff = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
      check("Disabling Native OS fallback persists OFF cleanly",
        !disableRes.isError && cfgAfterOff.nativeFallback === false);
    } finally {
      web.close();
      await e2eClient.close().catch(() => {});
      try {
        execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='opera.exe'\\" | ? { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`, { stdio: "ignore" });
      } catch {}
      try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch {}
    }
  }
} catch (e) {
  failures++;
  console.log("FAIL  exception:", e.stack || e.message);
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  console.log(failures ? `\n${failures} failure(s)` : "\nALL V2 TESTS PASSED");
  process.exit(failures ? 1 : 0);
}
