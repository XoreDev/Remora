# Remora 0.4.1: what changed

- **Fixed: messages in Discord (and other rich chat boxes) weren't sent with page events.** When the tab wasn't in
  front, the browser was minimized, the Input setting was "Page events", or the browser was Firefox, `type` put the
  text on screen but the box stayed empty to the site itself. Enter then sent nothing and the text was drawn over the
  placeholder. Editors such as Slate (Discord), Lexical and Draft only take text from a `beforeinput` event, which
  `execCommand` never fires. Typing, Enter, Backspace and Delete now give the editor that event first (`dom.js`,
  `editorTook`). The debugger input (Chromium in front) was never affected.
- Test: `editorSuite` (a Slate-style box whose model changes only through `beforeinput`) in Chromium with both inputs
  and in Firefox. It failed on 0.4.0 with page events and passes now. `REMORA_ONLY=editor` runs just these checks.
