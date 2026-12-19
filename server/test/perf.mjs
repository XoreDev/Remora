#!/usr/bin/env node
// Page-side performance of Remora's own code, measured (not estimated) in WebKit with the extension's real
// page functions, the way the WebKit harness runs them. Evidence label: WebKit page harness. The extension
// runtime, the debugger path and the bridge aren't in these numbers.
//   $env:PLAYWRIGHT_CORE = "<playwright-core folder>"; node test/perf.mjs [samples]
// Reports p50/p95 latency with the sample count, serialized bytes, elements scanned and retained bytes for:
//   1. a long page (read_page, find, and pageState's internal "state" snapshot with maxChars 1e7)
//   2. a page that changes its DOM every frame (settle + state snapshot, as after every action)
//   3. a large response with no Content-Length while recording with bodies (diagnostics.js)
//   4. idle work: what Remora leaves running in a page it isn't using
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, cleanupKeys } from "./shared.mjs";
import { snapshotPage, settle } from "../../extension/page.js";
import { describeChanges } from "../../extension/report.js";

const PW = process.env.PLAYWRIGHT_CORE;
if (!PW || !fs.existsSync(path.join(PW, "index.mjs"))) { console.error("Set PLAYWRIGHT_CORE to the playwright-core folder"); process.exit(2); }
const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);
const N = Number(process.argv[2]) || 20;
const PORT = 17391;
const RECORDER = fs.readFileSync(path.join(ROOT, "extension", "diagnostics.js"), "utf8");

const LONG = `<!doctype html><title>Long</title><main>${Array.from({ length: 5000 }, (_, i) =>
  `<div class="row"><a href="/item/${i}">Item ${i}</a> <button>Like ${i}</button><p>Paragraph ${i} with some ordinary text to read.</p></div>`).join("")}</main>`;
