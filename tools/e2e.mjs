// End-to-end check of the built site in Chromium (run `npm run build && npx vite preview` first).
// Uses local samples (git-ignored). Usage: node tools/e2e.mjs [baseUrl] [outDir]
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(import.meta.url)("playwright"); // installed globally (not a project dependency)
import fs from "node:fs";
import path from "node:path";

const base = process.argv[2] ?? "http://localhost:4173/dark-pdf-converter/";
const outDir = process.argv[3] ?? "out/e2e";
fs.mkdirSync(outDir, { recursive: true });
const files = ["samples/ch9.pdf", "samples/handbook.pdf", "samples/ch9.docx"].filter((f) => fs.existsSync(f));

const browser = await chromium.launch();
const errors = [];
async function run(name, contextOpts) {
  const ctx = await browser.newContext({ ...contextOpts, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${name} console: ${m.text()}`); });
  await page.goto(base);
  await page.screenshot({ path: path.join(outDir, `${name}-empty.png`) });
  await page.setInputFiles('input[type="file"]', files);
  await page.getByRole("button", { name: /^Convert/ }).click();
  const t0 = Date.now();
  await page.getByRole("button", { name: "All converted" }).waitFor({ timeout: 180_000 });
  console.log(`${name}: converted ${files.length} files in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  // preview of the first file (before/after)
  await page.getByRole("button", { name: /Preview ch9.pdf/ }).click();
  await page.locator('img[alt="Converted page"]').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(outDir, `${name}-done.png`), fullPage: false });
  // downloads
  const dl = [];
  for (const btn of await page.getByRole("button", { name: "Download" }).all()) {
    const [d] = await Promise.all([page.waitForEvent("download"), btn.click()]);
    const p = path.join(outDir, `${name}-${d.suggestedFilename()}`);
    await d.saveAs(p);
    dl.push(`${d.suggestedFilename()} ${Math.round(fs.statSync(p).size / 1024)}KB`);
  }
  console.log(`${name}: downloads -> ${dl.join(", ")}`);

  // per-page override: keep page 1 unchanged, convert again, check the report
  await page.getByRole("button", { name: /Preview ch9.pdf/ }).click();
  await page.getByRole("radio", { name: "Keep", exact: true }).click();
  await page.getByText("Press Convert to apply").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /^Convert/ }).click();
  await page.getByRole("button", { name: "All converted" }).waitFor({ timeout: 120_000 });
  await page.getByText("Detected: kept (manual)").waitFor({ timeout: 30_000 });
  console.log(`${name}: per-page "Keep" applied`);

  // offline: once the service worker has cached the app, a reload without network must still work
  if (name === "desktop") {
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload(); // let the controlling service worker cache the page and its assets
    await page.waitForTimeout(1500);
    await ctx.setOffline(true);
    await page.reload();
    await page.getByText("Drop PDF or Word files here").waitFor({ timeout: 15_000 });
    await page.setInputFiles('input[type="file"]', ["samples/ch9.pdf"]);
    await page.getByRole("button", { name: /^Convert/ }).click();
    await page.getByRole("button", { name: "All converted" }).waitFor({ timeout: 120_000 });
    console.log(`${name}: offline reload + conversion OK`);
    await ctx.setOffline(false);
  }
  await ctx.close();
}
await run("desktop", { viewport: { width: 1366, height: 860 }, deviceScaleFactor: 1 });
await run("phone", { ...devices["iPhone 13"] });
await browser.close();
if (errors.length) { console.log("ERRORS:\n" + errors.join("\n")); process.exit(1); }
console.log("no page errors");
