// Prints the /deck route to a PDF, one 1280 x 720 page per slide.
//
//   bun dev                                   # in one terminal
//   bun scripts/export-deck.mjs [out.pdf]     # in another
//
// playwright-core is not a dependency of the site (the deck is a side
// artefact, and nothing in CI needs a browser). Install it somewhere and point
// PLAYWRIGHT_CORE at it, and set CHROMIUM to a Chromium or Chrome binary:
//
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core/index.mjs \
//   CHROMIUM=$HOME/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome \
//   bun scripts/export-deck.mjs

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const url = process.env.DECK_URL ?? "http://localhost:3000/deck";
const out = process.argv[2] ?? "deck.pdf";

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto(url, { waitUntil: "networkidle" });
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(1500); // textures and fonts settle
await page.pdf({ path: out, width: "1280px", height: "720px", printBackground: true, preferCSSPageSize: true });
await browser.close();
console.log("wrote", out);
