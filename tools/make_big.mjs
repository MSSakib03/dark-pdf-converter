// Build a large test PDF by repeating a sample: node tools/make_big.mjs <in.pdf> <times> <out.pdf>
import * as mupdf from "mupdf";
import fs from "node:fs";
const [, , inPath, times, outPath] = process.argv;
const src = new mupdf.PDFDocument(fs.readFileSync(inPath));
const out = new mupdf.PDFDocument();
for (let t = 0; t < +times; t++) for (let i = 0; i < src.countPages(); i++) out.graftPage(-1, src, i);
fs.writeFileSync(outPath, out.saveToBuffer("garbage=compact,compress=yes").asUint8Array());
console.log(outPath, out.countPages(), "pages");
