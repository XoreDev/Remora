#!/usr/bin/env node
// Renders extension/icons/remora.svg to the PNG sizes the browsers and stores use.
// The PNGs are committed, so this only runs when the SVG changes.
// Usage: $env:PLAYWRIGHT_CORE = "<playwright-core folder>"; node build/icons.mjs   (needs Playwright's WebKit)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "extension", "icons");
const PW = process.env.PLAYWRIGHT_CORE;
if (!PW || !fs.existsSync(path.join(PW, "index.mjs"))) { console.error("Set PLAYWRIGHT_CORE to the playwright-core folder"); process.exit(2); }
const { webkit } = await import(pathToFileURL(path.join(PW, "index.mjs")).href);

const svg = fs.readFileSync(path.join(dir, "remora.svg"), "utf8");
const browser = await webkit.launch();
try {
  for (const size of [16, 32, 48, 128]) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    await page.screenshot({ path: path.join(dir, `icon-${size}.png`), omitBackground: true });
    await page.close();
    console.log(`icons/icon-${size}.png`);
  }
  // A large preview of every size side by side, for checking legibility.
  const page = await browser.newPage({ viewport: { width: 520, height: 150 } });
  const img = (s) => `<img src="data:image/png;base64,${fs.readFileSync(path.join(dir, `icon-${s}.png`)).toString("base64")}" style="width:${s * (s < 48 ? 4 : s < 128 ? 2 : 1)}px;image-rendering:pixelated;margin:8px">`;
  await page.setContent(`<body style="margin:0;background:#f2f2f2;display:flex;align-items:center">${[16, 32, 48, 128].map(img).join("")}</body>`);
  await page.screenshot({ path: path.join(root, "docs", "icon-preview.png") });
} finally {
  await browser.close();
}
