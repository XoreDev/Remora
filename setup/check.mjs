#!/usr/bin/env node
// Is Remora ready? For SETUP.md step 9 and for troubleshooting. Each part is checked on its own, in order, and each
// one that fails says the one thing that fixes it:
//   bridge running -> paired -> extension connected -> not paused -> site access -> capabilities -> demo (click and read a page)
//   node setup/check.mjs            prints JSON; exit 0 only when everything needed works
//   node setup/check.mjs --no-demo  skips the demo, which opens a background tab on the bridge's own local page
//                                   (http://127.0.0.1:<port>/demo), presses its button, reads the result, closes it
// Reads the key from ~/.remora/token (REMORA_DIR overrides) and never prints it.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = process.env.REMORA_DIR || path.join(os.homedir(), ".remora");
const PORT = Number(process.env.REMORA_PORT || 17345);
const DEMO = !process.argv.includes("--no-demo");
const OWNER = "setup-check"; // the tab the demo opens is this check's, so it never closes anyone else's

const checks = [];
const add = (name, ok, detail, fix) => checks.push({ check: name, ok, ...(detail != null ? { detail } : {}), ...(ok ? {} : { fix }) });
// Prints everything checked so far, plus the parts that couldn't be checked because an earlier one failed.
function done(extra = {}) {
  const order = ["bridge", "paired", "connected", "notPaused", "siteAccess", "capabilities", ...(DEMO ? ["demo"] : [])];
  for (const name of order) if (!checks.some((c) => c.check === name)) checks.push({ check: name, ok: null, detail: "not checked: an earlier step failed" });
  const first = checks.find((c) => c.ok === false);
  const out = { ok: !first, ...(first ? { problem: `${first.check}: ${typeof first.detail === "string" ? first.detail : first.fix}`, fix: first.fix } : {}), checks, ...extra };
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

const require = createRequire(path.join(ROOT, "server", "package.json"));
let WebSocket;
try { WebSocket = require("ws"); } catch {
  add("bridge", false, "the server's dependencies aren't installed", "run the install in server/ (SETUP.md step 2)");
  done();
}
const tokenFile = path.join(DIR, "token");
if (!fs.existsSync(tokenFile)) {
  add("bridge", false, `no keys yet (${tokenFile})`, "create the keys (SETUP.md step 3)");
  done();
}
const token = fs.readFileSync(tokenFile, "utf8").trim();

// One connection to the bridge; call() sends a method the way the AI app's tools do.
const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
const waiting = new Map();
let nextId = 1;
let opened = false;
const call = (method, params = {}, ms = 20_000) => new Promise((resolve) => {
  const id = nextId++;
  const timer = setTimeout(() => { waiting.delete(id); resolve({ error: `no answer within ${ms / 1000} s` }); }, ms);
  waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
  sock.send(JSON.stringify({ id, method, params: { ...params, __owner: OWNER } }));
});
const giveUp = setTimeout(() => { add("bridge", false, "the bridge didn't answer", "start it (SETUP.md step 5)"); done(); }, 5000);
sock.on("error", () => {
  if (opened) return;
  clearTimeout(giveUp);
  add("bridge", false, `nothing is listening on 127.0.0.1:${PORT}`, "start the bridge (SETUP.md step 5)");
  done();
});
sock.on("close", (code) => {
  clearTimeout(giveUp);
  if (code === 4001) add("bridge", false, "the bridge refused the key in ~/.remora/token", "a bridge using another key folder holds the port; stop it and start it again (SETUP.md step 5)");
  else if (!checks.length) add("bridge", false, `the bridge closed the connection (${code})`, "start the bridge again (SETUP.md step 5)");
  done();
});
sock.on("open", () => { opened = true; sock.send(JSON.stringify({ type: "hello", role: "client", token })); });
sock.on("message", async (raw) => {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (m.type === "welcome") { clearTimeout(giveUp); return run(); }
  waiting.get(m.id)?.(m);
  waiting.delete(m.id);
});

async function run() {
  const st = (await call("__status")).result || {};
  add("bridge", true, `running on 127.0.0.1:${PORT} (pid ${st.hub?.pid}${st.hub?.alwaysOn ? ", always-on" : ""})`);
  const e = st.extension;
  const approved = (st.pairedExtensions || []).filter((p) => p.approved !== false);
  const extra = {
    ...(approved.length ? { pairedBefore: approved.map((p) => `${p.browser} (${p.origin.split("://")[0]})`) } : {}),
  };

  // Paired: an approved extension, or one connected with the key pasted by hand (the user's own approval).
  if (st.pairingProblem) {
    add("paired", false, st.pairingProblem, "with the user's OK, delete that file and pair again (SETUP.md step 8)");
    return done(extra);
  }
  if (st.pairingRequests?.length) {
    const q = st.pairingRequests[0];
    add("paired", false, `waiting for approval: code ${q.code} from ${q.browser}`,
      `ask the user to read you the code in Remora's popup; only if it's ${q.code}, run node setup/pair.mjs approve ${q.code} (SETUP.md step 8)`);
    return done(extra);
  }
  if (!approved.length && !st.extensionConnected) {
    add("paired", false, "no browser extension is paired", "load the extension and press Get token in its popup (SETUP.md steps 7-8)");
    return done(extra);
  }
  add("paired", true, approved.length ? `${approved.length} approved` : "connected with a key pasted into the popup");

  if (!st.extensionConnected) {
    add("connected", false, "no browser extension is connected right now",
      "open the browser; in Remora's popup press Connect (Firefox: load the add-on again after a restart, SETUP.md step 7b)");
    return done(extra);
  }
  const ua = e?.userAgent?.match(/(OPR|Edg|Firefox|Chrome|Version)\/[\d.]+/g)?.join(" ") || "";
  add("connected", true, `${[e?.browser || "browser", ua].filter(Boolean).join(" ")}, extension ${e?.version ?? "?"}`);

  const r = await call("readiness");
  if (r.error) {
    const old = /Unknown method/.test(r.error);
    add("siteAccess", false, old ? `extension ${e?.version ?? ""} is too old to report it` : r.error,
      old ? "reload the extension from this Remora folder (SETUP.md step 7), then check again" : "reload the extension, then check again");
    return done(extra);
  }
  const rd = r.result;
  if (rd.paused) {
    add("notPaused", false, "the user paused Remora in its popup (to do something themselves)", "when they're done, they press Resume in Remora's popup");
    return done(extra);
  }
  add("notPaused", true, rd.share
    ? `not paused; the user shares only tab ${rd.share.tabId} (${rd.share.host}), read-only`
    : "not paused");
  if (rd.siteAccess === false) {
    const how = rd.browser === "safari"
      ? "Safari: Settings > Extensions > Remora > Edit Websites, set Other Websites to Allow"
      : rd.browser === "firefox"
        ? "Firefox: open the Remora popup and press Allow access to all sites"
        : "on the browser's extensions page, open Remora's details and set Site access to On all sites";
    add("siteAccess", false, "the browser hasn't allowed Remora on all sites, so it can't read or click pages", how);
    return done(extra);
  }
  add("siteAccess", true, rd.siteAccess === null ? "the browser didn't say; the demo below tests it" : "all sites");

  // Capabilities: only scripting is required. The rest change how things work, so they're reported, not failed.
  const caps = {
    input: rd.input.drivers.includes("cdp") ? "trusted input (debugger) and page events" : "page events only (this browser has no debugger for extensions)",
    chosenDriver: rd.input.chosen,
    tabGroups: rd.tabGroups ? "yes: tabs Remora opens go in a Remora group" : "no: this browser has no tab groups; tabs open ungrouped",
    dialogs: rd.dialogs === "debugger" ? "real dialogs, answered through the debugger" : "answered by a page hook while an action runs",
    native: st.native?.available ? `loaded (${st.native.source})` : `off (${st.native?.reason || "pure-JS fallback"})`,
  };
  const notes = [];
  if (rd.input.chosen === "cdp" && !rd.input.drivers.includes("cdp")) notes.push("the popup's Input setting is Trusted (debugger), which this browser doesn't have: set it to Automatic");
  if (!rd.scripting) {
    add("capabilities", false, { ...caps, scripting: "missing" }, "this browser doesn't let the extension run page scripts; use a supported browser (README)");
    return done(extra);
  }
  if (notes.length) {
    add("capabilities", false, caps, notes.join("; "));
    return done(extra);
  }
  add("capabilities", true, caps);

  if (DEMO && rd.share) {
    add("demo", false, "the user shares only one tab, read-only, so the check can't open its demo tab",
      "run with --no-demo, or ask the user to stop sharing and press Resume in Remora's popup");
  } else if (DEMO) await demo();
  done(extra);
}

// Opens the bridge's own page in a background tab, presses its button, reads the result back, closes the tab.
async function demo() {
  const n = crypto.randomBytes(4).toString("hex");
  const url = `http://127.0.0.1:${PORT}/demo?n=${n}`;
  const fail = (step, error, fix) => add("demo", false, `${step}: ${error}`, fix);
  const created = await call("tabs", { action: "create", url, active: false });
  if (created.error) return fail("opening the demo tab", created.error, "check the browser shows no error for Remora on its extensions page, then check again");
  const tabId = Number(String(created.result).match(/^\D?(\d+)/)?.[1]);
  try {
    const found = await call("find", { tabId, query: "Press me" });
    const ref = String(found.result || "").match(/\[(\d+(?:\.\d+)?)\][^\n]*Press me/)?.[1];
    if (!ref) return fail("reading the demo page", found.error || "its button wasn't found", "allow Remora on 127.0.0.1 (site access), then check again");
    const clicked = await call("click", { tabId, ref, changes: false });
    if (clicked.error) return fail("clicking", clicked.error, "set Input to Automatic in Remora's popup, then check again");
    let text = "";
    for (let i = 0; i < 10 && !text.includes(`Pressed ${n}`); i++) {
      text = String((await call("get_page_text", { tabId })).result || "");
      if (!text.includes(`Pressed ${n}`)) await new Promise((r) => setTimeout(r, 200));
    }
    if (!text.includes(`Pressed ${n}`)) return fail("reading the result", "the click didn't change the page", "set Input to Automatic in Remora's popup, then check again");
    add("demo", true, "opened a local page in a background tab, clicked its button and read the result");
  } finally {
    if (Number.isFinite(tabId)) await call("tabs", { action: "close", tabId });
  }
}
