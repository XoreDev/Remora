// The list of browser extensions the user approved (~/.remora/paired.json), kept apart from the bridge so
// it can be tested with a fake file system.
//
// States the file can be in, never confused with each other:
//   absent   no file yet: nothing approved (every extension waits for the user's approval, the first too)
//   ok       a list of { origin, browser, approved, firstPaired, lastPaired, deniedAt? }
//   corrupt  unreadable or not that shape: nothing counts as approved, nothing new is recorded, and the
//            bridge says how to fix it. It's never treated as empty, which would make it look like a new
//            install and quietly drop every approval.
// Per origin: approved (approved !== false), denied (approved === false, with deniedAt), or unknown. Entries
// written before approvals existed have no "approved" field and count as approved (pairing then always meant
// the user's own setup), so an update keeps existing installs working.
// Writes go to a temporary file that is then renamed over the old one, so a crash can't leave half a file.
import nodeFs from "node:fs";
import path from "node:path";

export function pairingStore(file, fs = nodeFs) {
  const read = () => {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch (e) {
      if (e.code === "ENOENT") return { state: "absent", list: [] };
      return { state: "corrupt", list: [], error: `can't read it (${e.code || e.message})` };
    }
    let list;
    try { list = JSON.parse(text); } catch { return { state: "corrupt", list: [], error: "it isn't valid JSON" }; }
    const valid = Array.isArray(list) && list.every((p) => p && typeof p === "object" && typeof p.origin === "string");
    return valid ? { state: "ok", list } : { state: "corrupt", list: [], error: "it isn't a list of extensions" };
  };
  const write = (list) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.rmSync?.(tmp, { force: true }); } catch {}
      throw e;
    }
  };
  // Changes refuse to run on a damaged file: they would overwrite whatever could still be recovered.
  const change = (fn) => {
    const r = read();
    if (r.state === "corrupt") throw new Error(problem(r));
    const list = r.list.slice();
    const out = fn(list);
    write(list);
    return out;
  };
  const problem = (r) => `${file} is damaged (${r.error}), so no extension counts as approved. ` +
    "Fix it, or delete it and approve your browser again (Get token in the popup, then node setup/pair.mjs approve <code>).";
  return {
    file,
    read,
    status() { const r = read(); return r.state === "corrupt" ? { state: r.state, problem: problem(r) } : { state: r.state }; },
    stateOf(origin) {
      const r = read();
      if (r.state === "corrupt") return "unknown";
      const p = r.list.find((x) => x.origin === origin);
      return !p ? "unknown" : p.approved === false ? "denied" : "approved";
    },
    approved(origin) { return !!origin && this.stateOf(origin) === "approved"; },
    approve(origin, browser, now = new Date().toISOString()) {
      return change((list) => {
        const e = list.find((p) => p.origin === origin);
        if (e) { Object.assign(e, { browser, approved: true, lastPaired: now }); delete e.deniedAt; }
        else list.push({ origin, browser, approved: true, firstPaired: now, lastPaired: now });
      });
    },
    deny(origin, browser, now = new Date().toISOString()) {
      return change((list) => {
        const e = list.find((p) => p.origin === origin);
        if (e) Object.assign(e, { browser, approved: false, deniedAt: now });
        else list.push({ origin, browser, approved: false, deniedAt: now });
      });
    },
    forget(origin) {
      return change((list) => {
        const before = list.length;
        for (let i = list.length - 1; i >= 0; i--) if (list[i].origin === origin) list.splice(i, 1);
        return before - list.length;
      });
    },
  };
}
