# Security Policy

## Local-Only Architecture

Remora runs strictly on your own computer (`127.0.0.1`). There is no cloud relay, no telemetry, no external account, and no remote server holding your cookies or sessions.

- **Pairing & Credentials:** Browser extensions pair via a one-time 6-digit human approval code. Tokens and config live under `~/.remora/` with owner-only (`0600`) file permissions.
- **Secret Redaction:** Password inputs (`type="password"`) and sensitive autocomplete tokens (`current-password`, `new-password`, `one-time-code`, `cc-*`) are automatically redacted before any text leaves the page.
- **User-Controlled Guardrails:**
  - **Instant Pause (`Alt+Shift+P`):** Halts every browser action and any active Side Panel agent run immediately.
  - **Single-Tab Read-Only Share:** Restricts AI access to one tab on a timer with all clicks, typing, and navigation blocked.
  - **Action Shield:** Optional 1-click confirmation card before sensitive uploads, payments, or destructive clicks.
  - **Domain Blocklist:** Enforced inside the browser extension itself so blocked domains cannot be read or driven by any AI.
  - **Prompt Injection Guard:** Scans page outputs for suspicious hidden instructions and fences untrusted web content.
- **Opt-In Native OS Fallback (OFF by default):** Strictly scoped to browser windows and browser-owned OS file dialogs, clips all clicks inside the target window bounds, hard-blocks password managers (1Password, Bitwarden, KeePass, LastPass, Dashlane, etc.), and stops immediately when Paused.

## Reporting a Vulnerability

Please report security issues privately using GitHub Security Advisories:
https://github.com/XoreDev/Remora/security/advisories/new

Do not open a public GitHub issue for sensitive security vulnerabilities. Include reproduction steps, affected version, and OS/browser details.
