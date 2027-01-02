// Engine smoke test that needs no private sample files (run in CI on every pull request):
// builds small PDFs and a DOCX in memory, converts them and checks the result by rendering.
//   node tools/smoke.mjs
import * as mupdf from "mupdf";
import * as fflate from "fflate";
import { convertPdf, convertPdfSteps } from "../src/engine/pdf.js";
import { convertDocx } from "../src/engine/docx.js";
import { convertFile } from "../src/engine/convert.js";
import { addTextLayers } from "../src/engine/ocr.js";
import { adjustTheme, contrast, hexToRgb } from "../src/engine/color.js";
import { THEMES } from "../src/engine/themes.js";
import { mergeToPdf } from "../src/engine/merge.js";
import { classify, transform, buildLut } from "../src/engine/images.js";
import { createMapper } from "../src/engine/color.js";

const word = THEMES.find((t) => t.id === "word"), theme = { bg: word.bg, text: word.text };
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? "  " + detail : ""}`); if (!ok) failed++; };
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** A PDF with one page per content stream (pages 300 x 300 pt). */
function makePdf(pages) {
  const doc = new mupdf.PDFDocument();
  for (const { content, resources } of pages) {
    const res = resources ? resources(doc) : doc.newDictionary();
    if (!res.get("Font").isDictionary()) {
      const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
      const fonts = doc.newDictionary(); fonts.put("F1", font); res.put("Font", fonts);
    }
    doc.insertPage(-1, doc.addPage([0, 0, 300, 300], 0, res, content));
  }
  return doc.saveToBuffer("compress=yes").asUint8Array().slice();
}
function pixel(bytes, page, x, y) {
  const d = mupdf.Document.openDocument(bytes, "application/pdf");
  const pix = d.loadPage(page).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  const p = pix.getPixels(), i = (Math.round(300 - y) * pix.getWidth() + Math.round(x)) * 3; // PDF y is bottom-up
  return [p[i], p[i + 1], p[i + 2]];
}
const run = (bytes, opts = {}) => convertPdf(mupdf, bytes, { theme, ...opts });

// 1. digital page: black text, a light-grey box, and a near-white gradient over the whole page drawn
//    with sh (unconverted, it would leave the page light)
{
  const input = makePdf([{
    content: "0.9 g 20 200 260 60 re f BT /F1 40 Tf 0 g 30 120 Td (Hello) Tj ET /Sh1 sh",
    resources: (doc) => {
      const fn = doc.newDictionary(); fn.put("FunctionType", 2); fn.put("N", 1);
      const c0 = doc.newArray(); [1, 1, 1].forEach((v) => c0.push(v)); fn.put("C0", c0);
      const c1 = doc.newArray(); [0.95, 0.95, 0.95].forEach((v) => c1.push(v)); fn.put("C1", c1);
      const dom = doc.newArray(); [0, 1].forEach((v) => dom.push(v)); fn.put("Domain", dom);
      const sh = doc.newDictionary(); sh.put("ShadingType", 2); sh.put("ColorSpace", doc.newName("DeviceRGB"));
      const co = doc.newArray(); [0, 0, 300, 0].forEach((v) => co.push(v)); sh.put("Coords", co); sh.put("Function", fn);
      const r = doc.newDictionary(); const shd = doc.newDictionary(); shd.put("Sh1", doc.addObject(sh)); r.put("Shading", shd);
      return r;
    },
  }]);
  const out = run(input);
  check("digital page is dark", luma(pixel(out.bytes, 0, 10, 290)) < 60, JSON.stringify(pixel(out.bytes, 0, 10, 290)));
  check("grey box stays darker than text", luma(pixel(out.bytes, 0, 25, 205)) < 120);
  check("report: digital", out.report.pageReports[0].type === "digital");
  check("text is still text", mupdf.Document.openDocument(out.bytes, "application/pdf").loadPage(0).toStructuredText().asText().includes("Hello"));
  check("sh gradient remapped", (out.report.stats.shadingsRemapped ?? 0) === 1);
}

// 1b. white text on a dark table header keeps its colour (the dark header is kept as designed)
{
  const input = makePdf([{ content: "0.12 0.22 0.39 rg 20 200 260 40 re f BT /F1 20 Tf 1 g 30 212 Td (Header) Tj ET" }]);
  const page = mupdf.Document.openDocument(run(input).bytes, "application/pdf").loadPage(0);
  let col = null;
  page.toStructuredText().walk({ onChar(c, o, f, s, q, color) { col ??= color; } });
  check("white text on a dark header stays white", !!col && Math.min(...col) > 0.97, JSON.stringify(col));
}

// 2. scanned page: a full-page greyish image with dark marks, and an invisible OCR text layer
{
  const w = 300, h = 300, px = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { const x = i % w, y = (i / w) | 0; const ink = y > 140 && y < 160 && x > 40 && x < 260; px.set(ink ? [30, 30, 30] : [228, 226, 215], i * 3); }
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  pix.getPixels().set(px);
  const input = makePdf([{
    content: "q 300 0 0 300 0 0 cm /Im1 Do Q BT 3 Tr /F1 12 Tf 40 150 Td (ocr text) Tj ET",
    resources: (doc) => { const r = doc.newDictionary(); const xo = doc.newDictionary(); xo.put("Im1", doc.addImage(new mupdf.Image(pix))); r.put("XObject", xo); return r; },
  }]);
  const out = run(input);
  check("searchable scan detected as scanned", out.report.pageReports[0].type === "scanned", out.report.pageReports[0].type);
  check("scanned paper is dark", luma(pixel(out.bytes, 0, 10, 10)) < 60, JSON.stringify(pixel(out.bytes, 0, 10, 10)));
}

// 3. page modes, cover option, cancellation
{
  const page = { content: "BT /F1 20 Tf 0 g 30 150 Td (Page) Tj ET" };
  const input = makePdf([page, page, page]);
  const out = run(input, { cover: "keep-both", pageModes: { 2: "invert" } });
  check("cover option", out.report.pageReports.map((p) => p.type).join() === "kept (cover),inverted (manual),kept (cover)", out.report.pageReports.map((p) => p.type).join());
  let threw = null;
  try { run(input, { shouldCancel: () => true }); } catch (e) { threw = e.code; }
  check("cancel", threw === "cancelled");
}

// 3b. two pages share one resources dictionary (common in generated PDFs): keeping the first page
//     must not change its image, while the second page's copy of the image is converted
{
  const w = 100, h = 100, pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  const px = pix.getPixels();
  for (let i = 0; i < w * h; i++) { const y = (i / w) | 0; px.fill(y > 45 && y < 55 ? 0 : 255, i * 3, i * 3 + 3); }
  const doc = new mupdf.PDFDocument();
  const res = doc.newDictionary(), xo = doc.newDictionary();
  xo.put("Im1", doc.addImage(new mupdf.Image(pix))); res.put("XObject", xo);
  const shared = doc.addObject(res);
  for (let k = 0; k < 2; k++) doc.insertPage(-1, doc.addPage([0, 0, 300, 300], 0, shared, "q 200 0 0 200 50 50 cm /Im1 Do Q"));
  const out = run(doc.saveToBuffer("compress=yes").asUint8Array().slice(), { cover: "keep-front" });
  check("kept page keeps a shared image", luma(pixel(out.bytes, 0, 60, 60)) > 240, JSON.stringify(pixel(out.bytes, 0, 60, 60)));
  check("converted page converts the shared image", luma(pixel(out.bytes, 1, 60, 60)) < 60, JSON.stringify(pixel(out.bytes, 1, 60, 60)));
}

// 3c. annotations: a typed comment must not stay black, a white box must not stay white, a highlight
//     (Multiply blend) must stay visible, and the page that is kept keeps its annotations
{
  const doc = mupdf.Document.openDocument(makePdf([{ content: "BT /F1 20 Tf 0 g 30 250 Td (Marked) Tj ET" }]), "application/pdf");
  const page = doc.loadPage(0);
  const hl = page.createAnnotation("Highlight"); hl.setColor([1, 1, 0]); hl.setQuadPoints([[28, 25, 120, 25, 28, 55, 120, 55]]); hl.update();
  const ft = page.createAnnotation("FreeText"); ft.setRect([30, 140, 250, 190]); ft.setContents("Comment"); ft.setDefaultAppearance("Helv", 14, [0, 0, 0]); ft.update();
  const sq = page.createAnnotation("Square"); sq.setRect([200, 220, 280, 280]); sq.setColor([1, 0, 0]); sq.setInteriorColor([1, 1, 1]); sq.update();
  const input = doc.saveToBuffer("compress=yes").asUint8Array().slice();
  const out = run(input);
  // brightest pixel inside the comment box: its text
  const pix = mupdf.Document.openDocument(out.bytes, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  let brightest = 0;
  for (let y = 300 - 190; y < 300 - 140; y++) for (let x = 30; x < 250; x++) { const i = (y * pix.getWidth() + x) * 3; brightest = Math.max(brightest, luma([...pix.getPixels().subarray(i, i + 3)])); }
  check("comment text is light", brightest > 200, String(Math.round(brightest)));
  check("white annotation box is dark", luma(pixel(out.bytes, 0, 240, 50)) < 80, JSON.stringify(pixel(out.bytes, 0, 240, 50)));
  const band = luma(pixel(out.bytes, 0, 115, 260));
  check("highlight stays visible", band > 60 && band < 180, JSON.stringify(pixel(out.bytes, 0, 115, 260)));
  const kept = run(input, { cover: "keep-front" });
  check("kept page keeps its annotations", luma(pixel(kept.bytes, 0, 240, 50)) > 240);
}

// 4. DOCX: page colour, default text colour in schema order, w14 text fill
{
  const enc = new TextEncoder(), dec = new TextDecoder();
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"';
  const files = {
    "[Content_Types].xml": enc.encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    "word/document.xml": enc.encode(`<w:document ${W}><w:background w:color="FFFFFF"/><w:body><w:p><w:r><w:rPr><w14:textFill><w14:solidFill><w14:srgbClr w14:val="000000"/></w14:solidFill></w14:textFill></w:rPr><w:t>x</w:t></w:r></w:p></w:body></w:document>`),
    "word/styles.xml": enc.encode(`<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`),
  };
  const out = convertDocx(mupdf, fflate, fflate.zipSync(files), { theme });
  const got = fflate.unzipSync(out.bytes);
  const doc = dec.decode(got["word/document.xml"]), styles = dec.decode(got["word/styles.xml"]);
  check("docx page colour replaced", !doc.includes('<w:background w:color="FFFFFF"'), doc.match(/<w:background[^>]*>/)?.[0]);
  check("docx default colour after rFonts", /<w:rFonts[^>]*\/><w:color /.test(styles), styles.match(/<w:rPr>.*<\/w:rPr>/)?.[0]);
  check("docx w14 text fill mapped", !doc.includes('w14:val="000000"'));
}

// 4b. DOCX tables: white text on a dark header cell stays white on the kept fill; black text on a
//     light cell turns light while the cell turns dark
{
  const enc = new TextEncoder(), dec = new TextDecoder();
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const cell = (fill, color, text) => `<w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/></w:tcPr><w:p><w:r><w:rPr><w:color w:val="${color}"/></w:rPr><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  const files = {
    "word/document.xml": enc.encode(`<w:document ${W}><w:body><w:tbl><w:tr>${cell("1F3864", "FFFFFF", "Head")}${cell("D9E2F3", "000000", "Body")}</w:tr></w:tbl></w:body></w:document>`),
  };
  const doc = dec.decode(fflate.unzipSync(convertDocx(mupdf, fflate, fflate.zipSync(files), { theme }).bytes)["word/document.xml"]);
  check("docx dark header keeps fill and white text", /w:fill="1F3864"\/><\/w:tcPr><w:p><w:r><w:rPr><w:color w:val="FFFFFF"/.test(doc), doc.match(/<w:tc>.*?Head/)?.[0]);
  const body = /w:fill="([0-9A-F]{6})"\/><\/w:tcPr><w:p><w:r><w:rPr><w:color w:val="([0-9A-F]{6})"\/><\/w:rPr><w:t>Body/.exec(doc);
  check("docx light cell turns dark with light text", !!body && parseInt(body[1].slice(0, 2), 16) < 90 && parseInt(body[2].slice(0, 2), 16) > 200, body?.slice(1).join(" "));
}

