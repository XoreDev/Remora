// server/playbooks.mjs — Value-Free Per-Domain Playbooks (~/.remora/playbooks/<domain>.md).
// Unifies structural landmarks, discovered W3C WebMCP tools, saved 0-token workflow names,
// and user-editable domain tips. Never stores passwords, tokens, emails, or form values.
import fs from "node:fs";
import path from "node:path";

function cleanDomain(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  try {
    const u = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(`https://${raw}`);
    return u.hostname.toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9.-]/g, "");
  } catch {
    return raw.toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9.-]/g, "");
  }
}

export function createPlaybookEngine({ dir }) {
  const pbDir = path.join(dir, "playbooks");

  function fileFor(domain) {
    const d = cleanDomain(domain);
    if (!d) throw new Error("Invalid domain for playbook");
    return { domain: d, file: path.join(pbDir, `${d}.md`) };
  }

  function get(domain) {
    const { domain: d, file } = fileFor(domain);
    if (!fs.existsSync(file)) return { ok: true, domain: d, exists: false, content: "" };
    return { ok: true, domain: d, exists: true, file, content: fs.readFileSync(file, "utf8") };
  }

  function save(domain, { notes = "", webmcp = [], workflows = [], landmarks = [], raw = null } = {}) {
    const { domain: d, file } = fileFor(domain);
    fs.mkdirSync(pbDir, { recursive: true });
    let body;
    if (typeof raw === "string" && raw.trim()) {
      body = raw.trim() + "\n";
    } else {
      const sections = [`# Playbook: ${d}`, ""];
      if (webmcp.length) {
        sections.push("## WebMCP Tools", ...webmcp.map((t) => `- \`${t}\``), "");
      }
      if (workflows.length) {
        sections.push("## 0-Token Workflows", ...workflows.map((w) => `- \`${w}\``), "");
      }
      if (landmarks.length) {
        sections.push("## Landmarks & Quirks", ...landmarks.map((l) => `- ${String(l).slice(0, 140)}`), "");
      }
      if (notes && String(notes).trim()) {
        sections.push("## Notes", String(notes).trim(), "");
      }
      body = sections.join("\n").trim() + "\n";
    }
    fs.writeFileSync(file, body, { mode: 0o600 });
    return { ok: true, domain: d, file, bytes: Buffer.byteLength(body, "utf8") };
  }

  function list() {
    if (!fs.existsSync(pbDir)) return [];
    return fs.readdirSync(pbDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => {
        const full = path.join(pbDir, f);
        const st = fs.statSync(full);
        return { domain: f.slice(0, -3), bytes: st.size, updatedAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  function remove(domain) {
    const { domain: d, file } = fileFor(domain);
    if (!fs.existsSync(file)) return { ok: false, error: `Playbook for "${d}" not found` };
    fs.unlinkSync(file);
    return { ok: true, domain: d };
  }

  function hintFor(url) {
    const d = cleanDomain(url);
    if (!d) return "";
    const file = path.join(pbDir, `${d}.md`);
    if (!fs.existsSync(file)) return "";
    const lines = fs.readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .slice(0, 4);
    if (!lines.length) return "";
    return `[playbook ${d}] ${lines.join(" | ").slice(0, 260)}`;
  }

  return { get, save, list, remove, hintFor, cleanDomain, dir: pbDir };
}
