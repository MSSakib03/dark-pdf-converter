// Does a conversion with helpers give the same file as one without?
// node tools/parallel-check.mjs <in.pdf> [helpers=3] [compress]
// The helpers run here one after another (no threads): this checks the result, not the speed.
import * as mupdf from "mupdf";
import fs from "node:fs";
import { convertPdf, convertPdfSteps } from "../src/engine/pdf.js";
import { THEMES } from "../src/engine/themes.js";

const [, , inPath, k = "3", compress] = process.argv;
const input = new Uint8Array(fs.readFileSync(inPath)), K = +k;
const options = { theme: { bg: THEMES[0].bg, text: THEMES[0].text }, ...(compress ? { compress } : {}) };
const run = (steps) => { for (;;) { const r = steps.next(); if (r.done) return r.value; } };

const plain = convertPdf(mupdf, input, options);
const n = plain.report.pages, entries = new Map();
let made = 0;
for (let h = 0; h < K; h++) {
  const pages = [...Array(n).keys()].filter((i) => i % K === h);
  // structuredClone: what crossing from one worker to another does to an entry
  run(convertPdfSteps(mupdf, input, { ...options, pages, collect: (key, e) => { made++; if (!entries.has(key)) entries.set(key, structuredClone(e)); } }));
}
let hits = 0;
const imageCache = { take(key) { const e = entries.get(key); if (e) hits++; return e; } };
const withHelpers = run(convertPdfSteps(mupdf, input, { ...options, imageCache }));
const a = plain.bytes, b = withHelpers.bytes;
let diff = a.length === b.length ? 0 : -1, first = -1;
if (!diff) for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { diff++; if (first < 0) first = i; }
// the only bytes that may differ are the random file ID at the very end
const same = diff >= 0 && (diff === 0 || a.length - first <= 80) && JSON.stringify(plain.report.pageReports) === JSON.stringify(withHelpers.report.pageReports);
console.log(`${same ? "SAME" : "DIFFERENT"}: ${n} pages, ${K} helpers prepared ${made} images (${entries.size} different), ${hits} taken; ${diff < 0 ? `length ${a.length} vs ${b.length}` : `${diff} differing bytes${diff ? `, first ${a.length - first} before the end` : ""}`}`);
process.exit(same ? 0 : 1);
