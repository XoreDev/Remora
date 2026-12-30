#!/usr/bin/env node
// Tests Remora Turbo Speed (Zero-LLM Reflex Router, Speculative Pre-Action, Speed Tier Models,
// and Persistent Warm stream-json Worker reuse + measured Turn 1/2 latency).
// Usage: node server/test/turbo-speed.mjs
import assert from "node:assert/strict";
import { parseReflex, resolveSiteOrUrl } from "../../extension/reflex.js";
import { createAgentRunner, resolveModelForSpeed } from "../agent-runner.mjs";

let passed = 0;
function check(name, cond, detail = "") {
  if (!cond) {
    console.error(`FAIL  ${name}${detail ? ` - ${detail}` : ""}`);
    process.exitCode = 1;
    return;
  }
  passed++;
  console.log(`PASS  ${name}${detail ? ` - ${detail}` : ""}`);
}

// 1. Site & URL resolver
check("resolveSiteOrUrl youtube alias", resolveSiteOrUrl("YouTube")?.url === "https://www.youtube.com");
check("resolveSiteOrUrl bare domain", resolveSiteOrUrl("github.com/XoreDev/Remora")?.url === "https://github.com/XoreDev/Remora");
check("resolveSiteOrUrl rejects plain word", resolveSiteOrUrl("banana") === null);

// 2. Tier 1: Zero-LLM Instant Reflexes
{
  const r1 = parseReflex("open youtube");
  check("instant: open youtube", r1?.tier === "instant" && r1.action === "open_url" && r1.url === "https://www.youtube.com", JSON.stringify(r1));

  const r2 = parseReflex("open a new tab and go to github.com");
  check("instant: new tab github.com", r2?.tier === "instant" && r2.newTab === true && r2.url === "https://github.com/", JSON.stringify(r2));

  const r3 = parseReflex("refresh this page");
  check("instant: reload", r3?.tier === "instant" && r3.action === "reload");

  const r4 = parseReflex("go back");
  check("instant: back", r4?.tier === "instant" && r4.action === "back");

  const r5 = parseReflex("scroll down");
  check("instant: scroll down", r5?.tier === "instant" && r5.action === "scroll" && r5.direction === "down");

  const r6 = parseReflex("mute this tab");
  check("instant: mute tab", r6?.tier === "instant" && r6.action === "mute_tab" && r6.muted === true);

  const r7 = parseReflex("search youtube for lo-fi beats");
  check("instant: search youtube", r7?.tier === "instant" && r7.url === "https://www.youtube.com/results?search_query=lo-fi%20beats", JSON.stringify(r7));
}

// 3. Tier 2: Speculative Pre-Action on composite tasks
{
  const c1 = parseReflex("open a new tab and put my browser on it so i can see it go to youtube and play me a video from my recommended");
  check(
    "pre_action: exact user YouTube prompt",
    c1?.tier === "pre_action" && c1.newTab === true && c1.url === "https://www.youtube.com" && /play me a video/i.test(c1.remainingPrompt),
    JSON.stringify(c1),
  );

  const c2 = parseReflex("search youtube for cats and play the first video");
  check(
    "pre_action: search youtube + follow-up click",
    c2?.tier === "pre_action" && c2.url === "https://www.youtube.com/results?search_query=cats" && /play the first video/i.test(c2.remainingPrompt),
    JSON.stringify(c2),
  );

  const c3 = parseReflex("go to youtube and search for jazz and play the first one");
  check(
    "pre_action: go to youtube + search + play",
    c3?.tier === "pre_action" && c3.url === "https://www.youtube.com/results?search_query=jazz" && /play the first one/i.test(c3.remainingPrompt),
    JSON.stringify(c3),
  );
}

// 4. Safety Guards (negations, questions, general prompts must NOT trigger reflexes)
check("guard: negation rejected", parseReflex("don't open youtube") === null);
check("guard: question rejected", parseReflex("what is youtube?") === null);
check("guard: summarize rejected", parseReflex("summarize this page in 5 bullets") === null);
check("guard: how-to rejected", parseReflex("how do I open github in a new tab") === null);

// 5. Speed tier model resolution
check("speed model agy fast", resolveModelForSpeed("agy", "fast") === "gemini-4-hydrogen-low");
check("speed model agy balanced", resolveModelForSpeed("agy", "balanced") === "gemini-4-carbon-low");
check("speed model agy deep", resolveModelForSpeed("agy", "deep") === "gemini-4-neon-medium");
check("speed model claude fast", resolveModelForSpeed("claude", "fast") === "haiku");

// 6. Live Persistent Warm Worker E2E Benchmark (if agy is installed on this machine)
const runner = createAgentRunner();
const agents = await runner.detectAgents(true);
const hasAgy = agents.some((a) => a.id === "agy" && a.available);

if (hasAgy) {
  console.log("  (warming persistent agy fast worker with zero-PII ping...)");
  const tWarm0 = Date.now();
  await runner.warmupAgent({ agent: "agy", speed: "fast", primeCache: true });
  // Poll until ready + cacheWarm (max 35s)
  const warmDeadline = Date.now() + 35_000;
  while (Date.now() < warmDeadline) {
    const st = runner.getWarmStatus();
    if (st.state === "ready" && st.cacheWarm) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const warmMs = Date.now() - tWarm0;
  const stReady = runner.getWarmStatus();
  check("persistent agy worker reached ready + cacheWarm", stReady.state === "ready" && stReady.cacheWarm === true, `warmMs=${warmMs}ms pid=${stReady.pid}`);

  const t1 = Date.now();
  const r1 = await runner.run({ runId: "t1", agent: "agy", speed: "fast", prompt: "Reply with the single word ALPHA only." });
  const ms1 = Date.now() - t1;
  check("warm Turn 1 succeeded fast (<6s)", r1.ok === true && /ALPHA/i.test(r1.text) && ms1 < 6000, `wall=${ms1}ms pid=${r1.pid} text=${JSON.stringify(r1.text)}`);

  const t2 = Date.now();
  const r2 = await runner.run({ runId: "t2", agent: "agy", speed: "fast", prompt: "Reply with the single word BETA only." });
  const ms2 = Date.now() - t2;
  check("warm Turn 2 reused same PID & stayed fast (<6s)", r2.ok === true && /BETA/i.test(r2.text) && r2.pid === r1.pid && ms2 < 6000, `wall=${ms2}ms pid=${r2.pid} text=${JSON.stringify(r2.text)}`);

  runner.shutdown();
  check("shutdown cleaned warm worker", runner.getWarmStatus().state === "idle");
} else {
  console.log("  (skipping live agy warm worker benchmark: agy not installed)");
}

assert.equal(process.exitCode || 0, 0, "One or more turbo-speed checks failed");
console.log(`\nALL ${passed} TURBO SPEED TESTS PASSED`);
