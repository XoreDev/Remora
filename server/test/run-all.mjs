#!/usr/bin/env node
// Every test, one after another, with what each result is evidence of. Each suite uses a throwaway
// browser profile, temporary keys (its own REMORA_DIR) and its own loopback ports, so nothing here touches
// a real install, signs anything or publishes anything.
//   cd server; pnpm test            (or: node test/run-all.mjs)
// Suites whose browser isn't available are skipped and listed as skipped, never as passed:
//   Chromium   OPERA_EXE (any Chromium browser; default: Opera GX in its usual place)
//   Firefox    FIREFOX_EXE (Playwright's build works; see README, Test)
//   WebKit     PLAYWRIGHT_CORE (a playwright-core folder with WebKit installed)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const chromium = process.env.OPERA_EXE || path.join(process.env.LOCALAPPDATA || "", "Programs", "Opera GX", "opera.exe");
const suites = [
  { file: "handover.mjs", evidence: "bridge hub handover (Node only)", ready: true },
  { file: "interrupted.mjs", evidence: "interrupted calls: fake extension and relay over the bridge's local socket (no browser)", ready: true },
  { file: "readiness.mjs", evidence: "setup check: each state faked in turn, demo round trip with a fake extension (no browser)", ready: true },
  { file: "pairing.mjs", evidence: "pairing: approval list on a fake file system, bridge over its local socket (no browser)", ready: true },
  { file: "wave1.mjs", evidence: "MCP tool annotations, daemon CLI lifecycle and log rotation (Node only)", ready: true },
  { file: "update.mjs", evidence: "auto-update detection, version-sync AI notices, relay propagation and update.mjs CLI (Node only)", ready: true },
  { file: "audio.mjs", evidence: "local audio pipeline (ffmpeg/WAV/STT) and Fast-Chat Autopilot loop (Node only)", ready: true },
  { file: "chat-speed.mjs", evidence: `hot-focus typing speed, Think-Time Masking pulse & Engine A voice-note grab (${path.basename(chromium)})`, ready: fs.existsSync(chromium), need: "OPERA_EXE" },
  { file: "v1-features.mjs", evidence: `v1.0 Phases 1-4: ask_user, Shield, SoM, extract, WebMCP, captions, workflow, CLI & store lint (${path.basename(chromium)})`, ready: fs.existsSync(chromium), need: "OPERA_EXE" },
  { file: "v1-1-features.mjs", evidence: `v1.1 Phases 1-6: injection guard, blocklist, parallel extract/batch, devtools perf/a11y/emulate, recorder, fullPage/diff, downloads & PDF`, ready: true },
  { file: "v2-features.mjs", evidence: `v2.0 JS+Rust hybrid: napi-rs Vision/OCR/Audio/PDF/Watcher, Token Engine v2, Dialog-first & Native Fallback consent (${path.basename(chromium)})`, ready: true },
  { file: "v3-features.mjs", evidence: "v3.0 Side Panel, Target Lens, nano 2-tool MCP, Rust Canvas Grid/RGB probe, 0-token Watchers, Playbooks & Hard-DOM v3", ready: true },
  { file: "e2e-webkit.mjs", evidence: "WebKit page harness: the extension's page code in WebKit, not the Safari extension runtime",
    ready: !!process.env.PLAYWRIGHT_CORE, need: "PLAYWRIGHT_CORE" },
  { file: "e2e.mjs", evidence: `Chromium extension integration (${path.basename(chromium)})`, ready: fs.existsSync(chromium), need: "OPERA_EXE" },
  { file: "e2e-firefox.mjs", evidence: "Playwright Firefox integration (temporary add-on)", ready: !!process.env.FIREFOX_EXE && fs.existsSync(process.env.FIREFOX_EXE), need: "FIREFOX_EXE" },
];
const rows = [];
for (const s of suites) {
  if (!s.ready) { rows.push([s.file, "skipped", `set ${s.need}`, s.evidence]); continue; }
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(here, s.file)], { cwd: path.join(here, ".."), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || "") + (r.stderr || "");
  const pass = (out.match(/^PASS /gm) || []).length, fail = (out.match(/^FAIL /gm) || []).length;
  if (r.status !== 0) process.stdout.write(out.split("\n").filter((l) => l.startsWith("FAIL")).join("\n") + "\n");
  rows.push([s.file, r.status === 0 ? "passed" : "FAILED", `${pass} passed, ${fail} failed, ${Math.round((Date.now() - t0) / 1000)} s`, s.evidence]);
}
console.log("\nsuite              result   checks                            evidence");
for (const [f, res, n, ev] of rows) console.log(`${f.padEnd(18)} ${res.padEnd(8)} ${n.padEnd(33)} ${ev}`);
console.log("\nNot covered by any suite: a real Safari extension (needs a Mac with Xcode).");
process.exit(rows.some((r) => r[1] === "FAILED") ? 1 : 0);
