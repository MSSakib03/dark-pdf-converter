// PDF -> Dark PDF conversion (environment-agnostic: runs in a Web Worker and in Node).
//
//   const { bytes, report } = await convertPdf(mupdf, inputBytes, { theme, password, onProgress });
//
// Per page, the analyser picks one of:
//   - "scanned": images (one, or several strips) cover >= 85% of the page, no visible text (an
//                invisible OCR layer does not count), paper not pure white
//   - "already-dark": > 50% dark pixels -> left untouched
//   - "digital": vector content-stream rewrite + per-image policies

import { createMapper } from "./color.js";
import { rewriteStream } from "./rewrite.js";
import { convertAnnotations } from "./annots.js";
import { bytesToLatin1, latin1ToBytes } from "./tokenizer.js";
import { buildLut, classify, transform, _internal as IMG } from "./images.js";
import { processScan } from "./scan.js";

/** Free WASM-side objects explicitly (finalizers run too late for large documents). */
const free = (...objs) => { for (const o of objs) try { o?.destroy?.(); } catch { /* already freed */ } };

export class ConversionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * @param {typeof import("mupdf")} mupdf
 * @param {Uint8Array} input
 * @param {{ theme: {bg: string, text: string}, password?: string, imageMode?: "smart"|"keep",
 *           pageModes?: Record<number, "auto"|"keep"|"invert">, cover?: "convert"|"keep-front"|"keep-both",
 *           onProgress?: (p: {page: number, total: number, stage: string}) => void,
 *           shouldCancel?: () => boolean }} options
 */
