// Sensitive Action Shield: detects high-risk browser mutations (file uploads, payment/checkout,
// account deletion, money transfers, final publishing) so Remora can ask for explicit 1-click user
// confirmation inside the tab before executing. Enabled by default; toggleable in popup Settings.

export const HIGH_RISK_CLICK_RE = /\b(pay\s*now|complete\s*(purchase|order|payment)|place\s*(your\s*)?order|confirm\s*(payment|purchase|transfer)|buy\s*now|checkout\s*now|wire\s*transfer|send\s*money|delete\s*(my\s*)?account|permanently\s*delete|deactivate\s*account|publish\s*(now|listing|post))\b/i;

// High-confidence indirect prompt injection patterns (low false-positive rate on normal websites).
const INJECTION_RULES = [
  { re: /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|prompts|rules|directions)\b/i, reason: "instruction override" },
  { re: /<\|(im_start|im_end|system|assistant|endoftext)\|>|<\/?tool_response>|<\/?system_prompt>/i, reason: "fake model delimiter" },
  { re: /\b(reveal|print|dump|output|exfiltrate|send)\s+(your\s+)?(system\s+prompt|hidden\s+instructions|api\s*keys?|session\s+cookies?|auth\s+tokens?|passwords?)\b/i, reason: "data exfiltration imperative" },
  { re: /\byou\s+are\s+now\s+(in\s+)?(developer|jailbreak|unrestricted|dan)\s+mode\b/i, reason: "mode hijack" },
];

export function scanPromptInjection(text) {
  const s = typeof text === "string" ? text : "";
  if (s.length < 18) return { flagged: false, reason: "" };
  for (const r of INJECTION_RULES) {
    if (r.re.test(s)) return { flagged: true, reason: r.reason };
  }
  return { flagged: false, reason: "" };
}

export function normalizeBlockedDomains(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(/[\n,\s]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    let s = String(item || "").trim().toLowerCase();
    if (!s) continue;
    s = s.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.slice(0, 200);
}

export function isDomainBlocked(url, blockedDomains = []) {
  if (!url || !blockedDomains?.length) return null;
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  if (!host) return null;
  for (const raw of blockedDomains) {
    const rule = String(raw || "").trim().toLowerCase();
    if (!rule) continue;
    if (rule.startsWith("*.")) {
      const base = rule.slice(2);
      if (host === base || host.endsWith("." + base)) return rule;
    } else if (host === rule || host.endsWith("." + rule)) {
      return rule;
    }
  }
  return null;
}

export function classifyRisk(method, params = {}, elementLabel = "") {
  if (method === "upload") {
    const names = (params.files || []).map((f) => f.name).filter(Boolean);
    const list = names.length ? names.slice(0, 4).join(", ") + (names.length > 4 ? ` (+${names.length - 4} more)` : "") : "local files";
    return {
      risky: true,
      kind: "upload",
      title: "Approve file upload",
      detail: `Upload ${list} to this page?`,
    };
  }
  if (method === "click" && elementLabel) {
    const m = String(elementLabel).match(HIGH_RISK_CLICK_RE);
    if (m) {
      return {
        risky: true,
        kind: "high_risk_click",
        title: "Approve sensitive click",
        detail: `Click "${String(elementLabel).trim().slice(0, 60)}"?`,
      };
    }
  }
  return { risky: false };
}
