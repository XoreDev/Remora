// Sensitive Action Shield: detects high-risk browser mutations (file uploads, payment/checkout,
// account deletion, money transfers, final publishing) so Remora can ask for explicit 1-click user
// confirmation inside the tab before executing. Enabled by default; toggleable in popup Settings.

export const HIGH_RISK_CLICK_RE = /\b(pay\s*now|complete\s*(purchase|order|payment)|place\s*(your\s*)?order|confirm\s*(payment|purchase|transfer)|buy\s*now|checkout\s*now|wire\s*transfer|send\s*money|delete\s*(my\s*)?account|permanently\s*delete|deactivate\s*account|publish\s*(now|listing|post))\b/i;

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