// ---- regressions found in the fourth audit ----
const arr = (doc, v) => { const a = doc.newArray(); v.forEach((x) => a.push(x)); return a; };
const dict = (doc, o) => { const d = doc.newDictionary(); for (const k in o) d.put(k, o[k]); return d; };
const nm = (doc, s) => doc.newName(s);
const res = (o) => (doc) => { const d = doc.newDictionary(); for (const k in o) d.put(k, dict(doc, o[k](doc))); return d; };
/** Image from a pixel function: 3 values (RGB) or a number (grey). */
function image(w, h, fn) {
  const rgb = Array.isArray(fn(0, 0));
  const pix = new mupdf.Pixmap(rgb ? mupdf.ColorSpace.DeviceRGB : mupdf.ColorSpace.DeviceGray, [0, 0, w, h], false), px = pix.getPixels();
  for (let k = 0; k < w * h; k++) { const v = fn(k % w, (k / w) | 0); if (rgb) px.set(v, k * 3); else px[k] = v; }
  return new mupdf.Image(pix);
}
const formX = (doc, content, extra = {}) => {
  const fonts = dict(doc, { F1: doc.addSimpleFont(new mupdf.Font("Helvetica-Bold")) });
  return doc.addStream(content, dict(doc, { Type: nm(doc, "XObject"), Subtype: nm(doc, "Form"), BBox: arr(doc, [0, 0, 300, 300]), Resources: dict(doc, { Font: fonts }), ...extra }));
};
/** [darkest, brightest] luminance (0..255) inside a box of a page. */
function range(bytes, page, x0, y0, x1, y1) {
  const pix = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(page).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  const p = pix.getPixels(), w = pix.getWidth(); let lo = 255, hi = 0;
  for (let y = 300 - y1; y < 300 - y0; y++) for (let x = x0; x < x1; x++) { const i = (y * w + x) * 3, v = luma([p[i], p[i + 1], p[i + 2]]); lo = Math.min(lo, v); hi = Math.max(hi, v); }
  return [Math.round(lo), Math.round(hi)];
}
const readable = ([lo, hi]) => lo < 80 && hi > 180;
const contrastOf = ([lo, hi]) => { const l = (v) => ((v / 255) ** 2.2) + 0.05; return l(hi) / l(lo); };
const say = JSON.stringify;

{
  const out = run(makePdf([{ content: "/X Do", resources: res({ XObject: (d) => ({ X: formX(d, "BT /F1 40 Tf 30 150 Td (Form) Tj ET") }) }) }])).bytes;
  const r = range(out, 0, 20, 140, 280, 190);
  check("form text without a colour is light", readable(r), say(r));
}
{ // a template drawn on every page (one shared form with a dark banner)
  const input = makePdf([{ content: "/X Do BT /F1 30 Tf 1 g 30 240 Td (Header) Tj ET", resources: res({ XObject: (d) => ({ X: formX(d, "0.1 0.15 0.35 rg 0 220 300 60 re f") }) }) }]);
  const doc = new mupdf.PDFDocument(input);
  const p0 = doc.findPage(0), copy = doc.newDictionary();
  p0.forEach((v, k) => copy.put(k, v));
  doc.insertPage(-1, doc.addObject(copy));
  const out = run(doc.saveToBuffer("").asUint8Array().slice()).bytes;
  const r = [0, 1].map((i) => range(out, i, 20, 230, 200, 270)[1]);
  check("white text on a repeated template stays white on every page", r.every((v) => v > 245), say(r));
}
{ // the form draws itself (damaged file)
  const input = makePdf([{ content: "/X Do BT /F1 30 Tf 30 100 Td (After) Tj ET", resources: res({ XObject: (d) => {
    const x = formX(d, "/X Do 0 0 10 10 re f"); x.get("Resources").put("XObject", dict(d, { X: x })); return { X: x };
  } }) }]);
  const out = run(input);
  check("self-referencing form does not hang", out.report.pageReports[0].type === "digital" && readable(range(out.bytes, 0, 20, 90, 200, 130)));
}
{
  const grid = (x, y) => (x % 40 < 5 || y % 40 < 5 ? 255 : 0);
  const withMask = (key) => res({ XObject: (d) => {
    const im = d.addImage(image(200, 200, () => [0, 0, 0]));
    if (key === "SMask") im.put("SMask", d.addImage(image(200, 200, grid)));
    else { const bits = new Uint8Array(25 * 200); for (let y = 0; y < 200; y++) for (let x = 0; x < 200; x++) if (!grid(x, y)) bits[y * 25 + (x >> 3)] |= 128 >> (x & 7);
      im.put("Mask", d.addStream(bits, dict(d, { Type: nm(d, "XObject"), Subtype: nm(d, "Image"), Width: 200, Height: 200, BitsPerComponent: 1, ImageMask: true }))); }
    return { I: im };
  } });
  for (const key of ["SMask", "Mask"]) {
    const r = range(run(makePdf([{ content: "q 200 0 0 200 50 50 cm /I Do Q", resources: withMask(key) }])).bytes, 0, 60, 60, 240, 240);
    check(`black line art on a transparent ground (${key}) turns light`, readable(r), say(r));
  }
  const key = res({ XObject: (d) => { const im = d.addImage(image(200, 200, (x, y) => (grid(x, y) ? [0, 0, 0] : [255, 0, 255]))); im.put("Mask", arr(d, [255, 255, 0, 0, 255, 255])); return { I: im }; } });
  const r = range(run(makePdf([{ content: "q 200 0 0 200 50 50 cm /I Do Q", resources: key }])).bytes, 0, 60, 60, 240, 240);
  check("colour-key transparency is kept and its line art turns light", readable(r), say(r));
  const shadow = res({ XObject: (d) => { const im = d.addImage(image(200, 200, () => [0, 0, 0])); im.put("SMask", d.addImage(image(200, 200, (x, y) => Math.max(0, 120 - Math.hypot(x - 100, y - 100))))); return { I: im }; } });
  check("a drop shadow does not become a glow", range(run(makePdf([{ content: "q 200 0 0 200 50 50 cm /I Do Q", resources: shadow }])).bytes, 0, 60, 60, 240, 240)[1] < 60);
}
{ // layered (MRC) scan: paper image + dark ink image through a mask
  const out = run(makePdf([{ content: "q 300 0 0 300 0 0 cm /B Do /G Do Q", resources: res({ XObject: (d) => {
    const ink = d.addImage(image(300, 300, () => [25, 20, 20]));
    ink.put("SMask", d.addImage(image(300, 300, (x, y) => (x > 40 && x < 260 && y > 40 && y % 30 < 8 && x % 12 < 6 ? 255 : 0))));
    return { B: d.addImage(image(300, 300, () => [225, 215, 190])), G: ink };
  } }) }]));
  const r = range(out.bytes, 0, 40, 40, 260, 250);
  check("layered scan keeps its text", out.report.pageReports[0].type === "scanned" && readable(r) && luma(pixel(out.bytes, 0, 5, 5)) < 60, say(r));
}
{ // one bad image, a missing content part and a missing page size must not fail the document
  const input = makePdf([{ content: "q 100 0 0 100 0 0 cm /I Do Q BT /F1 30 Tf 30 240 Td (Still) Tj ET", resources: res({ XObject: (d) => ({ I: d.addStream("garbage", dict(d, { Type: nm(d, "XObject"), Subtype: nm(d, "Image"), Width: 9, Height: 9, BitsPerComponent: 8, ColorSpace: nm(d, "NoSuchCS") })) }) }) }]);
  const doc = new mupdf.PDFDocument(input), p = doc.findPage(0);
  p.put("Contents", arr(doc, [p.get("Contents"), doc.newNull()]));
  const out = run(doc.saveToBuffer("").asUint8Array().slice());
  check("damaged image is skipped with a warning", readable(range(out.bytes, 0, 20, 230, 200, 270)) && out.report.warnings.some((w) => w.includes("damaged image")));
}
{ // a shared image: each page gets the version of its own mode
  const input = makePdf([{ content: "q 280 0 0 280 10 10 cm /I Do Q", resources: res({ XObject: (d) => ({ I: d.addImage(image(300, 300, (x, y) => (x < 60 || y < 60 || x > 240 || y > 240 ? [255, 255, 255] : [(x * 37 + y * 91) % 200, (x * 53) % 180, 120]))) }) }) }]);
  const doc = new mupdf.PDFDocument(input), p0 = doc.findPage(0), copy = doc.newDictionary();
  p0.put("Resources", doc.addObject(p0.get("Resources")));
  p0.forEach((v, k) => copy.put(k, v));
  doc.insertPage(-1, doc.addObject(copy));
  const both = doc.saveToBuffer("").asUint8Array().slice();
  const a = pixel(run(both).bytes, 0, 150, 150), b = pixel(run(both, { pageModes: { 2: "invert" } }).bytes, 0, 150, 150);
  check("Invert on one page does not change another", say(a) === say(b), `${say(a)} ${say(b)}`);
}
{ // tiling patterns: coloured (white/grey cell) and uncoloured (black, set with scn)
  const tile = (d, paint, c) => d.addStream(c, dict(d, { Type: nm(d, "Pattern"), PatternType: 1, PaintType: paint, TilingType: 1, BBox: arr(d, [0, 0, 20, 20]), XStep: 20, YStep: 20, Resources: d.newDictionary() }));
  const out = run(makePdf([{ content: "/Pattern cs /P1 scn 0 150 300 150 re f /C cs 0 0 0 /P2 scn 0 0 300 150 re f", resources: res({
    Pattern: (d) => ({ P1: tile(d, 1, "1 g 0 0 20 20 re f 0.8 g 0 0 10 10 re f"), P2: tile(d, 2, "0 0 10 10 re f") }),
    ColorSpace: (d) => ({ C: arr(d, [nm(d, "Pattern"), nm(d, "DeviceRGB")]) }),
  }) }])).bytes;
  check("white tiling pattern turns dark", range(out, 0, 10, 160, 290, 290)[1] < 120);
  check("uncoloured tiling pattern keeps its colour", readable(range(out, 0, 10, 10, 290, 140)));
}
{ // spot colours through their tint transform: exponential, sampled and PostScript functions
  const spot = (fn) => run(makePdf([{ content: "/S cs 1 scn 50 100 200 100 re f", resources: res({ ColorSpace: (d) => ({ S: arr(d, [nm(d, "Separation"), nm(d, "Red"), nm(d, "DeviceCMYK"), fn(d)]) }) }) }]));
  const dom = (d) => ({ Domain: arr(d, [0, 1]), Range: arr(d, [0, 1, 0, 1, 0, 1, 0, 1]) });
  for (const [name, fn] of Object.entries({
    exponential: (d) => dict(d, { FunctionType: 2, N: 1, ...dom(d), C0: arr(d, [0, 0, 0, 0]), C1: arr(d, [0, 1, 1, 0]) }),
    sampled: (d) => d.addStream(new Uint8Array([0, 0, 0, 0, 0, 255, 255, 0]), dict(d, { FunctionType: 0, Size: arr(d, [2]), BitsPerSample: 8, ...dom(d) })),
    PostScript: (d) => d.addStream("{ dup 0 exch 0.5 0.5 add mul dup 0 exch 3 -1 roll pop 3 1 roll pop pop 0 1 1 0 }", dict(d, { FunctionType: 4, ...dom(d) })),
  })) { const out = spot(fn), [r, g] = pixel(out.bytes, 0, 150, 150); check(`red spot colour stays red (${name})`, name === "PostScript" ? out.report.pageReports[0].type === "digital" : r > 150 && g < 120, say([r, g])); }
  const ps = spot((d) => d.addStream("{ dup 0 exch 0 exch 0 mul 4 2 roll exch 3 1 roll }", dict(d, { FunctionType: 4, ...dom(d) })));
  check("PostScript tint transform is evaluated", !ps.report.stats.approxColor);
}
{
  const out = run(makePdf([{ content: "BT /F1 40 Tf 0 g 30 140 Td (Under) Tj ET q /M gs 0.9 g 0 100 300 100 re f Q", resources: res({ ExtGState: (d) => ({ M: dict(d, { BM: nm(d, "Multiply") }) }) }) }])).bytes;
  const r = range(out, 0, 20, 130, 200, 180);
  check("text under a Multiply tint stays readable", contrastOf(r) > 4.5, say(r));
}
check("white inline image turns dark", luma(pixel(run(makePdf([{ content: "q 200 0 0 200 50 50 cm BI /W 2 /H 2 /BPC 8 /CS /G /F /AHx ID FFFFFFFF> EI Q" }])).bytes, 0, 150, 150)) < 60);
{ // DOCX: white text in a dark shape, transparent line-art PNG
  const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 200, 200], true), p = pm.getPixels().fill(0);
  for (let i = 0; i < 40000; i++) p[i * 4 + 3] = i % 40 < 5 ? 255 : 0;
  const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', enc = (s) => new TextEncoder().encode(s);
  const xml = `<w:document ${w}><w:body><wps:wsp><wps:spPr><a:solidFill><a:srgbClr val="1F3864"/></a:solidFill></wps:spPr><wps:txbx><w:p><w:r><w:rPr><w:color w:val="FFFFFF"/></w:rPr><w:t>Hi</w:t></w:r></w:p></wps:txbx></wps:wsp></w:body></w:document>`;
  const files = fflate.unzipSync(convertDocx(mupdf, fflate, fflate.zipSync({ "word/document.xml": enc(xml), "word/settings.xml": enc(`<w:settings ${w}><w:zoom w:percent="100"/></w:settings>`), "word/media/a.png": pm.asPNG().slice() }), { theme }).bytes);
  const s = new TextDecoder().decode(files["word/document.xml"]);
  check("docx dark shape with white text stays as designed", s.includes('srgbClr val="1F3864"') && s.includes('w:color w:val="FFFFFF"') && !s.includes("keep-"));
  const qp = new mupdf.Image(files["word/media/a.png"]).toPixmap(), q = qp.getPixels().slice(); qp.destroy();
  check("docx transparent line art turns light", q[0] > 200 && q[3] === 255 && q[20 * 4 + 3] === 0, say([...q.slice(0, 4)]));
}

