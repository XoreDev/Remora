// dom driver: input without a debugger, for Firefox, Safari, or Chromium with the debugger off.
// Functions here are injected into pages with scripting.executeScript, so each one must be
// self-contained (no references to module scope).
//
// It sends pointer/mouse/keyboard events and then performs the browser's default action itself
// (focus, caret moves, text insertion, form submit, scrolling). Events have isTrusted === false,
// so sites that check it can ignore them, and native widgets (dropdown lists, file pickers) can't open.

export async function domInput(action, a) {
  const notes = [];
  const deepActive = () => {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };
  const deepAt = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const up = (n) => n.parentNode || n.host || null;
  const within = (node, el) => { for (let n = node; n; n = up(n)) if (n === el) return true; return false; };
  const describe = (el) => el ? el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") : "nothing";
  const m = a.mods || {};
  const modInit = { ctrlKey: !!m.ctrl, shiftKey: !!m.shift, altKey: !!m.alt, metaKey: !!m.meta };
  const originX = window.mozInnerScreenX ?? window.screenX, originY = window.mozInnerScreenY ?? window.screenY;

  const getRef = (id) => {
    const reg = window[Symbol.for("remora.refs")];
    const el = reg?.byId.get(String(id))?.deref?.();
    return el && el.isConnected ? el : null;
  };
  function locate() {
    if (a.ref != null) {
      const el = getRef(a.ref);
      if (!el) return { error: `ref_${a.ref} not found on the page; call read_page or find again` };
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = deepAt(x, y);
      if (!hit) return { x, y, target: el };
      if (within(hit, el)) return { x, y, target: hit };
      if (within(el, hit)) return { x, y, target: el };
      return { x, y, target: hit, note: `the element is covered by ${describe(hit)}, which got the event` };
    }
    if (a.x == null || a.y == null) return { error: "Pass either ref or both x and y" };
    const hit = deepAt(a.x, a.y);
    if (!hit) return { error: `No element at (${a.x}, ${a.y}); is the point inside the viewport?` };
    return { x: a.x, y: a.y, target: hit };
  }

  function mouse(type, t, x, y, extra = {}) {
    const init = {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: originX + x, screenY: originY + y, ...modInit, ...extra,
    };
    const ev = type.startsWith("pointer")
      ? new PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true, ...init })
      : new MouseEvent(type, init);
    return t.dispatchEvent(ev);
  }

  function chain(n) { const out = []; for (; n; n = up(n)) if (n.nodeType === 1) out.push(n); return out; }

  function hoverTo(t, x, y) {
    const prev = window.__remoraHover && window.__remoraHover.isConnected ? window.__remoraHover : null;
    if (prev !== t) {
      const newChain = chain(t), oldChain = prev ? chain(prev) : [];
      if (prev) {
        mouse("pointerout", prev, x, y); mouse("mouseout", prev, x, y);
        for (const n of oldChain) if (!newChain.includes(n)) {
          mouse("pointerleave", n, x, y, { bubbles: false }); mouse("mouseleave", n, x, y, { bubbles: false });
        }
      }
      mouse("pointerover", t, x, y); mouse("mouseover", t, x, y);
      for (const n of [...newChain].reverse()) if (!oldChain.includes(n)) {
        mouse("pointerenter", n, x, y, { bubbles: false }); mouse("mouseenter", n, x, y, { bubbles: false });
      }
      window.__remoraHover = t;
    }
    mouse("pointermove", t, x, y); mouse("mousemove", t, x, y);
  }

  const FOCUSABLE = 'a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[tabindex],[contenteditable=""],[contenteditable=true]';
  const isField = (el) => !!el && (el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(el.type)));
  const ACTIVATABLE = "button,input[type=button],input[type=submit],input[type=reset],input[type=checkbox],input[type=radio]," +
    "input[type=image],summary,a[href],[role=button],[role=checkbox],[role=switch],[role=menuitem],[role=tab],[role=option],[role=radio],[role=link]";

  function placeCaret(x, y) {
    const sel = getSelection();
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p) { sel.collapse(p.offsetNode, p.offset); return; }
    }
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) { sel.removeAllRanges(); sel.addRange(r); }
    }
  }

  function focusFor(t, x, y) {
    for (let n = t; n; n = up(n)) {
      if (n.nodeType === 1 && n.matches(FOCUSABLE) && !n.disabled) {
        n.focus({ preventScroll: true });
        if (n.isContentEditable) placeCaret(x, y);
        return;
      }
    }
    deepActive()?.blur?.();
  }

  const fireInput = (el, inputType, data = null) =>
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType, data }));

  function setNative(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  // Rich editors (Slate in Discord, Lexical, Draft) change their own model only in beforeinput, which execCommand
  // never fires: without this the text shows on screen but the editor thinks it's empty, so Enter sends nothing.
  // A beforeinput the editor cancels is one it handled itself.
  function editorTook(el, inputType, data = null) {
    if (!el.isContentEditable) return false;
    return !el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType, data }));
  }

  function insertText(el, text) {
    if (editorTook(el, "insertText", text)) return true;
    // Rich-editor paste fallback (Lexical/Slate/DraftJS/ProseMirror when beforeinput wasn't handled directly).
    if (el.isContentEditable && typeof ClipboardEvent === "function" && typeof DataTransfer === "function") {
      const before = el.textContent || "";
      if (document.execCommand("insertText", false, text) && (el.textContent || "") !== before) return true;
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
        const handled = !el.dispatchEvent(ev);
        if (handled && (el.textContent || "") !== before) return true;
      } catch {}
    } else if (document.execCommand("insertText", false, text)) return true;
    if (isField(el)) {
      try { el.setRangeText(text, el.selectionStart, el.selectionEnd, "end"); } catch { setNative(el, el.value + text); }
      fireInput(el, "insertText", text);
      return true;
    }
    if (el.isContentEditable) {
      const sel = getSelection();
      if (sel.rangeCount) {
        const r = sel.getRangeAt(0);
        r.deleteContents();
        const tn = document.createTextNode(text);
        r.insertNode(tn);
        r.setStartAfter(tn); r.collapse(true);
        sel.removeAllRanges(); sel.addRange(r);
      } else el.append(text);
      fireInput(el, "insertText", text);
      return true;
    }
    return false;
  }

  function manualDelete(el, dir) {
    if (!isField(el)) return;
    let s, e;
    try { s = el.selectionStart; e = el.selectionEnd; } catch { return; }
    if (s == null) return;
    if (s !== e) el.setRangeText("", s, e, "end");
    else if (dir < 0 && s > 0) el.setRangeText("", s - 1, s, "end");
    else if (dir > 0 && s < el.value.length) el.setRangeText("", s, s + 1, "end");
    else return;
    fireInput(el, dir < 0 ? "deleteContentBackward" : "deleteContentForward");
  }

  function caret(el, op, extend) {
    const v = el.value;
    let s, e, dir;
    try { s = el.selectionStart; e = el.selectionEnd; dir = el.selectionDirection; } catch { return false; }
    if (s == null) return false;
    const anchor = dir === "backward" ? e : s, focus = dir === "backward" ? s : e;
    const multi = el.tagName === "TEXTAREA";
    const lineStart = (p) => v.lastIndexOf("\n", p - 1) + 1;
    const lineEnd = (p) => { const i = v.indexOf("\n", p); return i < 0 ? v.length : i; };
    let to;
    switch (op) {
      case "Home": to = multi ? lineStart(focus) : 0; break;
      case "End": to = multi ? lineEnd(focus) : v.length; break;
      case "docHome": to = 0; break;
      case "docEnd": to = v.length; break;
      case "ArrowLeft": to = !extend && s !== e ? Math.min(s, e) : Math.max(0, focus - 1); break;
      case "ArrowRight": to = !extend && s !== e ? Math.max(s, e) : Math.min(v.length, focus + 1); break;
      case "wordLeft": { let p = focus; while (p > 0 && /\s/.test(v[p - 1])) p--; while (p > 0 && !/\s/.test(v[p - 1])) p--; to = p; break; }
      case "wordRight": { let p = focus; while (p < v.length && /\s/.test(v[p])) p++; while (p < v.length && !/\s/.test(v[p])) p++; to = p; break; }
      case "ArrowUp": case "ArrowDown": {
        if (!multi) { to = op === "ArrowUp" ? 0 : v.length; break; }
        const ls = lineStart(focus), col = focus - ls;
        if (op === "ArrowUp") {
          if (ls === 0) { to = 0; break; }
          to = Math.min(lineStart(ls - 1) + col, ls - 1);
        } else {
          const le = lineEnd(focus);
          if (le === v.length) { to = v.length; break; }
          to = Math.min(le + 1 + col, lineEnd(le + 1));
        }
        break;
      }
      default: return false;
    }
    if (!extend) el.setSelectionRange(to, to);
    else if (to < anchor) el.setSelectionRange(to, anchor, "backward");
    else el.setSelectionRange(anchor, to, "forward");
    el.dispatchEvent(new Event("select", { bubbles: true }));
    return true;
  }

  function scrollFrom(t, dx, dy, jump, cachedSel) {
    const canScroll = (n) => {
      if (n === document.documentElement || n === document.body) return false;
      const s = getComputedStyle(n);
      if (jump) return n.scrollHeight > n.clientHeight + 2 && /(auto|scroll|overlay)/.test(s.overflowY);
      return (dy && n.scrollHeight > n.clientHeight && /(auto|scroll|overlay)/.test(s.overflowY) &&
              (dy < 0 ? n.scrollTop > 0 : n.scrollTop + n.clientHeight < n.scrollHeight - 1)) ||
             (dx && n.scrollWidth > n.clientWidth && /(auto|scroll|overlay)/.test(s.overflowX) &&
              (dx < 0 ? n.scrollLeft > 0 : n.scrollLeft + n.clientWidth < n.scrollWidth - 1));
    };
    const stableSel = (el) => {
      if (!el || el === document.body || el === document.documentElement) return null;
      const root = el.getRootNode?.();
      if (root !== document) return null;
      const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const tid = el.getAttribute("data-testid");
      if (tid && tid.length <= 64 && document.querySelectorAll(`[data-testid="${esc(tid)}"]`).length === 1) return `[data-testid="${esc(tid)}"]`;
      const id = el.getAttribute("id");
      if (id && id.length <= 48 && !/^:|^ember\d|^mui-|^radix-|\d{5,}|^[0-9a-f-]{12,}$/i.test(id)) {
        const s = `#${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id}`;
        try { if (document.querySelectorAll(s).length === 1) return s; } catch {}
      }
      const aria = el.getAttribute("aria-label");
      if (aria && aria.length <= 64) {
        const s = `${el.tagName.toLowerCase()}[aria-label="${esc(aria)}"]`;
        try { if (document.querySelectorAll(s).length === 1) return s; } catch {}
      }
      return null;
    };
    let n = t, usedCached = false;
    while (n && !(n.nodeType === 1 && canScroll(n))) n = up(n);
    const doc = document.scrollingElement || document.documentElement;
    // Full-height SPAs (Snapchat, Discord, Slack) keep doc unscrollable and scroll an inner pane instead:
    // try Site Memory's cached container selector first (<0.1 ms), else find the largest visible scrollable container.
    if (!n && doc.scrollHeight <= doc.clientHeight + 2 && (dy || jump)) {
      if (cachedSel) {
        try {
          const hit = document.querySelector(cachedSel);
          if (hit && hit.isConnected && canScroll(hit)) { n = hit; usedCached = true; }
        } catch {}
      }
      if (!n) {
        let best = null, bestArea = 0;
        const visit = (root) => {
          if (!root) return;
          if (root.nodeType === 1) {
            if (canScroll(root)) {
              const r = root.getBoundingClientRect();
              const area = r.width * r.height;
              if (area > bestArea && r.width > 120 && r.height > 120) { best = root; bestArea = area; }
            }
            if (root.shadowRoot) visit(root.shadowRoot);
          }
          for (let c = root.firstElementChild; c; c = c.nextElementSibling) visit(c);
        };
        visit(document.body || document.documentElement);
        n = best;
      }
    }
    const sc = n || doc;
    if (jump === "bottom") sc.scrollTo({ top: sc.scrollHeight, behavior: "instant" });
    else if (jump === "top") sc.scrollTo({ top: 0, behavior: "instant" });
    else sc.scrollBy({ left: dx, top: dy, behavior: "instant" });
    const learnedSel = n ? (usedCached ? cachedSel : stableSel(n)) : null;
    return { y: Math.round(sc.scrollTop), h: sc.scrollHeight, ...(learnedSel ? { scrollSel: learnedSel, scrollCached: usedCached } : {}) };
  }

  function moveFocus(dir) {
    const all = [];
    const visit = (root) => {
      if (!root) return;
      if (root.nodeType === 1) {
        if (root.matches(FOCUSABLE)) all.push(root);
        if (root.shadowRoot) visit(root.shadowRoot);
      }
      for (let c = root.firstElementChild; c; c = c.nextElementSibling) visit(c);
    };
    visit(document.documentElement);
    const list = all.filter((n) =>
      !n.disabled && n.tabIndex >= 0 && n.getClientRects().length && getComputedStyle(n).visibility !== "hidden");
    const order = [...list.filter((n) => n.tabIndex > 0).sort((p, q) => p.tabIndex - q.tabIndex), ...list.filter((n) => n.tabIndex === 0)];
    if (!order.length) return;
    const i = order.indexOf(deepActive());
    const next = i < 0 ? order[dir > 0 ? 0 : order.length - 1] : order[(i + dir + order.length) % order.length];
    next.focus();
    if (isField(next)) try { next.select(); } catch {}
  }

  const KEYS = {
    enter: ["Enter", "Enter", 13, "\r"], return: ["Enter", "Enter", 13, "\r"], tab: ["Tab", "Tab", 9],
    backspace: ["Backspace", "Backspace", 8], delete: ["Delete", "Delete", 46], escape: ["Escape", "Escape", 27],
    esc: ["Escape", "Escape", 27], space: [" ", "Space", 32, " "], arrowup: ["ArrowUp", "ArrowUp", 38],
    arrowdown: ["ArrowDown", "ArrowDown", 40], arrowleft: ["ArrowLeft", "ArrowLeft", 37], arrowright: ["ArrowRight", "ArrowRight", 39],
    up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40], left: ["ArrowLeft", "ArrowLeft", 37],
    right: ["ArrowRight", "ArrowRight", 39], home: ["Home", "Home", 36], end: ["End", "End", 35],
    pageup: ["PageUp", "PageUp", 33], pagedown: ["PageDown", "PageDown", 34], insert: ["Insert", "Insert", 45],
  };
  for (let i = 1; i <= 12; i++) KEYS["f" + i] = ["F" + i, "F" + i, 111 + i];

  function keyOf(name, shift) {
    const k = KEYS[name.toLowerCase()];
    if (k) return { key: k[0], code: k[1], keyCode: k[2], text: k[3] };
    if ([...name].length === 1) {
      const isLetter = /[a-z]/i.test(name), isDigit = /\d/.test(name);
      const key = isLetter && shift ? name.toUpperCase() : name;
      return {
        key, code: isLetter ? "Key" + name.toUpperCase() : isDigit ? "Digit" + name : "",
        keyCode: isLetter || isDigit ? name.toUpperCase().charCodeAt(0) : 0, text: key,
      };
    }
    throw new Error(`Unknown key "${name}"`);
  }

  function defaultFor(k, mk, el) {
    const name = k.key, field = isField(el), ce = !!el.isContentEditable;
    const sel = getSelection();
    const ceMove = (dir, gran) => sel.modify?.(mk.shift ? "extend" : "move", dir, gran);
    if (mk.ctrl || mk.meta) {
      const c = name.toLowerCase();
      if (c === "a") { if (field) el.select(); else document.execCommand("selectAll"); return; }
      if (c === "z") { document.execCommand(mk.shift ? "redo" : "undo"); return; }
      if (c === "y") { document.execCommand("redo"); return; }
      if (c === "c" || c === "x") { if (!document.execCommand(c === "c" ? "copy" : "cut")) notes.push("the browser blocked copy/cut"); return; }
      if (c === "v") { notes.push("paste isn't available with the dom driver; use type instead"); return; }
      if (field) {
        if (name === "Home") return void caret(el, "docHome", mk.shift);
        if (name === "End") return void caret(el, "docEnd", mk.shift);
        if (name === "ArrowLeft") return void caret(el, "wordLeft", mk.shift);
        if (name === "ArrowRight") return void caret(el, "wordRight", mk.shift);
        if (name === "Backspace") { if (el.selectionStart === el.selectionEnd) caret(el, "wordLeft", true); manualDelete(el, -1); return; }
      }
      if (ce && name === "ArrowLeft") return void ceMove("backward", "word");
      if (ce && name === "ArrowRight") return void ceMove("forward", "word");
      return; // other shortcuts belong to the page; its key listeners already saw them
    }
    switch (name) {
      case "Enter": {
        if (el.tagName === "TEXTAREA") return void insertText(el, "\n");
        if (ce) {
          const how = mk.shift ? "insertLineBreak" : "insertParagraph";
          if (!editorTook(el, how) && !document.execCommand(how)) insertText(el, "\n");
          return;
        }
        if (field && el.form) {
          const f = el.form;
          const submit = f.querySelector("button:not([type]),button[type=submit],input[type=submit],input[type=image]");
          if (submit && !submit.disabled) submit.click();
          else if (f.querySelectorAll("input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio])").length === 1) {
            f.requestSubmit ? f.requestSubmit() : f.submit();
          }
          return;
        }
        if (el.matches?.(ACTIVATABLE)) el.click();
        return;
      }
      case "Tab": return void moveFocus(mk.shift ? -1 : 1);
      case "Backspace":
        if (field || ce) { if (!editorTook(el, "deleteContentBackward") && !document.execCommand("delete")) manualDelete(el, -1); }
        return;
      case "Delete":
        if (field || ce) { if (!editorTook(el, "deleteContentForward") && !document.execCommand("forwardDelete")) manualDelete(el, 1); }
        return;
      case " ":
        if (el.matches?.(ACTIVATABLE) && !field) el.click();
        else if (field || ce) insertText(el, " ");
        else scrollFrom(el, 0, (mk.shift ? -1 : 1) * innerHeight * 0.85);
        return;
      case "ArrowLeft": case "ArrowRight": case "ArrowUp": case "ArrowDown": case "Home": case "End": {
        if (field && caret(el, name, mk.shift)) return;
        if (el.tagName === "SELECT" && (name === "ArrowUp" || name === "ArrowDown")) {
          const i = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + (name === "ArrowUp" ? -1 : 1)));
          if (i !== el.selectedIndex) {
            el.selectedIndex = i;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }
          return;
        }
        if (ce) {
          const map = {
            ArrowLeft: ["backward", "character"], ArrowRight: ["forward", "character"], ArrowUp: ["backward", "line"],
            ArrowDown: ["forward", "line"], Home: ["backward", "lineboundary"], End: ["forward", "lineboundary"],
          };
          return void ceMove(...map[name]);
        }
        const doc = document.scrollingElement || document.documentElement;
        if (name === "Home") return void doc.scrollTo({ top: 0, behavior: "instant" });
        if (name === "End") return void doc.scrollTo({ top: doc.scrollHeight, behavior: "instant" });
        const d = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] }[name];
        return void scrollFrom(el, d[0], d[1]);
      }
      case "PageUp": case "PageDown":
        return void scrollFrom(el, 0, (name === "PageUp" ? -1 : 1) * innerHeight * 0.85);
      default:
        if (k.text && (field || ce)) insertText(el, k.text);
    }
  }

  function press(combo) {
    const parts = combo.split("+");
    const main = parts.pop() || "+";
    const mk = { ctrl: false, shift: false, alt: false, meta: false };
    for (const p of parts) {
      const key = p.toLowerCase();
      if (key === "ctrl" || key === "control") mk.ctrl = true;
      else if (key === "shift") mk.shift = true;
      else if (key === "alt") mk.alt = true;
      else if (["meta", "cmd", "win", "windows"].includes(key)) mk.meta = true;
      else throw new Error(`Unknown modifier "${p}"`);
    }
    const k = keyOf(main, mk.shift);
    const el = deepActive() || document.body;
    const init = {
      key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode, bubbles: true, cancelable: true, composed: true,
      ctrlKey: mk.ctrl, shiftKey: mk.shift, altKey: mk.alt, metaKey: mk.meta,
    };
    if (el.dispatchEvent(new KeyboardEvent("keydown", init))) {
      let go = true;
      if (k.text && !mk.ctrl && !mk.meta) go = el.dispatchEvent(new KeyboardEvent("keypress", { ...init, charCode: k.text.charCodeAt(0) }));
      if (go) defaultFor(k, mk, el);
    }
    (deepActive() || document.body).dispatchEvent(new KeyboardEvent("keyup", init));
  }

  try {
    if (action === "click" || action === "hover") {
      const p = locate();
      if (p.error) return { ok: false, error: p.error };
      const { x, y, target: t } = p;
      if (p.note) notes.push(p.note);
      hoverTo(t, x, y);
      if (action === "hover") return { ok: true, x, y, target: describe(t), notes };
      const name = a.button || "left";
      const button = { left: 0, middle: 1, right: 2 }[name], buttons = { left: 1, middle: 4, right: 2 }[name];
      if (t.closest?.(":disabled")) return { ok: true, x, y, target: describe(t), notes: [...notes, "the element is disabled, so nothing happened"] };
      const count = a.clickCount || 1;
      for (let i = 1; i <= count; i++) {
        const pd = mouse("pointerdown", t, x, y, { button, buttons, detail: i });
        const md = pd ? mouse("mousedown", t, x, y, { button, buttons, detail: i }) : true;
        if (md && button !== 1) focusFor(t, x, y);
        mouse("pointerup", t, x, y, { button, buttons: 0, detail: i });
        if (pd) mouse("mouseup", t, x, y, { button, buttons: 0, detail: i });
        if (button === 0) {
          mouse("click", t, x, y, { button, buttons: 0, detail: i });
          if (i === 2) mouse("dblclick", t, x, y, { button, buttons: 0, detail: 2 });
        } else {
          if (button === 2) mouse("contextmenu", t, x, y, { button, buttons: 0, detail: i });
          mouse("auxclick", t, x, y, { button, buttons: 0, detail: i });
        }
      }
      if (count === 3 && isField(t)) t.select();
      if (t.tagName === "SELECT") notes.push("dropdowns can't be opened with page events; use form_input to pick an option");
      if (t.tagName === "INPUT" && t.type === "file") notes.push("file pickers can't be opened with page events");
      return { ok: true, x, y, target: describe(t), notes };
    }
    if (action === "scroll") {
      const t = deepAt(a.x, a.y) || document.scrollingElement || document.documentElement;
      if (a.jump) {
        const pos = scrollFrom(t, 0, 0, a.jump, a.scrollSel);
        return { ok: true, pos, notes };
      }
      const go = t.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, composed: true, clientX: a.x, clientY: a.y,
        deltaX: a.dx, deltaY: a.dy, deltaMode: 0, ...modInit,
      }));
      let pos = null;
      if (go) pos = scrollFrom(t, a.dx, a.dy, null, a.scrollSel);
      else notes.push("the page handled the wheel event itself");
      return { ok: true, pos, notes };
    }
    if (action === "type") {
      const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
      const isSensitive = (e) => !!e && (
        (e.tagName === "INPUT" && (e.type || "").toLowerCase() === "password") ||
        (/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) &&
          (e.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)))
      );
      let el = deepActive();
      // type with a ref: focus it cleanly inside this single injection (clicking only if not already focused),
      // even where the browser won't move focus into it (Firefox iframe focus quirk).
      const want = a.ref != null ? getRef(a.ref) : null;
      if (a.ref != null && !want) return { ok: false, error: `ref_${a.ref} not found on the page; call read_page or find again` };
      if (want && el !== want && !within(el, want)) {
        want.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const r = want.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const hit = deepAt(cx, cy);
        const t = hit && within(hit, want) ? hit : want;
        hoverTo(t, cx, cy);
        const pd = mouse("pointerdown", t, cx, cy, { button: 0, buttons: 1, detail: 1 });
        const md = pd ? mouse("mousedown", t, cx, cy, { button: 0, buttons: 1, detail: 1 }) : true;
        if (md) focusFor(t, cx, cy);
        mouse("pointerup", t, cx, cy, { button: 0, buttons: 0, detail: 1 });
        if (pd) mouse("mouseup", t, cx, cy, { button: 0, buttons: 0, detail: 1 });
        mouse("click", t, cx, cy, { button: 0, buttons: 0, detail: 1 });
        el = deepActive();
        if (el !== want && !within(el, want)) { want.focus({ preventScroll: true }); el = deepActive(); }
      }
      if (a.clear) {
        if (want && el !== want && !within(el, want) && isField(want)) {
          setNative(want, "");
          fireInput(want, "deleteContent");
        } else {
          const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test((navigator.platform || "") + " " + (navigator.userAgent || ""));
          press(isMac ? "meta+a" : "ctrl+a");
          press("Backspace");
        }
      }
      const targetEl = (want && el !== want && !within(el, want) && isField(want)) ? want : el;
      const secret = isSensitive(targetEl);
      if (want && el !== want && !within(el, want) && isField(want)) {
        const s = want.selectionStart ?? want.value.length, e = want.selectionEnd ?? want.value.length;
        try { want.setRangeText(a.text, s, e, "end"); } catch { setNative(want, want.value + a.text); }
        fireInput(want, "insertText", a.text);
        if (a.submit) { await new Promise((r) => setTimeout(r, 30)); press("Enter"); }
        return { ok: true, secret, notes: [...notes, "typed into the field directly: the browser kept focus elsewhere"] };
      }
      if (!el || el === document.body || el === document.documentElement) {
        return { ok: false, error: "Nothing is focused. Click a text field first." };
      }
      if (a.burst && !secret && a.text.length >= 2) {
        // Hybrid human-cadence burst: first character via key event to trigger native "typing...",
        // followed by 1-2 fast chunks (~160ms total) so typing indicators fire without adding lag.
        const first = [...a.text][0];
        const rest = a.text.slice(first.length);
        press(first);
        if (rest.length) {
          const mid = Math.ceil(rest.length / 2);
          await new Promise((r) => setTimeout(r, 70));
          if (!insertText(el, rest.slice(0, mid))) return { ok: false, error: `The focused element (${describe(el)}) doesn't accept text.` };
          if (rest.length > mid) {
            await new Promise((r) => setTimeout(r, 70));
            insertText(el, rest.slice(mid));
          }
        }
      } else if (!insertText(el, a.text)) {
        return { ok: false, error: `The focused element (${describe(el)}) doesn't accept text.` };
      }
      if (a.submit) { await new Promise((r) => setTimeout(r, 30)); press("Enter"); }
      return { ok: true, secret, notes };
    }
    if (action === "typing_pulse") {
      const SECRET_TOKENS = /^(current-password|new-password|one-time-code|cc-.+)$/i;
      const want = a.ref != null ? getRef(a.ref) : null;
      let el = deepActive();
      if (want && el !== want && !within(el, want)) { want.focus({ preventScroll: true }); el = deepActive(); }
      if (!el || el === document.body || el === document.documentElement) return { ok: false, skipped: "no_focus" };
      const sensitive = (el.tagName === "INPUT" && (el.type || "").toLowerCase() === "password") ||
        (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && (el.getAttribute("autocomplete") || "").trim().split(/\s+/).some((t) => SECRET_TOKENS.test(t)));
      if (sensitive) return { ok: false, skipped: "sensitive" };
      const cur = el.isContentEditable ? (el.textContent || "") : (el.value || "");
      if (cur.replace(/\u200B|\uFEFF/g, "").trim().length > 0) return { ok: false, skipped: "not_empty" };
      press("Space");
      await new Promise((r) => setTimeout(r, 45));
      press("Backspace");
      return { ok: true, notes };
    }
    if (action === "key") {
      for (let r = 0; r < (a.repeat || 1); r++) for (const c of a.combos) press(c);
      return { ok: true, notes };
    }
    return { ok: false, error: `Unknown dom action ${action}` };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// Runs in the page's main world. Returns the last expression, like CDP Runtime.evaluate.
