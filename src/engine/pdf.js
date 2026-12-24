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
import { ConversionError } from "./errors.js";
import { CMYK_STEPS, rewriteStream, setCmykTable } from "./rewrite.js";
import { convertAnnotations } from "./annots.js";
import { bytesToLatin1, latin1ToBytes } from "./tokenizer.js";
import { buildLut, shrink, classify, classifyMasked, transform, _internal as IMG } from "./images.js";
import { processScan } from "./scan.js";
import { Points, Regions } from "./spatial.js";

/** Out of WASM memory (or an aborted engine): nothing more can be done with this file. */
const isFatal = (e) => e instanceof WebAssembly.RuntimeError || e instanceof RangeError || /memory|abort|malloc|alloc/i.test(String(e?.message ?? e));

/** Free WASM-side objects explicitly (finalizers run too late for large documents). */
const free = (...objs) => { for (const o of objs) try { o?.destroy?.(); } catch { /* already freed */ } };

/** Compression levels: resolution of images as drawn (dots per inch) and JPEG quality. */
const COMPRESSION = { balanced: { dpi: 150, quality: 75 }, small: { dpi: 100, quality: 55 } };
const SAVER_PIXELS = 4e6; // memory saver: larger images are reduced (A4 at about 200 dpi stays sharp)

export { ConversionError };

/** RGB values of a regular CMYK grid, converted by MuPDF (the same way it draws them). */
function cmykGrid(mupdf) {
  const N = CMYK_STEPS, pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceCMYK, [0, 0, N * N, N * N], false), p = pix.getPixels(), st = pix.getStride();
  for (let k = 0; k < N ** 4; k++) for (let d = 0, v = k; d < 4; d++, v = Math.floor(v / N)) p[Math.floor(k / (N * N)) * st + (k % (N * N)) * 4 + 3 - d] = Math.round(((v % N) * 255) / (N - 1));
  const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false), q = rgb.getPixels(), nc = rgb.getNumberOfComponents(), out = new Uint8Array(N ** 4 * 3);
  for (let k = 0; k < N ** 4; k++) { const i = Math.floor(k / (N * N)) * rgb.getStride() + (k % (N * N)) * nc; out.set([q[i], q[i + 1], q[i + 2]], k * 3); }
  free(rgb, pix);
  return out;
}
let cmykReady = false;

/**
 * MuPDF save options for the chosen compression and password. The full effort takes four times as long
 * for 5 % less (36 s instead of 10 s for a textbook with outlined text), so it is left to the compression option.
 */
export const saveOptions = ({ compress, outputPassword }) => "garbage=compact,compress=yes" + (COMPRESSION[compress] ? ",objstms=yes" : ",compression-effort=50")
  + (outputPassword ? `,encrypt=aes-256,user-password=${outputPassword},owner-password=${outputPassword}` : ",encrypt=none");

/**
 * @param {typeof import("mupdf")} mupdf
 * @param {Uint8Array} input
 * @param {{ theme: {bg: string, text: string}, password?: string, imageMode?: "smart"|"keep",
 *           pageModes?: Record<number, "auto"|"keep"|"invert">, cover?: "convert"|"keep-front"|"keep-both",
 *           photoDim?: number, compress?: "off"|"balanced"|"small", saveMemory?: boolean, outputPassword?: string,
 *           findUnsearchable?: boolean, only?: number, maxImagePixels?: number, onPage?: (doc: any, page: number) => any,
 *           onProgress?: (p: {page: number, total: number, stage: string}) => void,
 *           shouldCancel?: () => boolean }} options
 */
export function convertPdf(mupdf, input, options) {
  const owned = []; // the documents and the input: freed even when the conversion fails or is cancelled
  try { return convert(mupdf, input, options, owned); } finally { free(...owned); }
}