// ---- 5th round: text position, Type3, gradients of every type, output options, other formats ----
{ // a string that follows another one on the same line is judged by what is under itself
  const out = run(makePdf([{ content: "0.1 0.1 0.3 rg 150 100 150 60 re f BT /F1 20 Tf 0 g 10 120 Td (Black text) Tj 1 g (     White) Tj ET" }])).bytes;
  const r = range(out, 0, 170, 110, 290, 150);
  check("white text later on a line keeps its dark box", r[1] > 240 && r[0] < 60, say(r));
}
{ // Type3 glyphs with a colour of their own (d0)
  const out = run(makePdf([{ content: "BT /T3 100 Tf 0 g 50 100 Td (a) Tj ET", resources: res({ Font: (d) => ({ T3: dict(d, {
    Type: nm(d, "Font"), Subtype: nm(d, "Type3"), FontBBox: arr(d, [0, 0, 1000, 1000]), FontMatrix: arr(d, [0.001, 0, 0, 0.001, 0, 0]), FirstChar: 97, LastChar: 97, Widths: arr(d, [1000]), Resources: d.newDictionary(),
    Encoding: dict(d, { Type: nm(d, "Encoding"), Differences: arr(d, [97, nm(d, "sq")]) }), CharProcs: dict(d, { sq: d.addStream("1000 0 d0 0 g 0 0 1000 1000 re f", {}) }),
  }) }) }) }])).bytes;
  check("black Type3 glyph turns light", luma(pixel(out, 0, 100, 150)) > 150, say(pixel(out, 0, 100, 150)));
}
{ // white gradients: sampled function, function-based, and a mesh with vertex colours
  const box = (sh) => pixel(run(makePdf([{ content: "/S sh", resources: res({ Shading: (d) => ({ S: sh(d) }) }) }])).bytes, 0, 150, 150);
  const white = (d, domain, size) => d.addStream(new Uint8Array(size.reduce((a, b) => a * b) * 3).fill(255), dict(d, { FunctionType: 0, BitsPerSample: 8, Domain: arr(d, domain), Range: arr(d, [0, 1, 0, 1, 0, 1]), Size: arr(d, size) }));
  const rgb = (d, o) => dict(d, { ColorSpace: nm(d, "DeviceRGB"), ...o });
  const vertex = (x, y) => [0, x >> 8, x & 255, y >> 8, y & 255, 255, 255, 255], M = 65535;
  const mesh = (d) => d.addStream(new Uint8Array([[0, 0], [M, 0], [0, M], [M, 0], [0, M], [M, M]].flatMap(([x, y]) => vertex(x, y))), rgb(d, { ShadingType: 4, BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, Decode: arr(d, [0, 300, 0, 300, 0, 1, 0, 1, 0, 1]) }));
  for (const [name, sh] of Object.entries({
    sampled: (d) => rgb(d, { ShadingType: 2, Coords: arr(d, [0, 0, 300, 0]), Function: white(d, [0, 1], [4]) }),
    "function-based": (d) => rgb(d, { ShadingType: 1, Domain: arr(d, [0, 300, 0, 300]), Function: white(d, [0, 300, 0, 300], [2, 2]) }),
    mesh,
  })) { const p = box(sh); check(`white gradient turns dark (${name})`, luma(p) < 60, say(p)); }
}
{ // very dense page: the time must not grow with the square of the number of objects
  let c = "";
  for (let i = 0; i < 20000; i++) { const x = (i % 140) * 2, y = ((i / 140) | 0) * 2; c += `0.9 g ${x} ${y} 1.5 1.5 re f BT /F1 2 Tf ${i % 3 ? 0 : 1} g ${x} ${y} Td (a) Tj ET `; }
  const ms = run(makePdf([{ content: c }])).report.ms;
  check("dense page (40,000 objects) in reasonable time", ms < 20000, `${ms} ms`);
}
{ // photo plate: the photos (one with a sky as light as the paper, slightly turned) are kept, the paper around them turns dark
  const W = 1200, H = 1500, noise = (() => { let s = 7; return () => ((s = (s * 16807) % 2147483647) % 7) - 3; })();
  const scan = (paint) => {
    const px = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const n = noise() / 2; px.set(paint(x, y).map((v) => Math.max(0, Math.min(255, v + n))), (y * W + x) * 3); }
    const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false); pm.getPixels().set(px);
    const jpg = pm.asJPEG(92).slice();
    const out = run(makePdf([{ content: "q 300 0 0 300 0 0 cm /I Do Q", resources: (d) => { const r = d.newDictionary(), x = d.newDictionary(); x.put("I", d.addImage(new mupdf.Image(jpg))); r.put("XObject", x); return r; } }]));
    return (x, y) => luma(pixel(out.bytes, 0, Math.round((x / W) * 300), Math.round(300 - (y / H) * 300)));
  };
  const plate = scan((x, y) => {
    const dots = 14 * Math.sin(x * 1.3) * Math.sin(y * 1.3), top = 60 + x * 0.02;
    let v = 232;
    if (x < 900 && y > top && y < top + 560) v = (y < top + 250 ? 222 : 110 + 40 * Math.sin(x / 40)) + dots;
    else if (x > 300 && y > 850) v = 120 + 50 * Math.sin(x / 60) * Math.cos(y / 50) + dots;
    else if (y > 720 && y < 745 && x > 400 && x < 800 && (x >> 3) % 3) v = 40;
    return [v, v, v];
  });
  const sky = plate(450, 200), ground = plate(450, 520), second = plate(800, 1200), paper = [plate(1100, 300), plate(150, 1200), plate(600, 790)];
  check("photo plate: photos kept, paper dark", sky > 150 && ground > 60 && second > 60 && Math.max(...paper) < 60, [sky, ground, second, ...paper].map(Math.round).join(" "));
  const cover = scan((x, y) => (x < 250 && y > 300 && y < 600 ? [235, 235, 235] : Math.abs(x - 650) + Math.abs(y - 900) < 420 ? Array(3).fill(130 + 60 * Math.sin(x / 9) * Math.sin(y / 9)) : [150, 215, 170]));
  check("coloured cover with a white label is kept", cover(1000, 200) > 130 && cover(100, 450) > 130 && cover(100, 1400) > 130, [cover(1000, 200), cover(100, 450), cover(100, 1400)].map(Math.round).join(" "));
}
{ // a pale photo on a scanned text page stays a photo, the text around it is converted
  const W = 900, H = 900, px = new Uint8Array(W * H * 3);
  let seed = 7;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    seed = (seed * 16807) % 2147483647;
    const photo = x > 250 && x < 650 && y > 300 && y < 650, ink = !photo && y % 24 < 9 && x > 60 && x < 840 && (x >> 2) % 3 === 0;
    const v = (photo ? 0.72 + 0.12 * Math.sin(x / 50) + 0.08 * Math.cos(y / 40) : ink ? 0.2 : 1), n = (seed % 7) - 3;
    px.set([232 * v + n, 226 * v + n, 208 * v + n], (y * W + x) * 3);
  }
  const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false); pm.getPixels().set(px);
  const jpg = pm.asJPEG(92).slice();
  const input = makePdf([{ content: "q 300 0 0 300 0 0 cm /I Do Q", resources: (d) => { const r = d.newDictionary(), x = d.newDictionary(); x.put("I", d.addImage(new mupdf.Image(jpg))); r.put("XObject", x); return r; } }]);
  const out = run(input), at = (x, y) => luma(pixel(out.bytes, 0, x, y));
  check("pale photo on a scanned page is kept", at(150, 150) > 110 && at(10, 290) < 60, `${at(150, 150) | 0} ${at(10, 290) | 0} ${out.report.pageReports[0].type}`);
  const small = run(input, { compress: "small" }).bytes.length;
  check("compression makes the file smaller", small < out.bytes.length * 0.7, `${out.bytes.length} -> ${small}`);
  check("memory saver converts the page", luma(pixel(run(input, { saveMemory: true }).bytes, 0, 10, 290)) < 60);

  // output password, and searchable text from an OCR layer (here a PDF with invisible text)
  const locked = run(input, { outputPassword: "pass word", findUnsearchable: true });
  const layer = makePdf([{ content: "BT 3 Tr /F1 20 Tf 30 200 Td (Recognised words) Tj ET" }]);
  const merged = addTextLayers(mupdf, locked.bytes, [{ page: 1, pdf: layer }], { outputPassword: "pass word" });
  const d = new mupdf.PDFDocument(merged);
  check("output PDF needs its password", d.needsPassword() && !d.authenticatePassword("wrong") && !!d.authenticatePassword("pass word"));
  const hit = d.loadPage(0).search("Recognised")[0]?.[0];
  check("OCR text is searchable at its place", locked.report.unsearchable[0] === 1 && !!hit && Math.abs(hit[0] - 30) < 3 && hit[1] > 70 && hit[5] < 110, say(hit ?? []));
  check("OCR text is invisible", say(pixel(merged === null ? null : run(input).bytes, 0, 10, 290)) === say((() => { const p = d.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false), a = p.getPixels(), i = (10 * p.getWidth() + 10) * 3; return [a[i], a[i + 1], a[i + 2]]; })()));
}
{ // sliders, link colour, one page only
  const a = adjustTheme({ ...theme, brightness: -100, contrast: -100 });
  check("sliders never make text unreadable", contrast(hexToRgb(a.text), hexToRgb(a.bg)) >= 4.5);
  const doc = new mupdf.PDFDocument(makePdf([{ content: "BT /F1 40 Tf 0 0 1 rg 30 120 Td (Link) Tj ET" }]));
  doc.loadPage(0).createLink([30, 140, 120, 190], "https://example.com");
  const input = doc.saveToBuffer("").asUint8Array().slice();
  let col = null;
  mupdf.Document.openDocument(run(input, { theme: { ...theme, link: "#00FF88" } }).bytes, "application/pdf").loadPage(0).toStructuredText().walk({ onChar(c, o, f, s, q, color) { col ??= color; } });
  check("links get the chosen colour", !!col && col[1] > 0.9 && col[0] < 0.1, JSON.stringify(col));
  const one = run(input, { only: 0, onPage: (d2, i) => d2.loadPage(i).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false).getPixels()[0] });
  check("live preview converts a single page", one.result < 60 && one.pages === 1);
}
{ // other formats
  const enc = (s) => new TextEncoder().encode(s), txt = (z, n) => new TextDecoder().decode(fflate.unzipSync(z)[n]);
  const conv = (files) => convertFile(mupdf, fflate, fflate.zipSync(files), { theme });
  const sp = (fill, color) => `<p:sp><p:spPr><a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:rPr><a:t>x</a:t></a:r></a:p></p:txBody></p:sp>`;
  const pptx = conv({ "ppt/presentation.xml": enc("<p/>"), "ppt/slides/slide1.xml": enc(`<p:sld>${sp("1F3864", "FFFFFF")}${sp("DDEBF7", "000000")}</p:sld>`) });
  const slide = txt(pptx.bytes, "ppt/slides/slide1.xml"), [, , pale, onPale] = [...slide.matchAll(/srgbClr val="(\w{6})"/g)].map((m) => "#" + m[1]);
  check("pptx: dark shape kept, pale shape turned dark", pptx.kind === "pptx" && slide.includes("1F3864") && slide.includes("FFFFFF") && contrast(hexToRgb(pale), hexToRgb("#FFFFFF")) > 5 && contrast(hexToRgb(pale), hexToRgb(onPale)) >= 4.5, `${pale} ${onPale}`);
  const xlsx = conv({ "xl/workbook.xml": enc("<w/>"), "xl/styles.xml": enc('<styleSheet><fonts count="1"><font><sz val="11"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>') });
  const st = txt(xlsx.bytes, "xl/styles.xml");
  check("xlsx: cells without a fill get the dark background", xlsx.kind === "xlsx" && /<xf[^>]*fillId="2"/.test(st) && st.includes('fgColor rgb="FF262626"') && st.includes('color rgb="FFF6F6F6"'));
  const epub = conv({ mimetype: enc("application/epub+zip"), "META-INF/container.xml": enc("<c/>"), "a.xhtml": enc('<html><head><title>t</title></head><body><p style="color:red">black</p></body></html>'), "s.css": enc("p{color:#000;background:white url(red.png)}") });
  const page = txt(epub.bytes, "a.xhtml"), css = txt(epub.bytes, "s.css");
  check("epub: colours in pages and style sheets change, words do not", epub.kind === "epub" && page.includes(">black<") && !page.includes("color:red") && css.includes("url(red.png)") && !css.includes("#000") && !css.includes("white"), css);
  check("epub: mimetype stays first and uncompressed", new TextDecoder().decode(epub.bytes.slice(30, 58)) === "mimetypeapplication/epub+zip");
  const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 200, 200], false), p = pm.getPixels();
  for (let i = 0; i < 40000; i++) p.fill(i % 200 > 40 && i % 200 < 60 ? 0 : 255, i * 3, i * 3 + 3);
  const png = convertFile(mupdf, fflate, pm.asPNG().slice(), { theme }), q = new mupdf.Image(png.bytes).toPixmap().getPixels();
  check("png picture of a drawing turns dark", png.kind === "png" && q[0] < 60 && q[50 * 3] > 200);
}
{ // pages that share one resources dictionary: a kept page still finds its original image
  const pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 100, 100], false); pm.getPixels().fill(255);
  const doc = new mupdf.PDFDocument(), img = doc.addImage(new mupdf.Image(pm)), x = doc.newDictionary(), r = doc.newDictionary();
  x.put("I", img); r.put("XObject", x);
  const shared = doc.addObject(r);
  for (let k = 0; k < 2; k++) doc.insertPage(-1, doc.addPage([0, 0, 300, 300], 0, shared, "q 200 0 0 200 50 50 cm /I Do Q"));
  const input = doc.saveToBuffer("").asUint8Array().slice();
  const count = (b) => { const d = new mupdf.PDFDocument(b); let n = 0; for (let k = 1; k < d.countObjects(); k++) if (d.newIndirect(k).isStream() && d.newIndirect(k).get("Subtype").toString() === "/Image") n++; return n; };
  const both = run(input), mixed = run(input, { pageModes: { 2: "keep" } });
  check("kept page keeps its image, converted page gets the dark one", luma(pixel(mixed.bytes, 0, 150, 150)) < 60 && luma(pixel(mixed.bytes, 1, 150, 150)) > 240 && count(mixed.bytes) === 2);
  check("originals that no page draws are not saved", luma(pixel(both.bytes, 1, 150, 150)) < 60 && count(both.bytes) === 1, `${count(both.bytes)} image(s)`);
}