export async function runUserCode(code) {
  try {
    let v;
    if (/\bawait\b/.test(code)) {
      const AsyncFn = (async () => {}).constructor;
      let fn;
      try { fn = new AsyncFn(`return (${code}\n)`); } catch { fn = new AsyncFn(code); }
      v = await fn();
    } else {
      v = (0, eval)(code);
      if (v && typeof v.then === "function") v = await v;
    }
    if (v === undefined) return { ok: true, undef: true };
    if (typeof Node !== "undefined" && v instanceof Node) return { ok: true, value: v.nodeName.toLowerCase() + (v.id ? "#" + v.id : "") };
    try { return { ok: true, value: JSON.parse(JSON.stringify(v)) }; } catch { return { ok: true, value: String(v) }; }
  } catch (e) {
    const msg = String(e?.stack || e);
    if (/unsafe-eval|Content Security Policy|call to eval|EvalError/i.test(msg)) {
      return { ok: false, error: "This page's Content Security Policy blocks running code with the dom driver. " + msg };
    }
    return { ok: false, error: msg };
  }
}

export function viewportInfo() {
  return { w: innerWidth, h: innerHeight, dpr: devicePixelRatio || 1, scrollY: Math.round(scrollY), height: document.documentElement.scrollHeight };
}

// upload: files ({ name, type, data: base64 }) into a file input, or dropped on a drop zone.
// Sites usually hide the real <input type=file> behind a button, so a ref to the button finds its input.
export function putFiles(ref, files, tmpToken) {
  const takeTmp = (tok) => {
    if (!tok) return null;
    const visit = (root) => {
      if (!root) return null;
      if (root.nodeType === 1) {
        if (root.getAttribute("data-remora-tmp") === tok) { root.removeAttribute("data-remora-tmp"); return root; }
        if (root.shadowRoot) { const hit = visit(root.shadowRoot); if (hit) return hit; }
      }
      for (let c = root.firstElementChild; c; c = c.nextElementSibling) { const hit = visit(c); if (hit) return hit; }
      return null;
    };
    return visit(document.documentElement);
  };
  const regEl = window[Symbol.for("remora.refs")]?.byId.get(String(ref))?.deref?.();
  const el = (regEl && regEl.isConnected ? regEl : null) || takeTmp(tmpToken);
  if (!el) return { ok: false, error: `ref ${ref} not found on the page; call read_page or find again` };
  const isFile = (e) => e && e.tagName === "INPUT" && e.type === "file";
  const labelled = el.control || el.closest("label")?.control;
  let input = isFile(el) ? el : el.querySelector?.("input[type=file]") || (isFile(labelled) ? labelled : null);
  if (!input && el.tagName !== "INPUT") {
    // Sites open a hidden (or not even attached) file input from a button by calling its click() or
    // showPicker(). Click the button with those hooked: the input it reaches for is the one.
    const proto = HTMLInputElement.prototype, click = proto.click, show = proto.showPicker;
    proto.click = function () { if (this.type === "file") { input = this; return; } return click.call(this); };
    if (show) proto.showPicker = function () { if (this.type === "file") { input = this; return; } return show.call(this); };
    try { el.click(); } catch {} finally { proto.click = click; if (show) proto.showPicker = show; }
  }
  for (let a = el.parentElement, i = 0; !input && a && i < 3; a = a.parentElement, i++) {
    const found = a.querySelectorAll("input[type=file]");
    if (found.length === 1) input = found[0];
  }
  const dt = new DataTransfer();
  for (const f of files) {
    const bin = atob(f.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.type, lastModified: Date.now() }));
  }
  if (input) {
    if (!input.multiple && files.length > 1) return { ok: false, error: "this file input takes one file" };
    if (input.disabled) return { ok: false, error: "the file input is disabled" };
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, how: input === el ? "into the file input" : "into its file input" };
  }
  // No file input: drop them, like dragging files from the desktop.
  const r = el.getBoundingClientRect();
  const at = { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  el.dispatchEvent(new DragEvent("dragenter", at));
  el.dispatchEvent(new DragEvent("dragover", at));
  el.dispatchEvent(new DragEvent("drop", at));
  return { ok: true, how: "dropped on it" };
}

