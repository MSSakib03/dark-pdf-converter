// Benchmark: time and peak memory of one conversion. node tools/bench.mjs <in.pdf> [out.pdf]
import * as mupdf from "mupdf";
import fs from "node:fs";
import { convertPdf } from "../src/engine/pdf.js";
import { THEMES } from "../src/engine/themes.js";

const [, , inPath, outPath] = process.argv;
const input = new Uint8Array(fs.readFileSync(inPath));
let peak = process.memoryUsage().rss;
const t0 = Date.now();
const { bytes, report } = convertPdf(mupdf, input, {
  theme: { bg: THEMES[0].bg, text: THEMES[0].text },
  onProgress: () => { peak = Math.max(peak, process.memoryUsage().rss); },
});
peak = Math.max(peak, process.memoryUsage().rss);
if (outPath) fs.writeFileSync(outPath, bytes);
const s = (Date.now() - t0) / 1000;
console.log(`${inPath}: ${report.pages} pages, ${s.toFixed(1)} s (${((s / report.pages) * 1000).toFixed(0)} ms/page), ` +
  `${Math.round(input.length / 1048576)} -> ${Math.round(bytes.length / 1048576)} MB, peak RSS ${Math.round(peak / 1048576)} MB`);
