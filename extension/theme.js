// Picks the popup theme before first paint (loaded in <head>), so there's no flash of the wrong colors.
// Order: ?theme= in the URL (previews), the user's choice in Settings, else the detected browser.
const THEMES = {
  operagx: "Opera GX", opera: "Opera", chrome: "Chrome", edge: "Edge", brave: "Brave",
  vivaldi: "Vivaldi", firefox: "Firefox", safari: "Safari", neutral: "Neutral",
};

// Vivaldi and Arc report themselves as plain Chromium to extensions, so they get "neutral".
function detectBrowserTheme() {
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand);
  const ua = navigator.userAgent;
  if (brands.includes("Opera GX")) return "operagx";
  if (brands.includes("Opera") || /OPR\//.test(ua)) return "opera";
  if (brands.includes("Microsoft Edge") || /Edg\//.test(ua)) return "edge";
  if (navigator.brave || brands.includes("Brave")) return "brave";
  if (brands.includes("Vivaldi") || /Vivaldi\//.test(ua)) return "vivaldi";
  if (brands.includes("Google Chrome")) return "chrome";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Safari\//.test(ua) && !/(Chrome|Chromium)\//.test(ua)) return "safari";
  return "neutral";
}

function applyTheme(choice) {
  const fromUrl = new URLSearchParams(location.search).get("theme");
  const pick = [fromUrl, choice].find((t) => t && THEMES[t]) || detectBrowserTheme();
  document.documentElement.dataset.theme = pick;
  return pick;
}

applyTheme(null);
// The saved choice arrives asynchronously; it only differs from detection if the user picked one.
(globalThis.browser ?? globalThis.chrome)?.storage?.local.get("theme").then((c) => applyTheme(c.theme)).catch(() => {});