// ---- from real textbooks: letters as outlines, CMYK, photographs with a bright sky ----
{
  // an "I" with curved corners, w x h at (x, y): a letter converted to outlines
  const glyph = (x, y, w = 12, h = 24) => `${x} ${y} m ${x} ${y} ${x + w} ${y} ${x + w} ${y} c ${x + w} ${y + h} l ${x + w} ${y + h} ${x} ${y + h} ${x} ${y + h} c ${x} ${y} l h f `;
  const one = (content) => run(makePdf([{ content }])).bytes;
  const col = (b, x, y) => pixel(b, 0, x, y).map((v) => v / 255);
  let b = one(`0.77 0.09 0.12 rg ${glyph(100, 100)}`);
  check("dark red outlined letter is readable", contrast(col(b, 106, 112), col(b, 50, 50)) > 4.4, contrast(col(b, 106, 112), col(b, 50, 50)).toFixed(1));
  b = one(`0.05 0.42 0.6 rg 20 90 260 50 re f 1 g ${glyph(100, 100)}`);
  check("white outlined letter stays white on its blue banner", Math.min(...col(b, 106, 112)) > 0.97 && contrast(col(b, 106, 112), col(b, 30, 100)) > 4, say(pixel(b, 0, 30, 100)));
  b = one(`0.8 0.9 1 rg ${glyph(100, 100)}`);
  check("pale ornament stays discreet", contrast(col(b, 106, 112), col(b, 50, 50)) < 2.5);
  // the bounding box of the triangle contains the letter, the triangle does not
  b = one(`0.1 0.35 0.2 rg 0 0 m 300 0 l 300 300 l h f 0 g ${glyph(60, 200)}`);
  check("letter next to (not on) a dark shape turns light", luma(pixel(b, 0, 66, 212)) > 180, say(pixel(b, 0, 66, 212)));
  b = one("0.75 0 1 0 k 50 50 200 200 re f");
  check("CMYK green is not neon", pixel(b, 0, 150, 150)[2] > 25 && pixel(b, 0, 150, 150)[1] < 215, say(pixel(b, 0, 150, 150)));
}
{
  const picture = (at) => {
    const W = 400, H = 300, pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false), p = pm.getPixels();
    let seed = 5;
    for (let i = 0; i < W * H; i++) { seed = (seed * 16807) % 2147483647; p.set(at(i % W, (i / W) | 0, seed % 40), i * 3); }
    const jpg = pm.asJPEG(92).slice();
    return makePdf([{ content: "BT /F1 12 Tf 20 280 Td (Text) Tj ET q 200 0 0 150 50 50 cm /I Do Q", resources: (d) => { const r = d.newDictionary(), x = d.newDictionary(); x.put("I", d.addImage(new mupdf.Image(jpg))); r.put("XObject", x); return r; } }]);
  };
  const ground = (x, y, n) => [70 + n + (x % 50), 110 + n + (y % 40), 40 + n];
  const sky = run(picture((x, y, n) => (y < 120 ? [250, 251, 252] : ground(x, y, n)))).bytes;
  check("bright sky of a photo stays bright", luma(pixel(sky, 0, 150, 185)) > 240);
  const cut = run(picture((x, y, n) => (Math.hypot(x - 200, y - 150) > 110 ? [255, 255, 255] : ground(x, y, n)))).bytes;
  check("white around a cut-out object turns dark, the object stays", luma(pixel(cut, 0, 60, 190)) < 60 && pixel(cut, 0, 150, 125)[1] > 90, say([...pixel(cut, 0, 60, 190), ...pixel(cut, 0, 150, 125)]));
}
{
  // flattened pages from design software: a paragraph is one path, or one pixel clipped to the letters
  const letter = (x, y) => `${x} ${y} m ${x} ${y} ${x + 4} ${y} ${x + 4} ${y} c ${x + 4} ${y + 12} l ${x + 4} ${y + 12} ${x} ${y + 12} ${x} ${y + 12} c ${x} ${y} l h `;
  let para = "";
  for (let row = 0; row < 12; row++) for (let k = 0; k < 20; k++) para += letter(30 + k * 12, 40 + row * 20);
  const at = (b) => pixel(b, 0, 32, 46);
  let b = run(makePdf([{ content: "0.1 g " + para + "f" }])).bytes;
  check("a whole paragraph drawn as one path is readable", luma(at(b)) > 180, say(at(b)));
  const dot = (rgb) => (d) => { const r = d.newDictionary(), x = d.newDictionary(), pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false); pm.getPixels().set(rgb); x.put("I", d.addImage(new mupdf.Image(pm))); r.put("XObject", x); return r; };
  b = run(makePdf([{ content: `q ${para} W n 260 0 0 260 20 30 cm /I Do Q`, resources: dot([36, 31, 31]) }])).bytes;
  check("one black pixel clipped to letters is readable text", luma(at(b)) > 180, say(at(b)));
  b = run(makePdf([{ content: "q 200 0 0 200 50 50 cm /I Do Q", resources: dot([255, 255, 255]) }])).bytes;
  check("one white pixel stretched to a panel turns dark", luma(pixel(b, 0, 150, 150)) < 60, say(pixel(b, 0, 150, 150)));
  // label on a photo: a white disc with a black letter
  b = run(makePdf([{ content: "0.2 0.4 0.3 rg 20 20 260 260 re f 1 g 100 114 m 100 122 107 128 114 128 c 122 128 128 122 128 114 c 128 107 122 100 114 100 c 107 100 100 107 100 114 c h f 0 g BT /F1 14 Tf 110 109 Td (a) Tj ET" }])).bytes;
  check("white disc becomes a dark label", luma(pixel(b, 0, 104, 114)) < 110, say(pixel(b, 0, 104, 114)));
}
{
  const res = (d) => { const r = d.newDictionary(), x = d.newDictionary(), pm = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false); pm.getPixels().set([17, 18, 18]); x.put("I", d.addImage(new mupdf.Image(pm))); r.put("XObject", x); return r; };
  const b = run(makePdf([{ content: "q 100 0 0 60 50 50 cm /I Do Q", resources: res }])).bytes;
  check("dark tile of a picture stays dark", luma(pixel(b, 0, 100, 80)) < 60, say(pixel(b, 0, 100, 80)));
}
{
  const b = run(makePdf([{ content: "0.07 0.07 0.2 rg 20 20 260 200 re f 1 G 6 w 50 100 m 250 100 l S 1 g BT /F1 14 Tf 60 150 Td (white) Tj ET" }])).bytes;
  check("white line on a dark picture stays white", luma(pixel(b, 0, 150, 100)) > 230, say(pixel(b, 0, 150, 100)));
}

