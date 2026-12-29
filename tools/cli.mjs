// Command-line converter using the same engine as the web app (without text recognition).
import * as mupdf from "mupdf";
import * as fflate from "fflate";
import fs from "node:fs";
import path from "node:path";
import { convertFile } from "../src/engine/convert.js";
import { THEMES, DEFAULT_THEME_ID } from "../src/engine/themes.js";

const USAGE = `Usage: node tools/cli.mjs <input.pdf|docx|pptx|xlsx|epub|png|jpg|txt|md|html> <output> [themeId] [options]
  --password=...       password of the input PDF
  --out-password=...   password for the dark PDF
  --compress=balanced|small
  --brightness=N --contrast=N   -100..100      --photo-dim=N   30..100 (percent)
  --link=#RRGGBB       colour of links
  --light              make a dark PDF light again
  --save-memory  --keep-images  --keep-cover  --keep-covers
Text, Markdown and HTML files become a dark HTML page.`;
const flag = (n) => process.argv.includes("--" + n);
const value = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const [inPath, outPath, themeId = DEFAULT_THEME_ID] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!inPath || !outPath) { console.error(USAGE); process.exit(2); }
const t = THEMES.find((x) => x.id === themeId);
if (!t) { console.error("Unknown theme. Available: " + THEMES.map((x) => x.id).join(", ")); process.exit(2); }
const { bytes, report } = convertFile(mupdf, fflate, new Uint8Array(fs.readFileSync(inPath)), {
  theme: { bg: t.bg, text: t.text, link: value("link"), brightness: Number(value("brightness") ?? 0), contrast: Number(value("contrast") ?? 0) },
  password: value("password"), outputPassword: value("out-password"), compress: value("compress"),
  fileName: path.basename(inPath), direction: flag("light") ? "light" : "dark",
  photoDim: Number(value("photo-dim") ?? 100) / 100, saveMemory: flag("save-memory"),
  imageMode: flag("keep-images") ? "keep" : "smart", cover: flag("keep-covers") ? "keep-both" : flag("keep-cover") ? "keep-front" : "convert",
});
fs.writeFileSync(outPath, bytes);
console.log(JSON.stringify(report, (k, v) => (k === "pageReports" ? undefined : v)));
