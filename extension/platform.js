// Browser differences live here, so the rest of the extension is the same everywhere.

export const api = globalThis.browser ?? globalThis.chrome;

const ua = navigator.userAgent;
export const BROWSER =
  /Firefox\//.test(ua) ? "firefox" :
  /Safari\//.test(ua) && !/(Chrome|Chromium|Edg|OPR)\//.test(ua) ? "safari" :
  "chromium";

export const IS_MAC = /Mac|iPhone|iPad/i.test((navigator.platform || "") + " " + ua);

// Only Chromium browsers give extensions a debugger (CDP), which sends trusted input.
export const HAS_DEBUGGER = !!api.debugger?.attach;

const INTERNAL_URL = new RegExp(
  "^(chrome|opera|edge|brave|vivaldi|about|devtools|view-source|chrome-extension|opera-extension|" +
  "moz-extension|resource|safari-web-extension|safari-resource|favorites|bookmarks):",
);
const STORE_URL = /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|addons\.opera\.com|addons\.mozilla\.org|microsoftedge\.microsoft\.com\/addons)/;

export function assertScriptable(tab) {
  const url = tab.url || "";
  if (INTERNAL_URL.test(url) || STORE_URL.test(url)) {
    throw new Error(`Cannot control browser-internal page ${url}. Navigate to a normal web page first.`);
  }
}