// black text on a marker that keeps its bright colour stays black (it was turned into a mid grey)
{
  const b = run(makePdf([{ content: "1 1 0 rg 20 130 260 60 re f BT /F1 40 Tf 0 g 30 145 Td (IIII) Tj ET" }])).bytes;
  const pix = mupdf.Document.openDocument(b, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  let darkest = 255;
  for (let y = 300 - 185; y < 300 - 135; y++) for (let x = 25; x < 120; x++) { const i = (y * pix.getWidth() + x) * 3; darkest = Math.min(darkest, luma([...pix.getPixels().subarray(i, i + 3)])); }
  check("black text on a yellow marker stays black", darkest < 30 && luma(pixel(b, 0, 250, 160)) > 150, String(Math.round(darkest)));
}
// a typed comment that has no appearance stream: the viewer draws it from /C and /DA
{
  const doc = new mupdf.PDFDocument(makePdf([{ content: "BT /F1 20 Tf 0 g 30 250 Td (Page) Tj ET" }]));
  const a = doc.newDictionary(), put = (k, arr) => { const x = doc.newArray(); arr.forEach((v) => x.push(v)); a.put(k, x); };
  a.put("Type", doc.newName("Annot")); a.put("Subtype", doc.newName("FreeText")); put("Rect", [30, 100, 250, 160]); put("C", [1, 1, 1]);
  a.put("Contents", doc.newString("Note")); a.put("DA", doc.newString("0 g /Helv 14 Tf"));
  const list = doc.newArray(); list.push(doc.addObject(a)); doc.findPage(0).put("Annots", list);
  const out = new mupdf.PDFDocument(run(doc.saveToBuffer("").asUint8Array().slice()).bytes), c = out.findPage(0).get("Annots").get(0).get("C");
  check("comment box without an appearance turns dark", c.isArray() && c.get(0).asNumber() < 0.4, c.toString());
}
// DOCX: a black highlight with white text stays as it is, a coloured underline is readable, and a file
// without settings and styles gets both (page colour shown, plain text light)
{
  const enc = new TextEncoder(), dec = new TextDecoder(), W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const files = {
    "[Content_Types].xml": enc.encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
    "word/document.xml": enc.encode(`<w:document ${W}><w:body><w:p><w:r><w:rPr><w:color w:val="FFFFFF"/><w:highlight w:val="black"/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:u w:val="single" w:color="000000"/></w:rPr><w:t>b</w:t></w:r></w:p></w:body></w:document>`),
  };
  const got = fflate.unzipSync(convertDocx(mupdf, fflate, fflate.zipSync(files), { theme }).bytes), doc = dec.decode(got["word/document.xml"]);
  check("docx black highlight with white text is kept", /w:fill="000000"/.test(doc) && /<w:color w:val="FFFFFF"\/>/.test(doc), doc.match(/<w:rPr>.*?<\/w:rPr>/)?.[0]);
  check("docx underline colour is readable", !/<w:u [^>]*w:color="000000"/.test(doc));
  check("docx without settings and styles gets both", !!got["word/settings.xml"] && /displayBackgroundShape/.test(dec.decode(got["word/settings.xml"])) && /<w:color /.test(dec.decode(got["word/styles.xml"] ?? new Uint8Array())) && /settings\.xml/.test(dec.decode(got["word/_rels/document.xml.rels"] ?? new Uint8Array())));
}

// a PDF cut off inside its closing table (an interrupted download) is still converted
{
  const whole = makePdf([{ content: "BT /F1 40 Tf 0 g 30 120 Td (Hello) Tj ET" }]), tail = Buffer.from(whole).lastIndexOf("endobj");
  const cut = whole.slice(0, tail + 6 + Math.floor((whole.length - tail - 6) / 2));
  let out = null; try { out = run(cut); } catch { /* reported below */ }
  check("PDF cut off at the end is converted", !!out && luma(pixel(out.bytes, 0, 10, 290)) < 60 && out.report.warnings.some((w) => /repaired/.test(w)));
}
// e-books: hsl() colours, every colour name, system colours and the colour attributes of old HTML;
// spreadsheets: no style sheet at all, and formatted text without a colour inside a cell
{
  const enc = (s) => new TextEncoder().encode(s), txt = (z, n) => new TextDecoder().decode(fflate.unzipSync(z)[n] ?? new Uint8Array());
  const conv = (files) => convertFile(mupdf, fflate, fflate.zipSync(files), { theme });
  const epub = conv({ mimetype: enc("application/epub+zip"), "META-INF/container.xml": enc("<c/>"), "s.css": enc("p{color:hsl(0,0%,0%)} i{color:DarkSlateGray} b{color:windowtext;box-shadow:0 0 3px #000}"),
    "a.xhtml": enc('<html><head><title>t</title></head><body text="#000000" link="#0000FF"><hr color="black"/><p>black</p></body></html>') });
  const css = txt(epub.bytes, "s.css"), page = txt(epub.bytes, "a.xhtml");
  check("epub: hsl, named and system colours change, a shadow does not", !/hsl|DarkSlateGray|windowtext/.test(css) && css.includes("3px #000"), css);
  check("epub: body text and link attributes change, words do not", !page.includes('text="#000000"') && !page.includes('link="#0000FF"') && !page.includes('color="black"') && page.includes("<p>black</p>"), page.slice(-160));
  const xlsx = conv({ "[Content_Types].xml": enc('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'), "xl/workbook.xml": enc("<w/>"),
    "xl/sharedStrings.xml": enc("<sst><si><r><rPr><b/></rPr><t>a</t></r></si></sst>"), "xl/worksheets/sheet1.xml": enc("<worksheet/>") });
  check("xlsx without a style sheet gets a dark one", /<fgColor rgb="FF262626"\/>/.test(txt(xlsx.bytes, "xl/styles.xml")) && /styles\.xml/.test(txt(xlsx.bytes, "xl/_rels/workbook.xml.rels")) && /styles\+xml/.test(txt(xlsx.bytes, "[Content_Types].xml")));
  check("xlsx formatted text without a colour is light", /<rPr><b\/><color rgb="FFF6F6F6"\/><\/rPr>/.test(txt(xlsx.bytes, "xl/sharedStrings.xml")), txt(xlsx.bytes, "xl/sharedStrings.xml"));
}

// pages chosen by the user: left out, turned, and an area kept as in the original
{
  const text = (s) => ({ content: `BT /F1 40 Tf 0 g 30 120 Td (${s}) Tj ET` });
  const three = makePdf([text("One"), text("Two"), text("Three")]);
  const out = run(three, { pageEdits: { 2: { remove: true }, 3: { rotate: 90 } } });
  const d = mupdf.Document.openDocument(out.bytes, "application/pdf"), b = d.loadPage(1).getBounds();
  check("a removed page is left out, a turned page is turned", d.countPages() === 2 && out.report.pages === 2 && d.loadPage(1).toStructuredText().asText().includes("Three") && Math.round(b[2] - b[0]) === 300 && luma(pixel(out.bytes, 1, 10, 10)) < 60);
  let code = ""; try { run(three, { pageEdits: { 1: { remove: true }, 2: { remove: true }, 3: { remove: true } } }); } catch (e) { code = e.code; }
  check("removing every page is refused", code === "no-pages", code);
  const kept = run(makePdf([{ content: "1 0 0 rg 0 150 150 150 re f" }]), { pageEdits: { 1: { keep: [[0, 0, 0.5, 0.5]] } } }).bytes;
  check("a kept area stays as in the original, the rest turns dark", luma(pixel(kept, 0, 290, 10)) < 60 && pixel(kept, 0, 75, 225)[0] > 240 && pixel(kept, 0, 75, 225)[1] < 20, String(pixel(kept, 0, 75, 225)));
}
// the way back: a dark PDF becomes light again, a light page is left alone
{
  const dark = run(makePdf([{ content: "BT /F1 40 Tf 0 g 30 120 Td (Hello) Tj ET" }])).bytes;
  const light = run(dark, { direction: "light" });
  check("a dark page is made light", luma(pixel(light.bytes, 0, 10, 290)) > 235 && light.report.light === true && /light/.test(light.report.pageReports[0].type), String(pixel(light.bytes, 0, 10, 290)));
  const same = run(makePdf([{ content: "BT /F1 40 Tf 0 g 30 120 Td (Hello) Tj ET" }]), { direction: "light" });
  check("a light page stays as it is when made light", luma(pixel(same.bytes, 0, 10, 290)) > 235 && /kept/.test(same.report.pageReports[0].type));
  let code = ""; try { convertFile(mupdf, fflate, fflate.zipSync({ "word/document.xml": new Uint8Array(1) }), { theme, direction: "light", fileName: "a.docx" }); } catch (e) { code = e.code; }
  check("only PDFs can be made light", code === "unsupported", code);
}
// light themes, text files and merging
{
  const sepia = THEMES.find((t) => t.id === "sepia"), page = convertPdf(mupdf, makePdf([{ content: "BT /F1 40 Tf 0 g 30 120 Td (Hello) Tj ET" }]), { theme: { bg: sepia.bg, text: sepia.text } }).bytes;
  const px = pixel(page, 0, 10, 290), want = hexToRgb(sepia.bg);
  check("a light theme gives its paper colour", px.every((v, i) => Math.abs(v - want[i] * (want[i] <= 1 ? 255 : 1)) < 6), String(px));
  const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
  const md = convertFile(mupdf, fflate, enc("# Title\n\nSome **bold** text and বাংলা.\n\n- one\n- two\n\n<script>alert(1)</script>"), { theme, fileName: "notes.md" });
  const html = dec(md.bytes);
  check("Markdown becomes a dark web page", md.kind === "html" && /<h1[^>]*>Title<\/h1>/.test(html) && /<strong>bold<\/strong>/.test(html) && html.includes("বাংলা") && /<li>one<\/li>/.test(html) && !/<script>alert/.test(html) && html.toLowerCase().includes(theme.bg.toLowerCase()), html.slice(0, 200));
  const txt = dec(convertFile(mupdf, fflate, enc("a < b\nsecond line"), { theme, fileName: "a.txt" }).bytes);
  check("plain text keeps its lines and signs", txt.includes("a &lt; b") && txt.includes("second line"));
  const web = dec(convertFile(mupdf, fflate, enc('<html><body bgcolor="#FFFFFF"><p style="color:#000000">Hi</p></body></html>'), { theme, fileName: "p.html" }).bytes);
  check("a web page is recoloured", !/#000000|#FFFFFF/i.test(web) && web.includes("Hi"), web.slice(0, 300));
  const one = run(makePdf([{ content: "0 g 10 10 50 50 re f" }, { content: "0 g 10 10 50 50 re f" }])).bytes;
  const png = (() => { const p = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], false); p.clear(30); const b = p.asPNG(); p.destroy(); return b; })();
  const merged = mergeToPdf(mupdf, [{ bytes: one, kind: "pdf", name: "first.pdf" }, { bytes: png, kind: "png", name: "picture.png" }], {});
  const m = mupdf.Document.openDocument(merged.bytes, "application/pdf"), marks = m.loadOutline() ?? [];
  check("files merge into one PDF with a bookmark each", m.countPages() === 3 && merged.pages === 3 && marks.length === 2 && marks[1].title === "picture.png", JSON.stringify(marks.map((o) => o.title)));
}

