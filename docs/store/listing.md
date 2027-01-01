# Chrome Web Store Listing Copy (v3.1.1, Policy-Clean, Zero Keyword Stuffing)

## Extension Name (<= 45 chars)
Remora - AI Browser Agent & MCP

## Short Summary (<= 132 chars)
AI side panel and local MCP bridge for your real browser. Let your local AI assistant read, click, and automate your tabs.

## Detailed Description
Remora connects your real browser to a private local MCP server and built-in AI Side Panel on 127.0.0.1 so your AI assistant can read pages, click buttons, fill forms, and automate multi-step browser tasks right inside your existing logged-in session.

Two ways to use Remora:
1. Built-in AI Side Panel: Open the side panel on any webpage to chat or dictate commands with your microphone using the local AI CLI or Ollama model you already have. No extra subscription and no API keys required.
2. Local MCP Server for Your AI Apps: Drive your real browser directly from Antigravity, Claude Code, Codex, Cursor, or any MCP-compatible client while watching every action happen live in your tabs.

Built for speed, clarity, and everyday browser work:
- Works inside the browser you already use, keeping your open tabs, logins, bookmarks, and cookies intact without spinning up a separate headless profile.
- Target Lens (Alt+Shift+E): Point and click any element on a page to send its exact context and cropped visual preview straight into your prompt.
- Voice dictation with local Whisper speech-to-text, microphone picker, and language selector.
- Compact page reading, automatic change diffs, structured extraction for tables, products, chats, forms, and PDFs, plus batched single-turn actions and 0-token local workflow macros.
- Zero-token scheduled Page Watchers and per-domain Playbooks stored locally on your machine.
- Developer tools when you need them: opt-in console and network recording, Core Web Vitals and accessibility audits, device/dark-mode/network emulation, full-page and visual-diff screenshots, and opt-in local tab audio transcription.

You stay in full control the entire time:
- Pause immediately with Alt+Shift+P or click Pause in the side panel or popup.
- Share a single tab read-only on a timer, confirm sensitive clicks or uploads with Shield, block private sites permanently with the Domain Blocklist, and review a value-free activity log.
- Password, one-time-code, and card fields are automatically redacted, and a built-in prompt injection guard flags suspicious hidden page instructions.
- Everything stays strictly on your computer over 127.0.0.1 with a local 6-digit pairing code. No external servers, no telemetry, and no cloud relay.

Quick setup (30 seconds):
1. Install Remora and pin it to your browser toolbar.
2. Run `npx -y remora-mcp init` in your terminal to connect your local AI assistant.
3. Click the Remora icon, press Get token, and approve the 6-digit pairing code.

Source code and docs:
https://github.com/XoreDev/Remora
