// Remora Phase 5: Lightweight local PDF text extractor (zero npm dependencies).
// Tries native pdftotext if installed, then falls back to a pure-Node PDF stream parser
// supporting both uncompressed and FlateDecode (zlib) text streams.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { getNative } from "./native.mjs";

function tryPdftotext(buf) {
  const tmp = path.join(os.tmpdir(), `remora-pdf-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.pdf`);
  try {
    fs.writeFileSync(tmp, buf);
    const r = spawnSync("pdftotext", ["-layout", tmp, "-"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
    if (!r.error && r.status === 0 && r.stdout && r.stdout.trim()) {
      return { ok: true, engine: "pdftotext", text: r.stdout.trim() };
    }
  } catch {
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
  return null;
}

function unescapePdfStr(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const n = raw[++i];
      if (n === "n") out += "\n";
      else if (n === "r") out += "\r";
      else if (n === "t") out += "\t";
      else if (n === "b") out += "\b";
      else if (n === "f") out += "\f";
      else if (n === "(" || n === ")" || n === "\\") out += n;
      else if (/[0-7]/.test(n)) {
        let oct = n;
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += n;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseTextOperators(streamStr) {
  const parts = [];
  const btRe = /BT([\s\S]*?)ET/g;
  let bm;
  while ((bm = btRe.exec(streamStr))) {
    const block = bm[1];
    const lineChunks = [];
    // Extract literal strings (...) used with Tj, ', ", or inside [...] TJ arrays
    let i = 0;
    while (i < block.length) {
      if (block[i] === "(") {
        let depth = 1;
        let j = i + 1;
        let raw = "";
        while (j < block.length && depth > 0) {
          const c = block[j];
          if (c === "\\" && j + 1 < block.length) {
            raw += c + block[j + 1];
            j += 2;
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") { depth--; if (depth === 0) { j++; break; } }
          raw += c;
          j++;
        }
        const decoded = unescapePdfStr(raw);
        if (decoded) lineChunks.push(decoded);
        i = j;
      } else if (block[i] === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i + 1) {
          const hex = block.slice(i + 1, end).replace(/\s+/g, "");
          if (/^[0-9a-fA-F]+$/.test(hex) && hex.length >= 2) {
            let s = "";
            const step = hex.length % 4 === 0 && hex.startsWith("00") ? 4 : 2;
            for (let k = 0; k + step <= hex.length; k += step) {
              const code = parseInt(hex.slice(k, k + step), 16);
              if (code >= 32 && code < 0xfff0) s += String.fromCharCode(code);
            }
            if (s) lineChunks.push(s);
          }
          i = end + 1;
        } else {
          i++;
        }
      } else {
        i++;
      }
    }
    const joined = lineChunks.join("").replace(/[ \t]+/g, " ").trim();
    if (joined) parts.push(joined);
  }
  return parts.join("\n");
}

function parsePureNode(buf) {
  const latin = buf.toString("latin1");
  const pages = Math.max(1, (latin.match(/\/Type\s*\/Page\b(?!s)/g) || []).length);
  const chunks = [];
  const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let m;
  while ((m = streamRe.exec(latin))) {
    const dict = m[1];
    const start = m.index + m[0].length;
    const end = latin.indexOf("endstream", start);
    if (end === -1) break;
    const rawSlice = buf.subarray(start, end);
    let data = rawSlice;
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        data = zlib.inflateSync(rawSlice);
      } catch {
        try { data = zlib.inflateRawSync(rawSlice); } catch { continue; }
      }
    }
    const str = data.toString("latin1");
    if (str.includes("BT") && str.includes("ET")) {
      const txt = parseTextOperators(str);
      if (txt) chunks.push(txt);
    }
  }
  const text = chunks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  return { ok: true, pages, engine: "node-pdf", text };
}

export function extractPdfText(buf, optsOrMax = 12_000) {
  const opts = typeof optsOrMax === "object" && optsOrMax !== null
    ? optsOrMax
    : { maxChars: Number(optsOrMax) || 12_000 };
  const maxChars = Number(opts.maxChars) || 12_000;
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).toString("latin1").includes("%PDF")) {
    return { ok: false, error: "Not a valid PDF document." };
  }
  // 1. Try native Rust PDF extractor first (supports /ObjStm, ToUnicode, pageRange, scanned-PDF detection).
  const nat = getNative();
  if (nat.available && nat.capabilities?.pdf) {
    try {
      const nr = nat.binding.extractPdf(buf, { maxChars, ...(opts.pageRange ? { pageRange: String(opts.pageRange) } : {}) });
      if (nr?.ok && (nr.text?.trim() || !tryPdftotext(buf))) {
        return {
          ok: true,
          pages: nr.pages,
          extractedPages: nr.extractedPages,
          bytes: buf.length,
          engine: nr.engine,
          chars: nr.chars,
          truncated: nr.truncated,
          needsOcr: nr.needsOcr,
          text: nr.text || "(PDF contains no extractable text — likely scanned images; take a screenshot with ocr:true to read it locally)",
        };
      }
    } catch {}
  }
  const ext = tryPdftotext(buf);
  const res = ext || parsePureNode(buf);
  const pages = res.pages || Math.max(1, (buf.toString("latin1").match(/\/Type\s*\/Page\b(?!s)/g) || []).length);
  const full = res.text || "";
  const clipped = full.slice(0, maxChars);
  return {
    ok: true,
    pages,
    bytes: buf.length,
    engine: res.engine,
    chars: full.length,
    truncated: full.length > maxChars,
    needsOcr: full.trim().length < 20,
    text: clipped || "(PDF contains no extractable text — may be scanned images; pass ocr:true or take a screenshot to inspect)",
  };
}
