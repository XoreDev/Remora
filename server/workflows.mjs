// Remora Self-Healing Local Workflow Engine:
// Saves parameterized multi-step browser flows in ~/.remora/workflows/<name>.json and replays them
// locally inside the 127.0.0.1 hub at full browser speed (0 LLM tokens per step!), using Site Memory
// and semantic targets. Stops with exact step diagnostics if a site layout changes.
import fs from "node:fs";
import path from "node:path";

const SAFE_NAME = /^[a-z0-9][a-z0-9_-]{0,48}$/i;

function substituteVars(val, vars) {
  if (typeof val === "string") {
    return val.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  }
  if (Array.isArray(val)) return val.map((v) => substituteVars(v, vars));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = substituteVars(v, vars);
    return out;
  }
  return val;
}

export function createWorkflowEngine({ dir, runStep }) {
  const wfDir = path.join(dir, "workflows");
  const ensureDir = () => fs.mkdirSync(wfDir, { recursive: true });
  const fileFor = (name) => {
    const n = String(name || "").trim();
    if (!SAFE_NAME.test(n)) throw new Error(`Invalid workflow name "${n}" (use letters, digits, - or _)`);
    return path.join(wfDir, `${n}.json`);
  };

  function save({ name, description = "", steps }) {
    if (!Array.isArray(steps) || !steps.length) throw new Error("workflow save needs non-empty steps: [{tool, args}]");
    if (steps.length > 40) throw new Error("workflow supports at most 40 steps");
    ensureDir();
    const fp = fileFor(name);
    const data = {
      name: String(name).trim(),
      description: String(description || "").slice(0, 160),
      steps: steps.map((s) => ({ tool: String(s.tool || ""), args: s.args && typeof s.args === "object" ? s.args : {} })),
      updatedAt: new Date().toISOString(),
      runs: 0,
    };
    fs.writeFileSync(fp, JSON.stringify(data, null, 2));
    return { saved: data.name, steps: data.steps.length, file: fp };
  }

  function list() {
    if (!fs.existsSync(wfDir)) return { count: 0, workflows: [] };
    const files = fs.readdirSync(wfDir).filter((f) => f.endsWith(".json"));
    const workflows = files.map((f) => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(wfDir, f), "utf8"));
        return { name: d.name, steps: d.steps?.length || 0, runs: d.runs || 0, description: d.description || "" };
      } catch { return null; }
    }).filter(Boolean);
    return { count: workflows.length, workflows };
  }

  function remove(name) {
    const fp = fileFor(name);
    if (!fs.existsSync(fp)) return { deleted: false, error: `Workflow "${name}" not found` };
    fs.unlinkSync(fp);
    return { deleted: true, name };
  }

  async function run({ name, vars = {}, tabId = null, tab = null }) {
    const fp = fileFor(name);
    if (!fs.existsSync(fp)) throw new Error(`Workflow "${name}" not found`);
    const wf = JSON.parse(fs.readFileSync(fp, "utf8"));
    const t0 = Date.now();
    const out = [];
    let stickyTabId = tabId, stickyTab = tab;
    for (let i = 0; i < wf.steps.length; i++) {
      const step = wf.steps[i];
      const last = i === wf.steps.length - 1;
      const args = substituteVars(step.args || {}, vars || {});
      if (args.tabId != null) { stickyTabId = args.tabId; stickyTab = null; }
      else if (args.tab) { stickyTab = args.tab; stickyTabId = null; }
      else if (step.tool !== "status" && step.tool !== "tabs") {
        if (stickyTabId != null) args.tabId = stickyTabId;
        else if (stickyTab) args.tab = stickyTab;
      }
      if (!last && args.changes === undefined) args.changes = false;
      try {
        const resText = await runStep(step.tool, args);
        if (step.tool === "tabs" && (args.action === "create" || args.action === "select")) {
          const m = String(resText).match(/^[* ]?(\d+)\s/);
          if (m) { stickyTabId = Number(m[1]); stickyTab = null; }
        }
        out.push(`${i + 1}. ${step.tool}: ${String(resText).slice(0, 220)}`);
      } catch (e) {
        return {
          ok: false,
          workflow: wf.name,
          failedAtStep: i + 1,
          tool: step.tool,
          error: e.message,
          ms: Date.now() - t0,
          completed: out,
        };
      }
    }
    wf.runs = (wf.runs || 0) + 1;
    wf.lastRunAt = new Date().toISOString();
    try { fs.writeFileSync(fp, JSON.stringify(wf, null, 2)); } catch {}
    return { ok: true, workflow: wf.name, steps: wf.steps.length, ms: Date.now() - t0, results: out };
  }

  return { save, list, remove, run };
}