{ // a map: an outline that closes off white land, with thin coloured lines inside. A drawing, not a photo.
  const W = 300, H = 300, set = (p, x, y, r, g, bl) => { const i = (y * W + x) * 3; p[i] = r; p[i + 1] = g; p[i + 2] = bl; };
  const map = new Uint8ClampedArray(W * H * 3).fill(255), photo = new Uint8ClampedArray(W * H * 3).fill(255);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = Math.hypot(x - 150, y - 150);
    if (d > 108 && d < 112) set(map, x, y, 120, 120, 120);                                    // the border of the country
    else if (d < 108 && (Math.abs(x - 150 - 30 * Math.sin(y / 20)) < 1.5 || Math.abs(y - 140 - 25 * Math.sin(x / 25)) < 1.5)) set(map, x, y, 60, 130, 200); // rivers
    if (d < 110) { const v = 60 + ((x * 7 + y * 13) % 97) + 40 * Math.sin(x / 9) * Math.cos(y / 7); set(photo, x, y, v + 30, v, v - 20); } // a round, textured picture
  }
  const m = classify(map, W, H, 3), p = classify(photo, W, H, 3);
  check("a map with white land inside its outline is a drawing", m.cls === "diagram" && p.cls !== "diagram", `map ${m.cls}, photo ${p.cls}`);
  // the small copy that classify() hands to transform() gives the same picture as without it
  const lut = buildLut(createMapper({ bg: THEMES[0].bg, text: THEMES[0].text })), one = map.slice(), two = map.slice();
  const s1 = transform(one, W, H, 3, "diagram", lut)(0.5, 0.5), s2 = transform(two, W, H, 3, "diagram", lut, { before: m.down })(0.5, 0.5);
  check("the faster image path gives the same pixels", one.every((v, i) => v === two[i]) && JSON.stringify(s1) === JSON.stringify(s2) && one[0] < 80, `corner ${one[0]}`);
}

{ // helpers prepare the images of their pages ahead; the file must be the same as without them
  const drawing = (seed) => image(120, 120, (x, y) => ((x + seed) % 30 < 2 || y % 30 < 2 ? [20, 20, 20] : [255, 255, 255]));
  const pic = (seed) => image(120, 120, (x, y) => { const v = 60 + ((x * 7 + y * 13 + seed) % 97); return [v + 40, v, v / 2]; });
  const masked = (d) => { const im = d.addImage(drawing(3)); im.put("SMask", d.addImage(image(120, 120, (x, y) => (x > 20 && y > 20 ? 255 : 0)))); return im; };
  const input = makePdf([0, 1, 2, 3, 4].map((p) => ({ content: "BT /F1 12 Tf 20 20 Td (page) Tj ET q 200 0 0 200 50 50 cm /A Do Q q 100 0 0 100 300 300 cm /B Do Q q 80 0 0 80 300 60 cm /C Do Q",
    resources: res({ XObject: (d) => ({ A: d.addImage(drawing(p)), B: d.addImage(pic(p)), C: masked(d) }) }) })));
  const all = (steps) => { for (;;) { const r = steps.next(); if (r.done) return r.value; } };
  const plain = run(input), ready = new Map();
  for (let h = 0; h < 2; h++) all(convertPdfSteps(mupdf, input, { theme, pages: (i) => i % 2 === h, collect: (key, e) => ready.set(key, structuredClone(e)) }));
  let taken = 0;
  const helped = all(convertPdfSteps(mupdf, input, { theme, imageCache: { take: (key) => { const e = ready.get(key); if (e) taken++; return e; } } }));
  const a = plain.bytes, b = helped.bytes;
  let first = -1; if (a.length === b.length) for (let i = 0; i < a.length && first < 0; i++) if (a[i] !== b[i]) first = i;
  // the only bytes that may differ are the random file ID at the end of the file
  check("helpers that prepare images give the same file", a.length === b.length && (first < 0 || a.length - first <= 80) && taken >= 10, `${taken} images taken, lengths ${a.length}/${b.length}`);
}