function convert(mupdf, input, options, owned) {
  const t0 = Date.now();
  const { theme, password, onProgress = () => {}, shouldCancel = () => false } = options;
  const imageMode = options.imageMode ?? "smart";
  const pageModes = { ...(options.pageModes ?? {}) };
  const photoDim = Math.min(1, Math.max(0.2, options.photoDim ?? 1)); // brightness of photos, 1 = unchanged
  const compress = COMPRESSION[options.compress] ?? null;
  const outputPassword = options.outputPassword ?? "";
  // MuPDF takes the save options as one comma-separated string
  if (/[,\x00-\x1f]/.test(outputPassword)) throw new ConversionError("bad-password", "The new password cannot contain a comma.");
  if (new TextEncoder().encode(outputPassword).length > 127) throw new ConversionError("bad-password", "The new password is too long.");

  let doc, origDoc, srcBuf;
  try {
    // one WASM-side copy of the input shared by both documents (saves the file size in memory)
    owned.push(srcBuf = new mupdf.Buffer(input));
    owned.unshift(doc = new mupdf.PDFDocument(srcBuf));
    owned.unshift(origDoc = new mupdf.PDFDocument(srcBuf));
  } catch (e) {
    if (isFatal(e)) throw e;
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
  if (!outputPassword && !doc.getTrailer().get("Encrypt").isNull()) warnings.push("The dark copy is not password-protected or restricted like the original.");
  if (doc.wasRepaired()) warnings.push("The PDF was damaged and has been repaired; check the result carefully.");

  if (!cmykReady) { setCmykTable(cmykGrid(mupdf)); cmykReady = true; }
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
  const ctx = { mapper, doc, stats, formCache: new Map(), patternCache: new Map(), fontCache: new Map(), type3Cache: new Map(), standardWidth, regions: new Regions(), formPoints: new Map(), variant: "", readStream, toBytes: latin1ToBytes, rgbGroup, noOverprint, convertImage: (ref, size, letters) => convertImage(ref, size, letters), flatColor: (ref) => flatColor(ref) };
  const replaced = new Map();
  /** Glyph width (in font sizes) of a standard font without /Widths. */
  const standardFonts = new Map();
  function standardWidth(name, code) {
    const base = /Courier/i.test(name) ? "Courier" : /Times/i.test(name) ? "Times-Roman" : /Bold/i.test(name) ? "Helvetica-Bold" : "Helvetica";
    let f = standardFonts.get(base);
    if (!f) { f = { font: new mupdf.Font(base), w: [] }; owned.push(f.font); standardFonts.set(base, f); }
    return (f.w[code] ??= f.font.advanceGlyph(f.font.encodeCharacter(code)));
  }
  const pageReports = [];
  let scanMode = false;
  let invertMode = false;
  let pictureScan = false; // the scanned page turned out to be a cover/plate: it stays a picture
  const badImages = new Set();

  /**
   * Converted copy of an image XObject, made when a converted page (or a form on it) draws the image.
   * The original stays as it is: the rewriter draws the copy under a new name, so a kept page, an
   * already-dark page or a soft mask that uses the same image (even through a shared resources
   * dictionary) is not changed, and images that the page does not draw are not processed at all.
   * Returns { newRef, sample } (newRef null when the image is kept), or null for stencil masks.
   */
  function convertImage(ref, size, letters) {
    try { return convertImageOrThrow(ref, size, letters); } catch (e) {
      if (isFatal(e)) throw e;
      if (ref.isIndirect()) badImages.add(ref.asIndirect()); // damaged or unsupported image: left as it is
      return null;
    }
  }

  const flats = new Map();
  /** Colour of a tiny image of one single colour (see paintFlat in rewrite.js), otherwise null. */
  function flatColor(ref) {
    if (scanMode || imageMode === "keep" || !ref.isIndirect()) return null;
    const num = ref.asIndirect();
    if (flats.has(num)) return flats.get(num);
    let color = null;
    const w = ref.get("Width"), h = ref.get("Height");
    if (w.isNumber() && h.isNumber() && w.asNumber() * h.asNumber() <= 16 && ref.get("ImageMask").toString() !== "true" && ref.get("SMask").isNull() && ref.get("Mask").isNull()) {
      try {
        const img = doc.loadImage(ref), pix = img.toPixmap(), rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false), p = rgb.getPixels();
        if (p.every((v, i) => Math.abs(v - p[i % 3]) <= 2)) color = [p[0] / 255, p[1] / 255, p[2] / 255];
        free(img, pix, rgb);
      } catch (e) { if (isFatal(e)) throw e; } // damaged: handled by convertImage
    }
    flats.set(num, color);
    return color;
  }

  function convertImageOrThrow(ref, size = 0, letters = false) {
    if (!ref.isIndirect() || ref.get("ImageMask").toString() === "true") return null;
    const num = ref.asIndirect();
    // Layered scans (MRC: archive.org, Acrobat, ABBYY) draw the ink as a dark image through a mask on
    // top of a paper image: the ink layer is recoloured and keeps its mask, only the paper is a "scan".
    const layer = scanMode && (ref.get("SMask").isStream() || ref.get("Mask").isStream());
    const cls0 = layer ? (pictureScan ? "photo" : "layer") : scanMode ? "scan" : invertMode || (letters && imageMode !== "keep") ? "diagram" : imageMode === "keep" ? "photo" : "auto";
    const key = num + "|" + cls0;
    const hit = replaced.get(key);
    if (hit) return hit;
    const obj = ref; // never resolve(): it breaks stream objects on save (see rewrite.js)
    const img = doc.loadImage(ref);
    let pix = img.toPixmap();
    const maskImg = img.getMask();
    const maskPix = maskImg ? maskImg.toPixmap() : null;
    free(maskImg, img);
    if (pix.getColorSpace()?.getName?.() !== "DeviceRGB" || pix.getNumberOfComponents() !== 3) {
      const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, true);
      free(pix);
      pix = rgb;
    }
    let w = pix.getWidth(), h = pix.getHeight(), reduced = false;
    const nc = pix.getStride() / w;
    // visibility of every pixel (soft mask, stencil mask or colour-key mask), at the image's size
    let alpha = null;
    if (maskPix) {
      const mw = maskPix.getWidth(), mh = maskPix.getHeight(), mn = maskPix.getNumberOfComponents(), ms = maskPix.getStride(), mp = maskPix.getPixels();
      alpha = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0, row = Math.floor((y * mh) / h) * ms; x < w; x++) alpha[y * w + x] = mp[row + Math.floor((x * mw) / w) * mn];
      free(maskPix);
    }
    // compression / memory saver: fewer pixels, for the resolution the image is drawn at
    const target = Math.min(compress && size > 0 ? (size / 72) * compress.dpi / Math.max(w, h) : 1, Math.sqrt(Math.min(options.saveMemory ? SAVER_PIXELS : Infinity, options.maxImagePixels ?? Infinity) / (w * h)));
    if (target < 0.9 && Math.min(w, h) * target >= 16) {
      const W = Math.round(w * target), H = Math.round(h * target);
      const small = shrink(pix.getPixels(), w, h, nc, W, H);
      if (alpha) alpha = shrink(alpha, w, h, 1, W, H);
      free(pix);
      pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], nc === 4);
      pix.getPixels().set(small);
      w = W; h = H; reduced = true;
    }
    const px = pix.getPixels();
    if (!alpha && nc === 4) { // colour key: transparent pixels are (0,0,0,0)
      alpha = new Uint8Array(w * h);
      for (let k = 0; k < w * h; k++) alpha[k] = px[k * 4 + 3];
    }
    const masked = alpha ? classifyMasked(px, w, h, nc, alpha) : null;
    let cls = cls0 === "auto" ? (masked ?? classify(px, w, h, nc)).cls : cls0 === "layer" ? "diagram" : cls0;
    let sample, newRef = null;
    if (cls === "scan") {
      pictureScan = !!processScan(px, w, h, nc, mapper, lut, IMG.lutApply, { photoDim: 0.9 * photoDim, pictureDim: 0.85 * photoDim }).picturePage;
      const ni = new mupdf.Image(pix.asJPEG(compress?.quality ?? 82));
      newRef = doc.addImage(ni);
      free(ni);
      sample = () => ({ color: mapper.bg, changed: true });
    } else if (cls !== "photo") {
      sample = transform(px, w, h, nc, cls, lut, { ref: masked?.ref, photoDim: 0.92 * photoDim });
      if (nc === 4) for (let k = 0; k < w * h; k++) if (!alpha[k]) px[k * 4] = px[k * 4 + 1] = px[k * 4 + 2] = 0; // stays premultiplied
      const wasJpeg = nc === 3 && /DCTDecode/.test(obj.get("Filter").toString());
      const ni = wasJpeg ? new mupdf.Image(pix.asJPEG(compress?.quality ?? 88)) : new mupdf.Image(pix);
      newRef = doc.addImage(ni);
      free(ni);
      const smask = obj.get("SMask"); if (!smask.isNull()) newRef.put("SMask", smask);
      // an explicit stencil mask (a stream) still fits the new image; a colour-key mask (an array of
      // sample ranges) does not, because the colours have changed
      const mask = obj.get("Mask"); if (mask.isIndirect()) newRef.put("Mask", mask);
    } else {
      sample = transform(px, w, h, nc, "keep", lut);
      // a photo stays as it is, unless photos are dimmed or the file is to become smaller
      if (nc === 3 && !(alpha && photoDim === 1) && (photoDim < 1 || (compress && (reduced || (ref.isStream() && w * h > 40000))))) {
        if (photoDim < 1) for (let i = 0; i < w * h * nc; i++) px[i] *= photoDim;
        const jpeg = pix.asJPEG(compress?.quality ?? 88).slice();
        const raw = ref.readRawStream(), before = raw.length;
        free(raw);
        if (photoDim < 1 || jpeg.length < before * 0.9) {
          const ni = new mupdf.Image(jpeg);
          newRef = doc.addImage(ni);
          free(ni);
          const smask = obj.get("SMask"); if (!smask.isNull()) newRef.put("SMask", smask);
          const mask = obj.get("Mask"); if (mask.isIndirect()) newRef.put("Mask", mask);
        }
      }
    }
    free(pix);
    if (alpha) { // text over a see-through part has what lies below the image behind it
      const inner = sample;
      sample = (u, v) => (alpha[Math.min(h - 1, Math.max(0, Math.floor(v * h))) * w + Math.min(w - 1, Math.max(0, Math.floor(u * w)))] < 128 ? null : inner(u, v));
    }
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
  const failedPages = [], unsearchable = [];
  // XObject dictionaries of the pages: which entries the converted pages still draw (see dropUnused)
  const xobjects = new Map();
  /** used: { names, all } of a converted page; null: the page still draws its original content. */
  function noteXObjects(pobj, used) {
    let owner = pobj;
    for (let k = 0; k < 50 && owner.get("Resources").isNull() && owner.get("Parent").isDictionary(); k++) owner = owner.get("Parent");
    const res = owner.get("Resources"), xo = res.isDictionary() ? res.get("XObject") : null;
    if (!xo?.isDictionary()) return;
    const shared = xo.isIndirect() ? xo.asIndirect() : res.isIndirect() ? res.asIndirect() : null;
    const key = shared ?? "in " + owner.asIndirect();
    let e = xobjects.get(key);
    if (!e) xobjects.set(key, (e = { xo, shared, names: new Set(), all: false }));
    if (!used || used.all) e.all = true; else for (const v of used.names) e.names.add(v);
  }
  /**
   * Converted images and forms are drawn under new names. The originals that no page draws any more
   * are taken out of the dictionaries, otherwise the file would contain every image twice.
   */
  function dropUnused() {
    const shared = new Set([...xobjects.values()].filter((e) => !e.all && e.shared !== null).map((e) => e.shared));
    if (shared.size) { // also used by forms, patterns or fonts? then everything stays
      for (let k = 1; k < doc.countObjects(); k++) {
        const o = doc.newIndirect(k);
        if (!o.isDictionary() && !o.isStream()) continue;
        const res = o.get("Resources");
        if (!res.isDictionary() || o.get("Type").toString() === "/Page" || o.get("Type").toString() === "/Pages") continue;
        const xo = res.get("XObject");
        for (const x of [res, xo]) if (x.isIndirect()) shared.delete(x.asIndirect());
      }
    }
    for (const e of xobjects.values()) {
      if (e.all || (e.shared !== null && !shared.has(e.shared))) continue;
      const unused = [];
      e.xo.forEach((_, name) => { if (!e.names.has(name)) unused.push(name); });
      for (const name of unused) e.xo.delete(name);
    }
  }
  let converted = null; // names used by the page that was just converted; null when it was left as it is
  /** Convert page i (0-based) in place; returns its type for the report. */
  function convertPage(i, page) {
    const pobj = page.getObject();
    const res = pobj.getInheritable("Resources");
    const mode = pageModes[i + 1] ?? "auto";
    const keep = mode === "keep";
    if (keep && !options.findUnsearchable) return coverPages.has(i + 1) ? "kept (cover)" : "kept (manual)";

    const opage = origDoc.loadPage(i);
    const { darkFraction, p90 } = pageLuma(i);
    const b = opage.getBounds();
    const pageArea = (b[2] - b[0]) * (b[3] - b[1]);
    // Image coverage: scanners and PDF tools often store one page as several strips, so large images
    // are summed. Text: only painted text counts; the invisible OCR layer of a searchable scan
    // (render mode 3) reaches the device as ignoreText and is not visible text.
    let maxImg = 0, bigImg = 0, visibleText = 0, hiddenText = 0, shapes = 0;
    const dev = new mupdf.Device({
      fillImage(img, m) {
        const a = Math.abs(m[0] * m[3] - m[1] * m[2]);
        maxImg = Math.max(maxImg, a);
        if (a >= pageArea * 0.05) bigImg += a;
      },
      fillPath() { shapes++; },
      fillText() { visibleText++; },
      strokeText() { visibleText++; },
      ignoreText() { hiddenText++; },
    });
    opage.run(dev, mupdf.Matrix.identity);
    dev.close(); free(dev, opage);

    pictureScan = false;
    invertMode = mode === "invert";
    const imgCover = Math.min(1, maxImg >= pageArea * 0.2 ? bigImg / pageArea : maxImg / pageArea);
    // a picture of a page without any text: worth reading with OCR
    if (visibleText + hiddenText === 0 && imgCover >= 0.4) unsearchable.push(i + 1);
    if (keep) return coverPages.has(i + 1) ? "kept (cover)" : "kept (manual)";
    scanMode = !invertMode && imgCover >= 0.85 && visibleText === 0 && shapes < 30 && p90 < 0.975; // many shapes: a designed page whose letters are outlines
    if (!scanMode && !invertMode && darkFraction > 0.5) return "already dark (kept)";

    ctx.variant = scanMode ? "scan" : invertMode ? "invert" : ""; // forms and patterns contain images: one version per mode
    onProgress({ page: i + 1, total: n, stage: scanMode ? "Processing scanned page" : "Converting page" });
    const c = pobj.get("Contents");
    let src = "";
    // missing parts are skipped, like viewers do
    if (c.isArray()) for (let k = 0; k < c.length; k++) { if (c.get(k).isStream()) src += readStream(c.get(k)) + "\n"; }
    else if (c.isStream()) src = readStream(c);

    const textPoints = new Points();
    rewriteStream(src, res, { ...ctx, analyze: true, textPoints, regions: new Regions(), stats: { ...stats } });
    ctx.regions = new Regions();
    ctx.textPoints = textPoints;
    ctx.links = linkRects(pobj);
    ctx.used = { res, names: new Set(), all: false };
    const body = rewriteStream(src, res, ctx);
    converted = ctx.used;
    ctx.used = null; // annotations have resources of their own
    const mb = pobj.getInheritable("MediaBox");
    const [x0, y0, x1, y1] = mb.isArray() && mb.length === 4 ? [0, 1, 2, 3].map((k) => mb.get(k).asNumber()) : [0, 0, 612, 792]; // no page size: US Letter
    const bgOp = `q ${mapper.bg.map((v) => v.toFixed(4)).join(" ")} rg ${x0} ${y0} ${x1 - x0} ${y1 - y0} re f Q\n`;
    pobj.put("Contents", doc.addStream(latin1ToBytes(bgOp + "q\n" + body + "\nQ\n"), {}));
    rgbGroup(pobj);
    noOverprint(res);
    // comments, shapes, stamps, highlights and form fields are drawn from their own appearance streams
    stats.annots = (stats.annots ?? 0) + convertAnnotations(pobj, { doc, mapper, ctx, readStream, acroDA });
    return scanMode ? "scanned" : invertMode ? "inverted (manual)" : "digital";
  }
  /** Link areas of a page (PDF space), for the theme's link colour. */
  const linkRects = (pobj) => {
    const annots = pobj.get("Annots"), list = [];
    if (!mapper.link || !annots.isArray()) return null;
    for (let k = 0; k < annots.length; k++) {
      const a = annots.get(k), q = a.isDictionary() && a.get("Subtype").toString() === "/Link" ? a.get("Rect") : null;
      if (!q?.isArray() || q.length !== 4) continue;
      const v = [0, 1, 2, 3].map((j) => q.get(j).asNumber());
      list.push([Math.min(v[0], v[2]) - 1, Math.min(v[1], v[3]) - 1, Math.max(v[0], v[2]) + 1, Math.max(v[1], v[3]) + 1]);
    }
    return list.length ? list : null;
  };
  // live preview: only one page is converted and handed over; nothing is saved
  if (options.only !== undefined) {
    const i = Math.min(n - 1, Math.max(0, options.only)), page = doc.loadPage(i);
    let type;
    try { type = convertPage(i, page); } finally { free(page); }
    return { type, pages: n, result: options.onPage(doc, i) };
  }
  for (let i = 0; i < n; i++) {
    if (shouldCancel()) throw new ConversionError("cancelled", "Conversion cancelled.");
    onProgress({ page: i + 1, total: n, stage: "Analysing page" });
    const page = doc.loadPage(i);
    converted = null;
    try {
      pageReports.push({ page: i + 1, type: convertPage(i, page) });
      noteXObjects(page.getObject(), converted);
    } catch (e) {
      noteXObjects(page.getObject(), null);
      if (isFatal(e)) throw e;
      // one damaged page must not cost the user the whole document
      failedPages.push(i + 1);
      pageReports.push({ page: i + 1, type: "kept (damaged)" });
    } finally { free(page); }
    // decoded images and fonts of finished pages are not needed any more
    if (options.saveMemory) mupdf.emptyStore();
  }
  if (failedPages.length === n) throw new ConversionError("corrupt", "None of the pages could be converted. The PDF may be damaged.");
  if (failedPages.length) warnings.push(`${failedPages.length === 1 ? "Page" : "Pages"} ${failedPages.slice(0, 10).join(", ")}${failedPages.length > 10 ? "…" : ""} could not be converted (damaged) and stayed as in the original.`);
  if (badImages.size) warnings.push(badImages.size === 1 ? "1 damaged image was left unchanged." : `${badImages.size} damaged images were left unchanged.`);

  onProgress({ page: n, total: n, stage: "Saving" });
  dropUnused();
  const outBuf = doc.saveToBuffer(saveOptions({ compress: options.compress, outputPassword }));
  const bytes = outBuf.asUint8Array().slice();
  free(outBuf);
  if (stats.approxColor) warnings.push("Some spot colours were approximated.");
  return {
    bytes,
    report: { pages: n, ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, pageReports, warnings, stats, unsearchable },
  };
}
