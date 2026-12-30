// extension/reflex.js — Zero-LLM Deterministic Reflex Router & Speculative Pre-Action Parser.
// Handles pure browser commands in <80ms without waking an LLM, and kicks off instant navigation
// for composite tasks (e.g. "open youtube and play a video") while the warm AI agent loads.

const SITE_ALIASES = {
  youtube: { url: "https://www.youtube.com", label: "YouTube", search: (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}` },
  yt: { url: "https://www.youtube.com", label: "YouTube", search: (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}` },
  google: { url: "https://www.google.com", label: "Google", search: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
  gmail: { url: "https://mail.google.com", label: "Gmail" },
  github: { url: "https://github.com", label: "GitHub", search: (q) => `https://github.com/search?q=${encodeURIComponent(q)}` },
  reddit: { url: "https://www.reddit.com", label: "Reddit", search: (q) => `https://www.reddit.com/search/?q=${encodeURIComponent(q)}` },
  twitter: { url: "https://x.com", label: "X" },
  x: { url: "https://x.com", label: "X" },
  whatsapp: { url: "https://web.whatsapp.com", label: "WhatsApp Web" },
  discord: { url: "https://discord.com/app", label: "Discord" },
  chatgpt: { url: "https://chatgpt.com", label: "ChatGPT" },
  claude: { url: "https://claude.ai", label: "Claude" },
  amazon: { url: "https://www.amazon.com", label: "Amazon", search: (q) => `https://www.amazon.com/s?k=${encodeURIComponent(q)}` },
  netflix: { url: "https://www.netflix.com", label: "Netflix" },
  spotify: { url: "https://open.spotify.com", label: "Spotify" },
  twitch: { url: "https://www.twitch.tv", label: "Twitch" },
  wikipedia: { url: "https://en.wikipedia.org", label: "Wikipedia", search: (q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}` },
  tiktok: { url: "https://www.tiktok.com", label: "TikTok" },
  instagram: { url: "https://www.instagram.com", label: "Instagram" },
  linkedin: { url: "https://www.linkedin.com", label: "LinkedIn" },
  maps: { url: "https://maps.google.com", label: "Google Maps" },
  "google maps": { url: "https://maps.google.com", label: "Google Maps" },
  "google drive": { url: "https://drive.google.com", label: "Google Drive" },
  "google docs": { url: "https://docs.google.com", label: "Google Docs" },
  "hacker news": { url: "https://news.ycombinator.com", label: "Hacker News" },
  hn: { url: "https://news.ycombinator.com", label: "Hacker News" },
};

const NEGATION_RE = /\b(don'?t|do not|never|avoid|without|stop|cancel|instead of)\b/i;
const QUESTION_START_RE = /^(what|why|how|when|where|who|which|is|are|was|were|does|do|did|can you explain|could you explain|explain|tell me|summarize|summarise|audit|review|compare|analyze|analyse|extract|list)\b/i;
const DOMAIN_RE = /^(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+(?:\/[^\s,;]*)?)$/i;

export function resolveSiteOrUrl(raw) {
  const s = String(raw || "").trim().replace(/^[`"']|[`"'.!?,]+$/g, "");
  if (!s) return null;
  const low = s.toLowerCase();
  if (SITE_ALIASES[low]) return { ...SITE_ALIASES[low], alias: low };
  const m = s.match(DOMAIN_RE);
  if (m) {
    const url = /^https?:\/\//i.test(s) ? s : `https://${m[1]}`;
    try {
      const u = new URL(url);
      return { url: u.href, label: u.hostname.replace(/^www\./, ""), alias: null };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Classify a Side Panel user prompt into:
 *  - { tier: "instant", ... }    -> execute directly in extension (<80ms, 0 LLM tokens)
 *  - { tier: "pre_action", ... } -> open/navigate immediately (<100ms), then hand remaining task to warm LLM
 *  - null                        -> send directly to warm LLM
 */
export function parseReflex(rawPrompt) {
  const raw = String(rawPrompt || "").trim();
  if (!raw || raw.length > 320) return null;
  if (raw.includes("?")) return null;
  if (NEGATION_RE.test(raw)) return null;
  if (QUESTION_START_RE.test(raw)) return null;

  const clean = raw.replace(/\s+/g, " ").replace(/[.!]+$/, "").trim();
  const low = clean.toLowerCase();

  // ---- Tier 1: Zero-LLM pure tab / scroll / navigation commands ----
  if (/^(refresh|reload)(\s+(this|the|current))?(\s+(page|tab))?$/i.test(clean)) {
    return { tier: "instant", action: "reload", label: "Reloaded current tab" };
  }
  if (/^(go\s+)?back(\s+(one|a)\s+page)?$/i.test(clean)) {
    return { tier: "instant", action: "back", label: "Navigated back" };
  }
  if (/^(go\s+)?forward(\s+(one|a)\s+page)?$/i.test(clean)) {
    return { tier: "instant", action: "forward", label: "Navigated forward" };
  }
  if (/^(open\s+(a\s+)?)?new\s+tab$/i.test(clean)) {
    return { tier: "instant", action: "new_tab", label: "Opened new tab" };
  }
  if (/^close(\s+(this|the|current))?\s+tab$/i.test(clean)) {
    return { tier: "instant", action: "close_tab", label: "Closed current tab" };
  }
  const muteM = clean.match(/^(mute|unmute)(\s+(this|the|current))?\s+tab$/i);
  if (muteM) {
    const muted = muteM[1].toLowerCase() === "mute";
    return { tier: "instant", action: "mute_tab", muted, label: muted ? "Muted tab" : "Unmuted tab" };
  }
  const scrollM = clean.match(/^scroll\s+(up|down|to\s+the\s+top|to\s+top|top|to\s+the\s+bottom|to\s+bottom|bottom)$/i);
  if (scrollM) {
    const dirRaw = scrollM[1].toLowerCase();
    const direction = dirRaw.includes("top") ? "top" : dirRaw.includes("bottom") ? "bottom" : dirRaw;
    return { tier: "instant", action: "scroll", direction, label: `Scrolled ${direction}` };
  }

  const wantsNewTab = /\bnew\s+tab\b/i.test(clean);

  // ---- Pure Search: "search youtube for lo-fi beats" / "search lo-fi on google" ----
  const searchA = clean.match(/^(?:open\s+(?:a\s+)?new\s+tab\s*(?:and|,)?\s*)?(?:search|look\s+up)\s+(?:on\s+)?(youtube|yt|google|github|reddit|wikipedia|amazon)\s+(?:for\s+)?(.+)$/i);
  const searchB = !searchA && clean.match(/^(?:open\s+(?:a\s+)?new\s+tab\s*(?:and|,)?\s*)?(?:search|look\s+up)\s+(.+?)\s+on\s+(youtube|yt|google|github|reddit|wikipedia|amazon)$/i);
  if (searchA || searchB) {
    const siteKey = (searchA ? searchA[1] : searchB[2]).toLowerCase();
    const queryRaw = (searchA ? searchA[2] : searchB[1]).trim();
    const site = SITE_ALIASES[siteKey];
    // Split off follow-up actions like "and play the first one" / "and click ..."
    const followM = queryRaw.match(/^(.+?)\s+(?:and|then)\s+((?:play|click|open|watch|find|pick|select|read|summarize|show|grab|copy|compare)\b.+)$/i);
    if (site?.search) {
      if (followM) {
        const q = followM[1].trim();
        return {
          tier: "pre_action",
          action: "open_url",
          url: site.search(q),
          newTab: wantsNewTab,
          label: `Searched ${site.label} for "${q}"`,
          remainingPrompt: followM[2].trim(),
        };
      }
      return {
        tier: "instant",
        action: "open_url",
        url: site.search(queryRaw),
        newTab: wantsNewTab,
        label: `Searched ${site.label} for "${queryRaw}"`,
      };
    }
  }

  // ---- Pure Open/Navigate: "open youtube", "go to github.com in a new tab" ----
  const pureOpenM = clean.match(/^(?:open\s+(?:a\s+)?new\s+tab\s*(?:and|,)?\s*)?(?:open|go\s+to|navigate\s+to|visit|take\s+me\s+to|load)\s+(?:the\s+)?([^\s,]+(?:\s+(?:maps|drive|docs|news))?)(?:\s+in\s+(?:a\s+)?new\s+tab)?$/i);
  if (pureOpenM) {
    const target = resolveSiteOrUrl(pureOpenM[1]);
    if (target) {
      return {
        tier: "instant",
        action: "open_url",
        url: target.url,
        newTab: wantsNewTab,
        label: `Opened ${target.label}`,
      };
    }
  }

  // ---- Tier 2: Composite Speculative Pre-Action ----
  // Handles natural spoken/typed prompts like:
  //   "open a new tab and put my browser on it so i can see it go to youtube and play me a video from my recommended"
  //   "go to youtube and search for cats and play the first video"
  //   "open github and check my notifications"
  const navMatch = clean.match(/\b(?:open|go\s+to|navigate\s+to|visit|head\s+to)\s+(?:the\s+)?(https?:\/\/[^\s,]+|[a-z0-9-]+(?:\.[a-z]{2,})+(?:\/[^\s,]*)?|youtube|yt|google\s+maps|google\s+drive|google\s+docs|google|gmail|github|reddit|twitter|whatsapp|discord|chatgpt|claude|amazon|netflix|spotify|twitch|wikipedia|tiktok|instagram|linkedin|hacker\s+news)\b(?:\s*(?:,|and|then|so\s+i\s+can)\s*(.+))?$/i);
  if (navMatch) {
    const target = resolveSiteOrUrl(navMatch[1]);
    const tail = (navMatch[2] || "").trim();
    if (target) {
      if (!tail) {
        return {
          tier: "instant",
          action: "open_url",
          url: target.url,
          newTab: wantsNewTab,
          label: `Opened ${target.label}`,
        };
      }
      // Check if tail itself starts with "search for X and Y" on a searchable site
      if (target.search) {
        const subSearch = tail.match(/^search(?:\s+for)?\s+(.+?)(?:\s+(?:and|then)\s+((?:play|click|open|watch|find|pick|select|read|summarize|show)\b.+))?$/i);
        if (subSearch) {
          const q = subSearch[1].trim();
          const rest = (subSearch[2] || "").trim();
          if (!rest) {
            return {
              tier: "instant",
              action: "open_url",
              url: target.search(q),
              newTab: wantsNewTab,
              label: `Searched ${target.label} for "${q}"`,
            };
          }
          return {
            tier: "pre_action",
            action: "open_url",
            url: target.search(q),
            newTab: wantsNewTab,
            label: `Searched ${target.label} for "${q}"`,
            remainingPrompt: rest,
          };
        }
      }
      return {
        tier: "pre_action",
        action: "open_url",
        url: target.url,
        newTab: wantsNewTab,
        label: `Opened ${target.label}`,
        remainingPrompt: tail,
      };
    }
  }

  return null;
}