export function convertPdf(mupdf, input, options) {
  const t0 = Date.now();
  const { theme, password, onProgress = () => {}, shouldCancel = () => false } = options;
  const imageMode = options.imageMode ?? "smart";
  const pageModes = { ...(options.pageModes ?? {}) };

  let doc, origDoc, srcBuf;
  try {
    // one WASM-side copy of the input shared by both documents (saves the file size in memory)
    srcBuf = new mupdf.Buffer(input);
    doc = new mupdf.PDFDocument(srcBuf);
    origDoc = new mupdf.PDFDocument(srcBuf);
  } catch (e) {
    throw new ConversionError("corrupt", "This file could not be opened as a PDF. It may be damaged or not a PDF.");
  }
  for (const d of [doc, origDoc]) {
    if (d.needsPassword()) {
      if (!password) throw new ConversionError("password-required", "This PDF is password-protected. Enter the password to convert it.");
      if (!d.authenticatePassword(password)) throw new ConversionError("password-wrong", "The password is incorrect.");
    }
  }

  const warnings = [];
  const acro = doc.getTrailer().get("Root").get("AcroForm");
  if (!acro.isNull() && (acro.get("SigFlags").isNumber() ? acro.get("SigFlags").asNumber() : 0) & 1) {
    warnings.push("This PDF contains digital signatures. Changing colours invalidates them.");
  }
  const acroDA = !acro.isNull() && acro.get("DA").isString() ? acro.get("DA").asString() : null;
  if (!doc.getTrailer().get("Encrypt").isNull()) warnings.push("The dark copy is not password-protected or restricted like the original.");
  if (doc.wasRepaired()) warnings.push("The PDF was damaged and has been repaired; check the result carefully.");

  const mapper = createMapper(theme);
  const lut = buildLut(mapper);
  const stats = { text: 0, textKept: 0, patterns: 0, patternsRemapped: 0, patternsKept: 0, shadings: 0, forms: 0, inlineImages: 0, approxColor: 0 };
  const readStream = (obj) => { const b = obj.readStream(); const s = bytesToLatin1(b.asUint8Array()); free(b); return s; };
  // A transparency group blends in its /CS. Design tools often export /DeviceCMYK there; our
  // colours are RGB, so viewers that honour it (Acrobat, Chrome, Edge) push the whole page through
  // CMYK and the theme colours come out muddy (grey text, brownish background). Blend in RGB instead.
  const rgbGroup = (owner) => {
    const g = owner.get("Group");
    if (!g.isDictionary() || g.get("S").asName?.() !== "Transparency") return;
    const cs = g.get("CS");
    if (cs.isNull() || (cs.isName() && cs.asName() === "DeviceRGB")) return;
    g.put("CS", doc.newName("DeviceRGB"));
    stats.groupsToRgb = (stats.groupsToRgb ?? 0) + 1;
  };
  // Overprint (OP/op) only means something for CMYK and spot inks. Every colour we write is RGB, and a
  // viewer that simulates overprint in a CMYK group lets the black of the dark background show
  // through light text. Turn it off in the graphics states of converted content.
  const noOverprint = (res) => {
    const eg = res?.isDictionary?.() ? res.get("ExtGState") : null;
    if (!eg || !eg.isDictionary()) return;
    eg.forEach((g) => {
      if (!g.isDictionary()) return;
      for (const k of ["OP", "op"]) if (g.get(k).toString() === "true") { g.put(k, false); stats.overprintOff = (stats.overprintOff ?? 0) + 1; }
    });
  };
  const ctx = { mapper, doc, stats, formCache: new Map(), patternCache: new Map(), regions: [], readStream, toBytes: latin1ToBytes, rgbGroup, noOverprint, convertImage: (ref) => convertImage(ref) };
  const replaced = new Map();
  const pageReports = [];
  let scanMode = false;
  let invertMode = false;

  /**
   * Converted copy of an image XObject, made when a converted page (or a form on it) draws the image.
   * The original stays as it is: the rewriter draws the copy under a new name, so a kept page, an
   * already-dark page or a soft mask that uses the same image (even through a shared resources
   * dictionary) is not changed, and images that the page does not draw are not processed at all.
   * Returns { newRef, sample } (newRef null when the image is kept), or null for stencil masks.
   */
  function convertImage(ref) {
    if (!ref.isIndirect() || ref.get("ImageMask").toString() === "true") return null;
    const num = ref.asIndirect();
    const cls0 = scanMode ? "scan" : invertMode ? "diagram" : imageMode === "keep" ? "photo" : "auto";
    const key = num + "|" + cls0;
    const hit = replaced.get(key);
    if (hit) return hit;
    const obj = ref; // never resolve(): it breaks stream objects on save (see rewrite.js)
    const img = doc.loadImage(ref);
    let pix = img.toPixmap();
    free(img);
    if (pix.getColorSpace()?.getName?.() !== "DeviceRGB" || pix.getNumberOfComponents() !== 3) {
      const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, true);
      free(pix);
      pix = rgb;
    }
    const w = pix.getWidth(), h = pix.getHeight(), nc = pix.getStride() / w;
    const px = pix.getPixels();
    const cls = cls0 === "auto" ? classify(px, w, h, nc).cls : cls0;
    let sample, newRef = null;
    if (cls === "scan") {
      processScan(px, w, h, nc, mapper, lut, IMG.lutApply);
      const ni = new mupdf.Image(pix.asJPEG(82));
      newRef = doc.addImage(ni);
      free(ni);
      sample = () => ({ color: mapper.bg, changed: true });
    } else if (cls !== "photo") {
      sample = transform(px, w, h, nc, cls, lut);
      const wasJpeg = /DCTDecode/.test(obj.get("Filter").toString());
      const ni = wasJpeg ? new mupdf.Image(pix.asJPEG(88)) : new mupdf.Image(pix);
      newRef = doc.addImage(ni);
      free(ni);
      const smask = obj.get("SMask"); if (!smask.isNull()) newRef.put("SMask", smask);
      // an explicit stencil mask (a stream) still fits the new image; a colour-key mask (an array of
      // sample ranges) does not, because the colours have changed
      const mask = obj.get("Mask"); if (mask.isIndirect()) newRef.put("Mask", mask);
    } else {
      sample = transform(px, w, h, nc, "keep", lut);
    }
    free(pix);
    // keep what the image means apart from its pixels: optional-content layer, tagged-PDF link,
    // smoothing and rendering intent
    if (newRef) for (const k of ["OC", "StructParent", "Interpolate", "Intent", "Metadata", "Name", "ID"]) {
      const v = obj.get(k); if (!v.isNull()) newRef.put(k, v);
    }
    const r = { newRef, sample };
    replaced.set(key, r);
    return r;
  }

  function pageLuma(i) {
    const pg = origDoc.loadPage(i);
    const pix = pg.toPixmap(mupdf.Matrix.scale(20 / 72, 20 / 72), mupdf.ColorSpace.DeviceRGB, false);
    free(pg);
    const p = pix.getPixels(), nc = pix.getNumberOfComponents();
    const hist = new Uint32Array(256);
    let dark = 0, tot = 0;
    for (let k = 0; k < p.length; k += nc) { const Y = (0.2126 * p[k] + 0.7152 * p[k + 1] + 0.0722 * p[k + 2]) | 0; hist[Y]++; tot++; if (Y < 80) dark++; }
    let acc = 0, p90 = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= tot * 0.1) { p90 = v; break; } }
    free(pix);
    return { darkFraction: dark / tot, p90: p90 / 255 };
  }

  const n = doc.countPages();
  // covers are left unchanged on request; a mode chosen for that page itself still wins
  const coverPages = new Set();
  if ((options.cover === "keep-front" || options.cover === "keep-both") && pageModes[1] === undefined) { pageModes[1] = "keep"; coverPages.add(1); }
  if (options.cover === "keep-both" && n > 1 && pageModes[n] === undefined) { pageModes[n] = "keep"; coverPages.add(n); }
  for (let i = 0; i < n; i++) {
    if (shouldCancel()) throw new ConversionError("cancelled", "Conversion cancelled.");
    onProgress({ page: i + 1, total: n, stage: "Analysing page" });
    const page = doc.loadPage(i);
    const pobj = page.getObject();
    const res = pobj.getInheritable("Resources");
    const mode = pageModes[i + 1] ?? "auto";
    if (mode === "keep") { free(page); pageReports.push({ page: i + 1, type: coverPages.has(i + 1) ? "kept (cover)" : "kept (manual)" }); continue; }

    const opage = origDoc.loadPage(i);
    const { darkFraction, p90 } = pageLuma(i);
    const b = opage.getBounds();
    const pageArea = (b[2] - b[0]) * (b[3] - b[1]);
    // Image coverage: scanners and PDF tools often store one page as several strips, so large images
    // are summed. Text: only painted text counts; the invisible OCR layer of a searchable scan
    // (render mode 3) reaches the device as ignoreText and is not visible text.
    let maxImg = 0, bigImg = 0, visibleText = 0;
    const dev = new mupdf.Device({
      fillImage(img, m) {
        const a = Math.abs(m[0] * m[3] - m[1] * m[2]);
        maxImg = Math.max(maxImg, a);
        if (a >= pageArea * 0.05) bigImg += a;
      },
      fillText() { visibleText++; },
      strokeText() { visibleText++; },
    });
    opage.run(dev, mupdf.Matrix.identity);
    dev.close(); free(dev, opage);

    invertMode = mode === "invert";
    const imgCover = Math.min(1, maxImg >= pageArea * 0.2 ? bigImg / pageArea : maxImg / pageArea);
    scanMode = !invertMode && imgCover >= 0.85 && visibleText === 0 && p90 < 0.975;
    if (!scanMode && !invertMode && darkFraction > 0.5) { free(page); pageReports.push({ page: i + 1, type: "already dark (kept)" }); continue; }

    onProgress({ page: i + 1, total: n, stage: scanMode ? "Processing scanned page" : "Converting page" });
    const c = pobj.get("Contents");
    let src = "";
    if (c.isArray()) for (let k = 0; k < c.length; k++) src += readStream(c.get(k)) + "\n";
    else if (!c.isNull()) src = readStream(c);

    const textPoints = [];
    rewriteStream(src, res, { ...ctx, analyze: true, textPoints, regions: [], stats: { ...stats } });
    ctx.regions = [];
    ctx.textPoints = textPoints;
    const body = rewriteStream(src, res, ctx);
    const mb = pobj.getInheritable("MediaBox");
    const [x0, y0, x1, y1] = [0, 1, 2, 3].map((k) => mb.get(k).asNumber());
    const bgOp = `q ${mapper.bg.map((v) => v.toFixed(4)).join(" ")} rg ${x0} ${y0} ${x1 - x0} ${y1 - y0} re f Q\n`;
    pobj.put("Contents", doc.addStream(latin1ToBytes(bgOp + "q\n" + body + "\nQ\n"), {}));
    rgbGroup(pobj);
    noOverprint(res);
    // comments, shapes, stamps, highlights and form fields are drawn from their own appearance streams
    stats.annots = (stats.annots ?? 0) + convertAnnotations(pobj, { doc, mapper, ctx, readStream, acroDA });
    free(page);
    pageReports.push({ page: i + 1, type: scanMode ? "scanned" : invertMode ? "inverted (manual)" : "digital" });
  }

  onProgress({ page: n, total: n, stage: "Saving" });
  const outBuf = doc.saveToBuffer("garbage=compact,compress=yes,encrypt=none");
  const bytes = outBuf.asUint8Array().slice();
  free(outBuf, doc, origDoc, srcBuf);
  if (stats.approxColor) warnings.push("Some spot colours were approximated.");
  return {
    bytes,
    report: { pages: n, ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, pageReports, warnings, stats },
  };
}