// ---- what stands on what: hand-made pages, and Office and web files ----
/** A one-page PDF (300 x 300) from its source. res: entries of the resources; objects: further ones, from number 6. */
function rawPdf(content, res = "", objects = {}, page = "", root = "") {
  const all = { 1: `<</Type/Catalog/Pages 2 0 R${root}>>`, 2: "<</Type/Pages/Kids[3 0 R]/Count 1>>", 3: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>${res}>>${page}>>`,
    4: ["", content], 5: "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>", ...objects };
  let s = "%PDF-1.7\n";
  const at = {}, last = Math.max(...Object.keys(all).map(Number));
  for (const [n, o] of Object.entries(all)) { at[n] = s.length; s += `${n} 0 obj\n${Array.isArray(o) ? `<<${o[0]}/Length ${o[1].length}>>\nstream\n${o[1]}\nendstream` : o}\nendobj\n`; }
  const x = s.length;
  s += `xref\n0 ${last + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= last; n++) s += at[n] === undefined ? "0000000000 65535 f \n" : `${String(at[n]).padStart(10, "0")} 00000 n \n`;
  return Uint8Array.from(`${s}trailer<</Size ${last + 1}/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`, (c) => c.charCodeAt(0));
}
/** Colour of the letters of a page: { "text": [r, g, b] } by run of one colour, as 0..1. */
function inks(bytes, page = 0) {
  const out = {};
  mupdf.Document.openDocument(bytes, "application/pdf").loadPage(page).toStructuredText().walk({ onChar(c, _o, _f, _s, _q, color) { const k = color.map((v) => v.toFixed(2)).join(); out[k] = (out[k] ?? "") + c; } });
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [v, k.split(",").map(Number)]));
}
const lightInk = (c) => !!c && Math.min(...c) > 0.7, darkInk = (c) => !!c && Math.max(...c) < 0.1;
const words = (t, y = 140, x = 30) => `BT /F1 20 Tf ${x} ${y} Td (${t}) Tj ET`;
const axial = (a, b) => `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 300 0]/Extend[true true]/Function<</FunctionType 2/N 1/Domain[0 1]/C0[${a}]/C1[${b}]>>>>`;
for (const [name, want, input] of [
  ["on a faint grey panel", lightInk, rawPdf(`/G gs 0 g 20 100 260 100 re f /N gs ${words("ink")}`, "/ExtGState<</G<</ca 0.08>>/N<</ca 1>>>>")],
  ["on a bright gradient", darkInk, rawPdf(`q 20 100 260 100 re W n /S sh Q 0 g ${words("ink")}`, `/Shading<</S ${axial("1 0.9 0.1", "1 0.6 0")}>>`)],
  ["next to a header whose form is clipped", lightInk, rawPdf(`/F Do 0 g ${words("ink")}`, "/XObject<</F 6 0 R>>", { 6: ["/Type/XObject/Subtype/Form/BBox[0 250 300 300]", "0.1 0.15 0.4 rg 0 0 300 300 re f"] })],
  ["inside a frame", lightInk, rawPdf(`1 0.8 0 rg 20 20 260 230 re 40 40 220 190 re f* 0 g ${words("ink", 140, 80)}`)],
  ["on a turned yellow square", darkInk, rawPdf(`q 0.7071 0.7071 -0.7071 0.7071 150 60 cm 1 1 0 rg 0 0 120 120 re f Q 0 g ${words("ink", 140, 135)}`)],
  ["over a layer that is switched off", lightInk, rawPdf(`/OC /L BDC 0.1 0.15 0.4 rg 20 100 260 100 re f EMC 0 g ${words("ink")}`, "/Properties<</L 6 0 R>>", { 6: "<</Type/OCG/Name(x)>>" }, "", "/OCProperties<</OCGs[6 0 R]/D<</OFF[6 0 R]>>>>")],
  ["on a very thick yellow line", darkInk, rawPdf(`1 1 0 RG 40 w 20 147 m 280 147 l S 0 g ${words("ink")}`)],
  ["below letters filled with a gradient", lightInk, rawPdf(`q BT /F1 40 Tf 7 Tr 30 220 Td (AB) Tj ET /S sh Q 0 g ${words("ink")}`, `/Shading<</S ${axial("1 0.6 0", "1 0.3 0")}>>`)],
]) { const c = inks(run(input).bytes); check(`black text ${name} is readable`, want(c.ink ?? Object.entries(c).find(([k]) => k.endsWith("ink"))?.[1]), JSON.stringify(c)); }
{
  const oval = Array.from({ length: 60 }, (_, k) => `${(150 + 110 * Math.cos((k / 30) * Math.PI)).toFixed(2)} ${(147 + 40 * Math.sin((k / 30) * Math.PI)).toFixed(2)} ${k ? "l" : "m"}`).join(" ");
  const b = run(rawPdf(`0.12 0.35 0.7 rg ${oval} h f 1 g ${words("white", 140, 120)}`)).bytes;
  check("an oval drawn as a polygon keeps its colour under white text", contrast(pixel(b, 0, 60, 147).map((v) => v / 255), [1, 1, 1]) > 4.5, JSON.stringify(pixel(b, 0, 60, 147)));
  const dark = "\x10".repeat(75), mask = (f) => ["/Type/XObject/Subtype/Image/Width 5/Height 5/BitsPerComponent 8/ColorSpace/DeviceGray", Array.from({ length: 25 }, (_, k) => (f(k % 5, Math.floor(k / 5)) ? "\xff" : "\0")).join("")];
  const im = (m) => [`/Type/XObject/Subtype/Image/Width 5/Height 5/BitsPerComponent 8/ColorSpace/DeviceRGB/SMask ${m} 0 R`, dark];
  const two = run(rawPdf("q 100 0 0 100 20 100 cm /A Do Q q 100 0 0 100 160 100 cm /B Do Q", "/XObject<</A 6 0 R/B 7 0 R>>", { 6: im(8), 7: im(9), 8: mask((x) => x < 2), 9: mask((x) => x > 2) })).bytes;
  check("two images with the same pixels keep their own masks", luma(pixel(two, 0, 30, 150)) > 150 && luma(pixel(two, 0, 110, 150)) < 60 && luma(pixel(two, 0, 170, 150)) < 60 && luma(pixel(two, 0, 250, 150)) > 150);
  const inline = inks(run(rawPdf(`q 20 0 0 20 200 200 cm BI /W 2 /H 2 /BPC 8 /CS /G ID \x20\x40\x60\x70EI Q 0 g ${words("one")} q 20 0 0 20 200 100 cm BI /W 1 /H 1 /BPC 8 /CS /G ID \x20 EI Q`)).bytes);
  check("text after an inline image is kept", Object.keys(inline).join().includes("one"), JSON.stringify(inline));
  const paper = THEMES.find((t) => t.id === "sepia"), mark = run(rawPdf(`${words("marked")} /M gs 1 1 0 rg 20 130 200 30 re f`, "/ExtGState<</M<</BM/Multiply>>>>"), { theme: paper }).bytes, y = pixel(mark, 0, 200, 135);
  check("a highlight stays visible on a paper theme", y[0] - y[2] > 90, JSON.stringify(y));
  const twice = rawPdf(`0 g ${words("page")} 0.9 g 50 50 50 50 re f`), src = new TextDecoder("latin1").decode(twice).replace("/Kids[3 0 R]/Count 1", "/Kids[3 0 R 3 0 R]/Count 2"), rep = run(Uint8Array.from(src, (c) => c.charCodeAt(0))).bytes;
  check("a page that is listed twice is converted once", String(pixel(rep, 0, 70, 70)) === String(pixel(rep, 1, 70, 70)) && lightInk(inks(rep, 1).page), JSON.stringify(inks(rep, 1)));
}
{ // merging: links, bookmarks and what is written in comments
  const one = rawPdf(words("text"), "", { 6: "<</Type/Annot/Subtype/Link/Rect[20 130 100 160]/Border[0 0 0]/A<</S/URI/URI(https://example.org/)>>>>", 7: "<</Type/Annot/Subtype/Link/Rect[120 130 200 160]/Border[0 0 0]/Dest[3 0 R/Fit]>>" }, "/Annots[6 0 R 7 0 R]");
  const m = new mupdf.PDFDocument(mergeToPdf(mupdf, [{ bytes: one, kind: "pdf", name: "a" }, { bytes: one, kind: "pdf", name: "b" }]).bytes), links = m.loadPage(1).getLinks();
  check("merged pages keep their links", links.length === 2 && links.some((l) => l.isExternal()) && links.some((l) => !l.isExternal() && m.resolveLink(l) === 1));
}
{
  const enc8 = (v) => new TextEncoder().encode(v), dec8 = (v) => new TextDecoder().decode(v), W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const word2 = (body, styles = "") => dec8(fflate.unzipSync(convertDocx(mupdf, fflate, fflate.zipSync({ "word/document.xml": enc8(`<w:document ${W}><w:body>${body}</w:body></w:document>`), "word/styles.xml": enc8(`<w:styles ${W}>${styles}</w:styles>`) }), { theme }).bytes)["word/document.xml"]);
  const r = "<w:r><w:t>x</w:t></w:r>", shd = (c) => `<w:shd w:val="clear" w:color="auto" w:fill="${c}"/>`, black = /<w:color w:val="000000"\/>/;
  check("docx: plain text in a yellow cell is black", black.test(word2(`<w:tbl><w:tr><w:tc><w:tcPr>${shd("FFFF00")}</w:tcPr><w:p>${r}</w:p></w:tc></w:tr></w:tbl>`)));
  check("docx: text on a fill that a style gives is readable", black.test(word2(`<w:p><w:pPr><w:pStyle w:val="Y"/></w:pPr><w:r><w:rPr><w:color w:val="000000"/></w:rPr><w:t>x</w:t></w:r></w:p>`, `<w:style w:type="paragraph" w:styleId="Y"><w:pPr>${shd("FFFF00")}</w:pPr></w:style>`)));
  check("docx: the shading of a paragraph mark is not the paragraph's", !black.test(word2(`<w:p><w:pPr><w:rPr>${shd("FFFF00")}</w:rPr></w:pPr>${r}</w:p>`).replace(/<w:pPr>[\s\S]*?<\/w:pPr>/, "")));
  check("docx: highlighted text with a white shading is readable", black.test(word2(`<w:p><w:r><w:rPr><w:highlight w:val="yellow"/>${shd("FFFFFF")}</w:rPr><w:t>x</w:t></w:r></w:p>`)));
  const web = (text, name = "a.html") => dec8(convertFile(mupdf, fflate, typeof text === "string" ? enc8(text) : text, { theme, fileName: name }).bytes);
  check("html: black text on a yellow box stays black", /\.a\{background:#CDCD00;color:#000000\}/.test(web("<html><head><style>.a{background:#ffff00;color:#000}</style></head></html>")));
  check("html: colours in variables", /--c-dkt:#F6F6F6/.test(web("<style>:root{--c:#000}p{color:var(--c)}</style>")) && /color:var\(--c-dkt,var\(--c\)\)/.test(web("<style>:root{--c:#000}p{color:var(--c)}</style>")));
  check("html: an example of code in the text is left alone", web('<pre>&lt;p style="color:red"&gt;</pre>').includes('style="color:red"'));
  check("html: Windows-1252 is read and written as UTF-8", web(Uint8Array.from('<meta charset="windows-1252"><p>caf\xe9', (c) => c.charCodeAt(0))).includes("café"));
  check("markdown: indented lines with a # do not hang", /<pre><code># x/.test(web("a\n\n    # x\n", "a.md")) && /<h1>T<\/h1>/.test(web(" # T", "a.md")));
  check("markdown: addresses with _ and lists that start at 3", /href="http:\/\/a\.b\/_c_\/d"/.test(web("[x](http://a.b/_c_/d)", "a.md")) && /<ol start="3">/.test(web("3. c\n4. d", "a.md")));
}

{ // forms that paint with the colours of the page, thick lines, drawings, highlighters
  const F = "/Type/XObject/Subtype/Form/BBox[0 0 300 300]/Group<</S/Transparency>>", white = (y) => `1 g ${words("white", y)}`;
  let b = run(rawPdf(`q /G gs 1 1 0 rg /A Do Q 0 g ${words("black", 220)} q /G gs 0 0 .4 rg /B Do Q ${white(120)}`, "/ExtGState<</G<</ca 0.8>>>>/XObject<</A 6 0 R/B 7 0 R>>", { 6: [F, "20 200 260 60 re f"], 7: [F, "20 100 260 60 re f"] })).bytes, c = inks(b);
  check("text on boxes drawn by forms in the colour of the page", darkInk(c.black) && lightInk(c.white), JSON.stringify(c));
  b = run(rawPdf(`0 .1 .3 rg 20 200 260 80 re f ${white(250)} 10 w 1 G 40 220 m 200 220 l S`)).bytes;
  check("a thick white line on a dark banner stays white", luma(pixel(b, 0, 100, 220)) > 230, JSON.stringify(pixel(b, 0, 100, 220)));
  const strips = Array.from({ length: 32 }, (_, k) => `${(0.12 + k * 0.0115).toFixed(3)} g ${20 + k * 8} 100 8.4 100 re f`).join(" ");
  b = run(rawPdf(`${strips} ${white(140)}`)).bytes;
  check("a gradient made of strips has no seam", Array.from({ length: 31 }, (_, k) => Math.abs(luma(pixel(b, 0, 28 + k * 8, 110)) - luma(pixel(b, 0, 20 + k * 8, 110)))).every((d) => d < 12));
  b = run(rawPdf("0.1 0.2 0.45 rg 0 100 300 150 re f 1 g 40 120 m 60 120 l 60 200 l 40 200 l h f 100 120 m 160 120 l 160 135 l 118 135 l 118 200 l 100 200 l h f 200 120 m 200 180 l 250 150 l f")).bytes;
  check("white letters and icons drawn as shapes stay white on a dark banner", [[50, 160], [108, 180], [215, 150]].every(([x, y]) => luma(pixel(b, 0, x, y)) > 230));
  b = run(rawPdf(`0 g ${words("IIIIIIII", 200, 60)} /M gs 1 1 0 RG 22 w 50 207 m 200 207 l S`, "/ExtGState<</M<</BM/Multiply>>>>")).bytes;
  const at = Array.from({ length: 80 }, (_, k) => luma(pixel(b, 0, 60 + k * 0.6, 207)));
  check("text below a highlighter stroke is seen", Math.max(...at) - Math.min(...at) > 90, `${Math.min(...at) | 0} to ${Math.max(...at) | 0}`);
  const two = new TextDecoder("latin1").decode(rawPdf(words("page"))).replace("/Kids[3 0 R]/Count 1", "/Kids[3 0 R null]/Count 2"), r = run(Uint8Array.from(two, (x) => x.charCodeAt(0)));
  check("a page that is missing in a damaged file does not cost the others", r.report.pages === 1 && r.report.pageReports[1].type === "missing");
}
{ // Office files: what the text stands on
  const enc8 = (v) => new TextEncoder().encode(v), dec8 = (v) => new TextDecoder().decode(v), W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const word3 = (body, styles = "", part = "word/document.xml") => dec8(fflate.unzipSync(convertDocx(mupdf, fflate, fflate.zipSync({ "word/document.xml": enc8(`<w:document ${W}><w:body>${body}</w:body></w:document>`), "word/styles.xml": enc8(`<w:styles ${W}>${styles}</w:styles>`) }), { theme }).bytes)[part]);
  const r = (t = "x") => `<w:r><w:t>${t}</w:t></w:r>`, shd = (c) => `<w:shd w:val="clear" w:color="auto" w:fill="${c}"/>`, black = /<w:color w:val="000000"\/>/;
  check("docx: no letters are lost", word3(`<w:p>${r("keep-alive, done-for-you")}</w:p>`).includes("keep-alive, done-for-you"));
  check("docx: a table inside a yellow cell", black.test(word3(`<w:tbl><w:tr><w:tc><w:tcPr>${shd("FFFF00")}</w:tcPr><w:tbl><w:tblPr/><w:tr><w:tc><w:p>${r()}</w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>`)));
  check("docx: properties of a part of a table style stay inside it", /<w:tblStylePr w:type="firstRow"><w:rPr>/.test(word3("", `<w:style w:type="table" w:styleId="T"><w:tblStylePr w:type="firstRow"><w:tcPr>${shd("FFFF00")}</w:tcPr></w:tblStylePr></w:style>`, "word/styles.xml")));
  check("docx: shading that was switched off by hand", !black.test(word3(`<w:p><w:pPr><w:pStyle w:val="Y"/>${shd("auto")}</w:pPr><w:r><w:rPr><w:color w:val="000000"/></w:rPr><w:t>x</w:t></w:r></w:p>`, `<w:style w:type="paragraph" w:styleId="Y"><w:pPr>${shd("FFFF00")}</w:pPr></w:style>`)));
  check("docx: one set of properties for a paragraph mark with a tracked change", (word3(`<w:tbl><w:tr><w:tc><w:tcPr>${shd("FFFF00")}</w:tcPr><w:p><w:pPr><w:numPr/><w:rPr><w:b/><w:rPrChange w:id="1"><w:rPr/></w:rPrChange></w:rPr></w:pPr>${r()}</w:p></w:tc></w:tr></w:tbl>`).match(/<w:pPr>[\s\S]*?<\/w:pPr>/)[0].match(/<w:rPr>/g) ?? []).length === 1);
  const sp = (y, fill, text) => `<p:sp><p:spPr><a:xfrm><a:off x="100" y="${y}"/><a:ext cx="800" cy="100"/></a:xfrm>${fill}</p:spPr><p:txBody><a:bodyPr/><a:p>${text ? `<a:r><a:rPr><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:rPr><a:t>${text}</a:t></a:r>` : ""}</a:p></p:txBody></p:sp>`, fill = (c, alpha = "") => `<a:solidFill><a:srgbClr val="${c}">${alpha ? `<a:alpha val="${alpha}"/>` : ""}</a:srgbClr></a:solidFill>`;
  const slide = (shapes) => dec8(fflate.unzipSync(convertFile(mupdf, fflate, fflate.zipSync({ "ppt/presentation.xml": enc8(`<p:presentation ${A}/>`), "ppt/slides/slide1.xml": enc8(`<p:sld ${A}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`) }), { theme }).bytes)["ppt/slides/slide1.xml"]);
  const inkOf = (x, t) => new RegExp(`srgbClr val="(\\w{6})"/></a:solidFill></a:rPr><a:t>${t}`).exec(x)?.[1];
  check("pptx: a text box over a light rectangle", inkOf(slide(sp(0, fill("F2F2F2"), "") + sp(0, "<a:noFill/>", "over")), "over") === "F6F6F6");
  check("pptx: text on a faint colour goes by the slide", inkOf(slide(sp(0, fill("FFC000", "20000"), "faint")), "faint") === "F6F6F6" && inkOf(slide(sp(0, fill("FFC000"), "full")), "full") === "000000");
  const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"', rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const book = fflate.unzipSync(convertFile(mupdf, fflate, fflate.zipSync({ "xl/workbook.xml": enc8(`<workbook ${S}><sheets/></workbook>`), "[Content_Types].xml": enc8("<Types></Types>"), "xl/styles.xml": enc8(`<styleSheet ${S}><fonts><font><sz val="11"/><color theme="1"/></font></fonts><fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders><border/></borders><cellXfs><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>`),
    "xl/worksheets/sheet1.xml": enc8(`<worksheet ${S}><sheetData><row r="1"><c r="A1" t="str"><v>Head</v></c></row><row r="2"><c r="A2"><v>1</v></c></row></sheetData><tableParts><tablePart/></tableParts></worksheet>`), "xl/worksheets/_rels/sheet1.xml.rels": enc8(`<Relationships><Relationship Id="r1" Type="${rel}/table" Target="../tables/table1.xml"/></Relationships>`), "xl/tables/table1.xml": enc8(`<table ${S} ref="A1:B2"><tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/></table>`) }), { theme }).bytes);
  check("xlsx: a table keeps the look of its style", /<c [^>]*r="B1"/.test(dec8(book["xl/worksheets/sheet1.xml"])) && /<fgColor rgb="FF4472C4"\/>/.test(dec8(book["xl/styles.xml"])));
  const web = (text, name = "a.html") => dec8(convertFile(mupdf, fflate, enc8(text), { theme, fileName: name }).bytes);
  check("html: a white card in a yellow box", /<div style="background:#262626;color:#F6F6F6">/.test(web('<div style="background:#ffeb3b">a<div style="background:#fff">b</div></div>')));
  check("html: opacity from a variable", /background:rgba\(38,38,38,var\(--o\)\)/.test(web("<style>p{background:rgb(255 255 255/var(--o))}</style>").replace(/var\(--o-dks,var\(--o\)\)/, "var(--o)")));
  check("html: cells without end tags", /<font color="#5387FF">/i.test(web("<table><tr><td bgcolor=yellow>a<tr><td><font color=navy>b</font></table>")));
  const wsp = (y, h, fill, text = "") => `<w:p><w:r><w:drawing><wp:anchor behindDoc="0" relativeHeight="${y}"><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${y}</wp:posOffset></wp:positionV><wp:extent cx="900000" cy="${h}"/><wps:wsp><wps:spPr>${fill}</wps:spPr>${text ? `<wps:txbx><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx>` : ""}</wps:wsp></wp:anchor></w:drawing></w:r></w:p>`;
  check("docx: a text box over a bright shape, and one beside it", /w:val="000000"\/><\/w:rPr><w:t>on it/.test(word3(wsp(1000, 900000, fill("FFC000")) + wsp(200000, 300000, "<a:noFill/>", "on it"))) && !/w:val="000000"\/><\/w:rPr><w:t>beside/.test(word3(wsp(1000, 900000, fill("FFC000")) + wsp(2000000, 300000, "<a:noFill/>", "beside"))));
  check("html: the text of a rule on a box of another rule", /color:#000000[^>]*><b>x/.test(web('<style>td.y{background:#ffc000}p.t{color:#000000}</style><table><tr><td class="y"><p class="t"><b>x</b></p></td></tr></table>')) && !/<p[^>]*style/.test(web('<style>td.y:hover{background:#ffc000}p.t{color:#000000}</style><table><tr><td class="y"><p class="t">x</p></td></tr></table>')));
  check("pptx: a dark panel under light text stays dark", (() => { const x = slide(sp(0, fill("1F2A44"), "") + sp(0, "<a:noFill/>", "light").replace('val="000000"', 'val="FFFFFF"')); return x.includes('val="1F2A44"') && inkOf(x, "light") === "FFFFFF"; })());
  check("pptx: a slide file without a background gets one", (() => { const f = fflate.unzipSync(convertFile(mupdf, fflate, fflate.zipSync({ "ppt/presentation.xml": enc8(`<p:presentation ${A}/>`), "ppt/slideMasters/slideMaster1.xml": enc8(`<p:sldMaster ${A}><p:cSld><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1"/></p:sldMaster>`), "ppt/slides/slide1.xml": enc8(`<p:sld ${A}><p:cSld><p:spTree/></p:cSld></p:sld>`) }), { theme }).bytes); return /<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="262626"/.test(dec8(f["ppt/slideMasters/slideMaster1.xml"])); })());
  check("pptx: a note about a hidden fill is no fill", inkOf(slide(sp(0, `<a:noFill/><a:extLst><a:ext uri="x">${fill("FFFFFF")}</a:ext></a:extLst>`, "open")), "open") === "F6F6F6");
  check("css: a variable that starts as transparent", /--b-dks:/.test(web("<style>.a{--b:transparent;background:var(--b)}.c{--b:#ffffff}</style>")) && /background:var\(--b-dks/.test(web("<style>.a{--b:transparent;background:var(--b)}.c{--b:#ffffff}</style>")));
  check("markdown: a badge with its addresses at the end", web("[![B][i]][l]\n\n[i]: https://a.b/x.svg\n[l]: https://l.l\n", "a.md").includes('<a href="https://l.l"><img alt="B" src="https://a.b/x.svg"/></a>'));
}

{ // what the message says about a file whose content is not what its name promises
  const message = (bytes, options) => { try { convertFile(mupdf, fflate, bytes, { theme, ...options }); return ""; } catch (e) { return e.message; } };
  const junk = new TextEncoder().encode("this is not a pdf");
  check("errors: a damaged PDF is called damaged", /not a working PDF/.test(message(junk, { fileName: "a.pdf" })) && /not a working PDF/.test(message(junk, { fileName: "a.pdf", direction: "light" })));
  check("errors: an empty file is called empty", /empty/.test(message(new Uint8Array(0), { fileName: "a.pdf" })));
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