// drag: where to press and release, and whether the source uses native HTML drag and drop
// (draggable elements: real mouse input starts a browser drag the page never sees as mouse moves).
export function dragPoints(fromRef, toRef, x, y) {
  const getRef = (id) => {
    const el = window[Symbol.for("remora.refs")]?.byId.get(String(id))?.deref?.();
    return el && el.isConnected ? el : null;
  };
  const src = getRef(fromRef);
  if (!src) return { ok: false, error: `ref ${fromRef} not found on the page; call read_page or find again` };
  src.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const center = (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  let to;
  if (toRef != null) {
    const dst = getRef(toRef);
    if (!dst) return { ok: false, error: `ref ${toRef} not found on the page; call read_page or find again` };
    to = center(dst);
  } else to = { x, y };
  const html5 = !!src.closest('[draggable="true"]');
  return { ok: true, from: center(src), to, html5 };
}

// Page-event drag: HTML5 drag events for draggable sources, pointer + mouse events otherwise.
export async function dragDom(fromRef, toRef, x, y, tmpFrom, tmpTo) {
  const takeTmp = (tok) => {
    if (!tok) return null;
    const visit = (root) => {
      if (!root) return null;
      if (root.nodeType === 1) {
        if (root.getAttribute("data-remora-tmp") === tok) { root.removeAttribute("data-remora-tmp"); return root; }
        if (root.shadowRoot) { const hit = visit(root.shadowRoot); if (hit) return hit; }
      }
      for (let c = root.firstElementChild; c; c = c.nextElementSibling) { const hit = visit(c); if (hit) return hit; }
      return null;
    };
    return visit(document.documentElement);
  };
  const getRef = (id, tok) => {
    const el = window[Symbol.for("remora.refs")]?.byId.get(String(id))?.deref?.();
    return (el && el.isConnected ? el : null) || takeTmp(tok);
  };
  const src = getRef(fromRef, tmpFrom);
  if (!src) return { ok: false, error: `ref ${fromRef} not found` };
  const center = (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  const a = center(src);
  const dst = toRef != null ? getRef(toRef, tmpTo) : null;
  if (toRef != null && !dst) return { ok: false, error: `ref ${toRef} not found` };
  const b = dst ? center(dst) : { x, y };
  const tick = () => new Promise((r) => setTimeout(r, 16));
  const under = (p) => document.elementFromPoint(p.x, p.y) || document.body;
  const steps = 12;
  const lerp = (i) => ({ x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps });

  const dragSrc = src.closest('[draggable="true"]');
  if (dragSrc) {
    const dt = new DataTransfer();
    const ev = (type, target, p) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: p.x, clientY: p.y }));
    ev("dragstart", dragSrc, a);
    let over = null;
    for (let i = 1; i <= steps; i++) {
      const p = lerp(i), t = dst && i === steps ? dst : under(p);
      ev("drag", dragSrc, p);
      if (t !== over) { if (over) ev("dragleave", over, p); ev("dragenter", t, p); over = t; }
      ev("dragover", t, p);
      await tick();
    }
    const target = dst || over;
    const accepted = !ev("drop", target, b); // a drop target calls preventDefault
    ev("dragend", dragSrc, b);
    return { ok: true, how: "HTML drag events", accepted };
  }
  const common = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
  const ptr = (type, target, p, buttons) => {
    target.dispatchEvent(new PointerEvent(type, { ...common, clientX: p.x, clientY: p.y, buttons, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    const mouse = { pointerdown: "mousedown", pointermove: "mousemove", pointerup: "mouseup" }[type];
    target.dispatchEvent(new MouseEvent(mouse, { ...common, clientX: p.x, clientY: p.y, buttons }));
  };
  ptr("pointerdown", src, a, 1);
  await tick();
  for (let i = 1; i <= steps; i++) { const p = lerp(i); ptr("pointermove", under(p), p, 1); await tick(); }
  ptr("pointerup", under(b), b, 0);
  return { ok: true, how: "pointer events" };
}
