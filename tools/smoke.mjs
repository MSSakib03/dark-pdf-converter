// Engine smoke test that needs no private sample files (run in CI on every pull request):
// builds small PDFs and a DOCX in memory, converts them and checks the result by rendering.
//   node tools/smoke.mjs
import * as mupdf from "mupdf";
import * as fflate from "fflate";
import { convertPdf } from "../src/engine/pdf.js";
import { convertDocx } from "../src/engine/docx.js";
import { THEMES } from "../src/engine/themes.js";

const theme = THEMES.find((t) => t.id === "word");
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

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
