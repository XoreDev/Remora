// "Share only this tab" (the popup's read-only share of one tab), in a real browser. The harness provides
// harness.share(tabId, minutes) and harness.stopShare() (the popup's buttons or its message), harness.user.navigate
// (the person going somewhere in that tab), and the disconnect / reconnect / pause hooks the other suites use.
import { fileURLToPath } from "node:url";
import { check, call, textOf, tabOf, sleep, harness } from "./shared.mjs";
const SOME_FILE = fileURLToPath(import.meta.url); // a real file, so upload gets past the bridge to the extension's gate

export async function shareSuite(hub, webPort, label) {
  const D = `[${label}]`;
  const raw = async (name, args = {}) => { const r = await hub.callTool({ name, arguments: args }); return { text: textOf(r), isError: !!r.isError }; };
  const site = `http://127.0.0.1:${webPort}`;
  const shared = tabOf(await call(hub, "tabs", { action: "create", url: `${site}/mixed` })).tabId;
  const other = tabOf(await call(hub, "tabs", { action: "create", url: `${site}/counter` })).tabId;
  try {
    const before = textOf(await call(hub, "read_page", { tabId: other }));
    const otherRef = before.match(/\[(\d+)\] button "Count"/)?.[1];
    const note = await harness.share(shared, 15);
    check(`share: the popup says only this tab, read-only, until when ${D}`, /Sharing only .*read-only, until \d\d:\d\d/.test(note || ""), note);
    check(`share: the toolbar badge shows TAB ${D}`, (await harness.badge()) === "TAB");
    const st = JSON.parse(textOf(await call(hub, "status")));
    check(`share: status tells the agent what it may do ${D}`, st.sharing?.tabId === shared && /Only reads of that tab work/.test(st.sharingHelp || ""), JSON.stringify(st.sharing));

    // Reads of the shared tab work; a call without a tabId goes to it, not to the tab in front.
    const page = await raw("read_page", { tabId: shared, scope: "page" });
    check(`share: read_page of the shared tab works ${D}`, !page.isError && /Mixed/.test(page.text), page.text.slice(0, 200));
    check(`share: an iframe from another site is left out, the same-site one stays ${D}`,
      /1 iframe\(s\) from other sites left out/.test(page.text) && (page.text.match(/button "Inner button"/g) || []).length === 1, page.text);
    const noTab = await raw("get_page_text", {});
    check(`share: a call without tabId reads the shared tab ${D}`, !noTab.isError && /Mixed page/.test(noTab.text), noTab.text.slice(0, 120));
    for (const [name, args] of [["find", { tabId: shared, query: "Inner" }], ["screenshot", { tabId: shared, focus: false }], ["wait", { tabId: shared, text: "Mixed page", timeout: 2 }]]) {
      const r = await raw(name, args);
      // A screenshot needs the tab on screen; a refusal for that reason is the old rule, not the share's.
      check(`share: ${name} of the shared tab isn't refused by the share ${D}`, !/isn't allowed: the user shares|isn't shared/.test(r.text), r.text.slice(0, 160));
    }
    const list = textOf(await call(hub, "tabs", { action: "list" }));
    check(`share: tabs list shows only the shared tab ${D}`, /^1 tabs/.test(list) && new RegExp(`^[* ]${shared} `, "m").test(list) && !new RegExp(`^[* ]${other} `, "m").test(list), list);

    // Every other tab, and every tool that changes something, is refused: also inside a batch.
    for (const [name, args] of [["read_page", { tabId: other }], ["get_page_text", { tabId: other }], ["screenshot", { tabId: other }], ["click", { tabId: other, ref: otherRef }]]) {
      const r = await raw(name, args);
      check(`share: ${name} on another tab is refused ${D}`, r.isError && (/Tab \d+ isn't shared/.test(r.text) || /isn't allowed: the user shares only tab/.test(r.text)), r.text);
    }
    const mutating = [["click", { ref: 1 }], ["hover", { ref: 1 }], ["type", { text: "x" }], ["key", { keys: "Enter" }], ["scroll", { direction: "down" }],
      ["form_input", { ref: 1, value: "x" }], ["drag", { ref: 1, to: 2 }], ["upload", { ref: 1, paths: [SOME_FILE] }], ["javascript", { code: "1" }],
      ["navigate", { url: `${site}/two` }], ["tabs", { action: "create", url: `${site}/two` }], ["tabs", { action: "close", tabId: other }],
      ["tabs", { action: "select", tabId: other }], ["tabs", { action: "close_mine" }], ["screenshot", { focus: true }]];
    for (const [name, args] of mutating) {
      const r = await raw(name, { tabId: shared, ...args });
      check(`share: ${name}${args.action ? " " + args.action : ""}${args.focus ? " focus" : ""} on the shared tab is refused ${D}`,
        r.isError && /isn't allowed: the user shares only tab/.test(r.text), r.text);
    }
    const b = await raw("batch", { steps: [{ tool: "read_page", args: { tabId: shared } }, { tool: "click", args: { tabId: shared, ref: 1 } }, { tool: "read_page", args: { tabId: shared } }] });
    check(`share: in a batch, the read runs, the click is refused and the rest isn't run ${D}`,
      b.isError && /^1\. /.test(b.text) && /2\. click failed: .*isn't allowed/.test(b.text) && /step 3 not run/.test(b.text), b.text.slice(-300));
    const stillThere = textOf(await call(hub, "find", { tabId: shared, query: "Mixed" }));
    check(`share: the refusals changed nothing (the other tab still open) ${D}`, /Mixed/.test(stillThere));

    // A reconnect can't widen it.
    await harness.user.disconnect();
    await harness.user.reconnect();
    const after = await raw("read_page", { tabId: other });
    check(`share: after Disconnect and Connect, other tabs are still refused ${D}`, after.isError && /isn't shared/.test(after.text), after.text);

    // Going to another site in that tab ends it, and ending never widens: Remora pauses, with the reason.
    await harness.user.navigate(shared, `http://localhost:${webPort}/two`);
    await sleep(800);
    const gone = await raw("get_page_text", { tabId: shared });
    check(`share: the tab going to another site ends it; Remora pauses instead of widening ${D}`,
      gone.isError && /Paused by the user/.test(gone.text), gone.text);
    const st2 = JSON.parse(textOf(await call(hub, "status")));
    check(`share: status shows no share, and paused ${D}`, !st2.sharing && st2.paused === true, JSON.stringify({ sharing: st2.sharing, paused: st2.paused }));
    const why = await harness.pause(true); // already paused: reads the note without pressing anything
    check(`share: the popup says why it ended ${D}`, /ended: the tab went to localhost/.test(why || ""), why);

    // Sharing again from the pause, then Stop: paused again (still not wider). Resume gives all tabs back.
    await harness.user.navigate(shared, `${site}/mixed`);
    await sleep(500);
    await harness.share(shared, 5);
    const r1 = await raw("read_page", { tabId: shared });
    check(`share: sharing again works from a pause ${D}`, !r1.isError, r1.text.slice(0, 120));
    await harness.stopShare();
    const r2 = await raw("read_page", { tabId: shared });
    check(`share: Stop sharing pauses (never wider) ${D}`, r2.isError && /Paused by the user/.test(r2.text), r2.text);
    await harness.pause(false);
    const r3 = await raw("read_page", { tabId: other });
    check(`share: Resume gives every tab back ${D}`, !r3.isError, r3.text.slice(0, 120));
  } finally {
    await harness.stopShare().catch(() => {});
    await harness.pause(false).catch(() => {});
    for (const t of [shared, other]) await call(hub, "tabs", { action: "close", tabId: t }).catch(() => {});
  }
}