const CHURN = `<!doctype html><title>Churn</title><button id="b">Go</button><ul id="l"></ul><script>
const l = document.getElementById('l'); let n = 0;
(function tick() { l.innerHTML = Array.from({ length: 200 }, (_, i) => '<li><a href="#' + i + '">row ' + i + ' ' + (n++) + '</a></li>').join(''); requestAnimationFrame(tick); })();
</script>`;
const server = http.createServer((req, res) => {
  if (req.url === "/api/big") {
    res.writeHead(200, { "content-type": "text/plain" });
    const chunk = "x".repeat(100_000);
    for (let i = 0; i < 30; i++) res.write(chunk);
    return res.end();
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/long" ? LONG : req.url === "/churn" ? CHURN : "<!doctype html><title>Idle</title><p>idle</p>");
}).listen(PORT, "127.0.0.1");

const exec = (page, fn, ...args) => page.evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const ms = (x) => `${x.toFixed(1)} ms`;
const kB = (b) => `${(b / 1024).toFixed(1)} kB`;
async function measure(fn) {
  const t = [];
  let last;
  for (let i = 0; i < N; i++) { const t0 = performance.now(); last = await fn(); t.push(performance.now() - t0); }
  return { p50: pct(t, 50), p95: pct(t, 95), last };
}
const rows = [];
const row = (what, m, bytes, extra = "") => rows.push([what, `${ms(m.p50)} / ${ms(m.p95)}`, bytes, extra]);

const browser = await webkit.launch();
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();

  // 1. Long page
  await page.goto(`http://127.0.0.1:${PORT}/long`);
  const scanned = await page.evaluate(() => ({
    interactive: document.querySelectorAll("a[href],button").length,
    all: document.querySelectorAll("a[href],button,h1,h2,h3,h4,h5,h6,p,li,td,th,label,img[alt],figcaption,blockquote,pre").length,
  }));
  let m = await measure(() => exec(page, snapshotPage, { mode: "text" }));
  row("long page: read_page (viewport)", m, kB(m.last.length), `${scanned.interactive} interactive elements scanned`);
  m = await measure(() => exec(page, snapshotPage, { mode: "text", scope: "page" }));
  row("long page: read_page scope page", m, kB(m.last.length), "capped at maxChars 12,000");
  m = await measure(() => exec(page, snapshotPage, { filter: "all", query: "Item 4321", scope: "page", maxChars: 4000 }));
  row("long page: find", m, kB(m.last.length), `${scanned.all} elements scanned`);
  m = await measure(() => exec(page, snapshotPage, { mode: "state", scope: "viewport", margin: 300, maxChars: 1e5 }));
  const stateBytes = JSON.stringify(m.last).length;
  row("long page: pageState (viewport+margin, per action x2)", m, kB(stateBytes), `${m.last.lines.length} lines, ${m.last.texts.length} texts; never sent as is`);
  const before = m.last;
  const after = await exec(page, snapshotPage, { mode: "state", scope: "viewport", margin: 300, maxChars: 1e5 });
  const rep = describeChanges(before, after, []);
  rows.push(["long page: change report sent to the agent", "-", `${rep.length} B`, "what actually leaves the extension"]);

  // 2. DOM changing every frame
  await page.goto(`http://127.0.0.1:${PORT}/churn`);
  m = await measure(() => exec(page, settle, 120, 700));
  row("churning page: settle (quiet 120 ms, max 700 ms)", m, "-", "ignores rAF-churning nodes after 3 hits");
  m = await measure(() => exec(page, snapshotPage, { mode: "state", scope: "viewport", margin: 300, maxChars: 1e5 }));
  row("churning page: pageState", m, kB(JSON.stringify(m.last).length), `${m.last.lines.length} lines`);

  // 3. Large response, no Content-Length, recording with bodies
  await page.goto(`http://127.0.0.1:${PORT}/idle`);
  const plain = await measure(() => page.evaluate(() => fetch("/api/big").then((r) => r.text()).then((t) => t.length)));
  row("3 MB response, not recording", plain, "-", `page got ${plain.last} chars`);
  await page.evaluate(RECORDER);
  await page.evaluate((until) => window[Symbol.for("remora.diag")].start({ until, bodies: true }), Date.now() + 600_000);
  const rec = await measure(() => page.evaluate(() => fetch("/api/big").then((r) => r.text()).then((t) => t.length)));
  await page.waitForTimeout(300);
  const st = await page.evaluate(() => window[Symbol.for("remora.diag")].status());
  row("3 MB response, recording with bodies", rec, kB(st.bodyBytes) + " kept", `${st.requests} requests kept (cap 300; bodies 20 kB each, 1 MB total)`);
  const list = await measure(() => page.evaluate(() => JSON.stringify(window[Symbol.for("remora.diag")].requests({ limit: 40 })).length));
  row("network list read (metadata only)", list, `${list.last} B`, "bodies never included in a list");

  // 4. Idle work
  await page.evaluate(() => window[Symbol.for("remora.diag")].stop());
  const stopped = await measure(() => page.evaluate(() => fetch("/api/big").then((r) => r.text()).then((t) => t.length)));
  const left = await page.evaluate(() => ({ fetchNative: /native code/.test(String(window.fetch)), consoleNative: /native code/.test(String(console.log)), status: window[Symbol.for("remora.diag")].status() }));
  row("3 MB response after Stop", stopped, "-", `fetch native again: ${left.fetchNative}, console native: ${left.consoleNative}, kept ${left.status.requests} requests`);
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto(`http://127.0.0.1:${PORT}/idle`);
  const idle = await fresh.evaluate(() => ({
    symbols: Object.getOwnPropertySymbols(window).map(String).filter((s) => /remora/.test(s)),
    fetchNative: /native code/.test(String(window.fetch)), confirmNative: /native code/.test(String(window.confirm)),
  }));
  rows.push(["idle page Remora never touched", "-", "-", `Remora objects: ${idle.symbols.length}, fetch native: ${idle.fetchNative}, confirm native: ${idle.confirmNative}`]);
} finally {
  await browser.close();
  server.close();
  cleanupKeys();
}
console.log(`WebKit page harness, ${N} samples each (p50 / p95). Measured, not estimated.\n`);
console.log(`${"what".padEnd(48)} ${"p50 / p95".padEnd(22)} ${"bytes".padEnd(14)} notes`);
for (const [a, b, c, d] of rows) console.log(`${a.padEnd(48)} ${String(b).padEnd(22)} ${String(c).padEnd(14)} ${d}`);
