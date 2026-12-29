// PDF -> Dark PDF conversion (environment-agnostic: runs in a Web Worker and in Node).
//
//   const { bytes, report } = await convertPdf(mupdf, inputBytes, { theme, password, onProgress });
//
// Per page, the analyser picks one of:
//   - "scanned": images (one, or several strips) cover >= 85% of the page, no visible text (an
//                invisible OCR layer does not count), paper not pure white
//   - "already-dark": > 50% dark pixels -> left untouched
//   - "digital": vector content-stream rewrite + per-image policies

import { createLightMapper, createMapper } from "./color.js";
import { ConversionError } from "./errors.js";
import { CMYK_STEPS, copyDict, rewriteStream, setCmykTable } from "./rewrite.js";
import { convertAnnotations } from "./annots.js";
import { bytesToLatin1, latin1ToBytes } from "./tokenizer.js";
import { buildLut, shrink, classify, classifyMasked, transform, sampler, _internal as IMG } from "./images.js";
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
/**
 * A PDF that was cut off inside its closing table (an interrupted download) cannot be opened, although every
 * page is still there. Without the broken tail MuPDF rebuilds the table from the objects.
 * @returns the file up to its last complete object, or null when there is nothing to cut
 */
export function withoutBrokenTail(input) {
  const find = (word, from) => { outer: for (let i = from; i >= 0; i--) { for (let k = 0; k < word.length; k++) if (input[i + k] !== word.charCodeAt(k)) continue outer; return i; } return -1; };
  const head = String.fromCharCode(...input.subarray(0, 1024));
  if (!head.includes("%PDF-")) return null;
  const end = find("endobj", input.length - 6);
  return end > 0 && end + 6 < input.length ? input.subarray(0, end + 6) : null;
}

/**
 * A page tree may list one page object several times (the same sheet repeated). Each place gets an object of
 * its own: otherwise the page would be converted twice, and a turn or a mode of one would change the others.
 */
function separateRepeatedPages(doc) {
  const seen = new Set();
  const walk = (node, depth) => {
    const kids = node.get("Kids");
    if (!kids.isArray() || depth > 40) return;
    for (let k = 0; k < kids.length; k++) {
      const kid = kids.get(k);
      if (!kid.isIndirect() || !kid.isDictionary()) continue;
      const num = kid.asIndirect();
      if (kid.get("Kids").isArray()) { if (!seen.has(num)) { seen.add(num); walk(kid, depth + 1); } continue; }
      if (!seen.has(num)) { seen.add(num); continue; }
      const copy = copyDict(doc, kid, ["Annots"]), annots = kid.get("Annots");
      copy.put("Parent", node);
      if (annots.isArray()) {
        const list = doc.newArray();
        for (let i = 0; i < annots.length; i++) if (annots.get(i).isDictionary()) list.push(doc.addObject(copyDict(doc, annots.get(i))));
        copy.put("Annots", list);
      }
      kids.put(k, doc.addObject(copy));
    }
  };
  const root = doc.getTrailer().get("Root").get("Pages");
  if (root.isDictionary()) walk(root, 0);
}

const isTrue = (o) => o.isBoolean() && o.asBoolean(); // also through a reference
/**
 * doc.loadImage() of MuPDF.js 1.28.6 counts the image once too often, so destroy() alone never frees it (the
 * constructor takes a reference of its own). The same goes for image.getMask().
 */
function loadImage(doc, ref) {
  const img = doc.loadImage(ref);
  img.constructor._drop(img.pointer);
  return img;
}

export function convertPdf(mupdf, input, options) {
  const steps = convertPdfSteps(mupdf, input, options);
  for (;;) { const r = steps.next(); if (r.done) return r.value; }
}

/**
 * The same conversion in steps: yields the number (0-based) of each page before it is converted, so that a
 * worker can wait there for images that helpers prepare ahead (options.imageCache: { take(key) }).
 * A helper converts only options.pages, reports every prepared image through options.collect(key, entry)
 * and saves nothing.
 */
export function* convertPdfSteps(mupdf, input, options) {
  const owned = []; // the documents and the input: freed even when the conversion fails or is cancelled
  try { return yield* convert(mupdf, input, options, owned); } finally { free(...owned); }
}

function* convert(mupdf, input, options, owned) {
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
    const open = (bytes) => {
      owned.push(srcBuf = new mupdf.Buffer(bytes));
      owned.unshift(doc = new mupdf.PDFDocument(srcBuf));
      owned.unshift(origDoc = new mupdf.PDFDocument(srcBuf));
    };
    try { open(input); } catch (e) {
      const cut = isFatal(e) ? null : withoutBrokenTail(input);
      if (!cut) throw e;
      free(...owned.splice(0)); doc = origDoc = undefined;
      open(cut);
    }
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

  const pagesOf = doc.getTrailer().get("Root");
  if (!pagesOf.isDictionary() || !pagesOf.get("Pages").isDictionary()) throw new ConversionError("corrupt", "No pages were found in this PDF. It may be damaged.");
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
  // optional content (layers) that is switched off when the file is opened: nothing drawn on it is seen
  const ocp = doc.getTrailer().get("Root").get("OCProperties"), config = ocp.isDictionary() ? ocp.get("D") : null, refs = (a) => new Set(a?.isArray() ? [...Array(a.length).keys()].map((k) => a.get(k).asIndirect()) : []);
  const allOff = !!config?.isDictionary() && config.get("BaseState").isName() && config.get("BaseState").asName() === "OFF";
  const layersOff = refs(config?.isDictionary() ? config.get("OFF") : null), layersOn = refs(config?.isDictionary() ? config.get("ON") : null);
  const hiddenLayer = (oc) => {
    if (!config || !oc?.isDictionary()) return false;
    const groups = oc.get("OCGs");
    if (groups.isNull()) { const k = oc.asIndirect(); return allOff ? !layersOn.has(k) : layersOff.has(k); }
    const off = (groups.isArray() ? [...Array(groups.length).keys()].map((k) => groups.get(k)) : [groups]).filter((g) => g.isDictionary()).map((g) => hiddenLayer(g));
    if (!off.length) return false;
    const p = oc.get("P").isName() ? oc.get("P").asName() : "AnyOn"; // when it is visible
    return p === "AllOn" ? off.includes(true) : p === "AnyOff" ? !off.includes(true) : p === "AllOff" ? off.includes(false) : !off.includes(false);
  };
  const ctx = { mapper, doc, stats, hiddenLayer, runs: new Map(), formCache: new Map(), patternCache: new Map(), fontCache: new Map(), type3Cache: new Map(), standardWidth, regions: new Regions(), formPoints: new Map(), variant: "", readStream, toBytes: latin1ToBytes, rgbGroup, convertImage: (ref, size, letters) => convertImage(ref, size, letters), flatColor: (ref) => flatColor(ref) };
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
    if (w.isNumber() && h.isNumber() && w.asNumber() * h.asNumber() <= 16 && !isTrue(ref.get("ImageMask")) && ref.get("SMask").isNull() && ref.get("Mask").isNull()) {
      try {
        const img = loadImage(doc, ref), pix = img.toPixmap(), rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false), p = rgb.getPixels();
        if (p.every((v, i) => Math.abs(v - p[i % 3]) <= 2)) color = [p[0] / 255, p[1] / 255, p[2] / 255];
        free(img, pix, rgb);
      } catch (e) { if (isFatal(e)) throw e; } // damaged: handled by convertImage
    }
    flats.set(num, color);
    return color;
  }

  function convertImageOrThrow(ref, size = 0, letters = false) {
    if (!ref.isIndirect() || isTrue(ref.get("ImageMask"))) return null;
    const num = ref.asIndirect();
    // Layered scans (MRC: archive.org, Acrobat, ABBYY) draw the ink as a dark image through a mask on
    // top of a paper image: the ink layer is recoloured and keeps its mask, only the paper is a "scan".
    const layer = scanMode && (ref.get("SMask").isStream() || ref.get("Mask").isStream());
    const cls0 = layer ? (pictureScan ? "photo" : "layer") : scanMode ? "scan" : invertMode || (letters && imageMode !== "keep") ? "diagram" : imageMode === "keep" ? "photo" : "auto";
    const key = num + "|" + cls0;
    const hit = replaced.get(key);
    // an image that was made smaller for a small drawing is made again when it is drawn larger later on
    if (hit && !(hit.fitted && size > hit.fitted * 1.1)) { if (hit.pictureScan !== undefined) pictureScan = hit.pictureScan; return hit; }
    // what the result depends on besides the image itself: its class and, when the file is made smaller, its size
    const full = key + "|" + (compress ? Math.round(size * 100) : 0);
    const ahead = options.imageCache?.take(full);
    if (ahead) return placeImage(ref, key, ahead, null, size);
    const { e, live } = prepareImage(ref, cls0, size);
    options.collect?.(full, e);
    return placeImage(ref, key, e, live, size);
  }

  /** The first half: decode the image, decide what it is and work out its new pixels. Changes nothing in the document. */
  function prepareImage(ref, cls0, size) {
    const img = loadImage(doc, ref);
    let pix = img.toPixmap(), borrowed = true; // these pixels belong to MuPDF's cache: other drawings of the image use them
    const maskImg = img.getMask();
    if (maskImg) maskImg.constructor._drop(maskImg.pointer); // see loadImage()
    const maskPix = maskImg ? maskImg.toPixmap() : null;
    free(maskImg, img);
    if (pix.getColorSpace()?.getName?.() !== "DeviceRGB" || pix.getNumberOfComponents() !== 3) {
      const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, true);
      free(pix);
      pix = rgb; borrowed = false;
    }
    let w = pix.getWidth(), h = pix.getHeight(), reduced = false, fitted = false;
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
    const fit = compress && size > 0 ? (size / 72) * compress.dpi / Math.max(w, h) : 1;
    const target = Math.min(fit, Math.sqrt(Math.min(options.saveMemory ? SAVER_PIXELS : Infinity, options.maxImagePixels ?? Infinity) / (w * h)));
    if (target < 0.9 && Math.min(w, h) * target >= 16) {
      const W = Math.round(w * target), H = Math.round(h * target);
      const small = shrink(pix.getPixels(), w, h, nc, W, H);
      if (alpha) alpha = shrink(alpha, w, h, 1, W, H);
      free(pix);
      pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], nc === 4);
      pix.getPixels().set(small);
      w = W; h = H; reduced = true; fitted = fit <= target; borrowed = false;
    }
    if (borrowed) {
      const own = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], nc === 4);
      own.getPixels().set(pix.getPixels());
      free(pix);
      pix = own;
    }
    const px = pix.getPixels();
    if (!alpha && nc === 4) { // colour key: transparent pixels are (0,0,0,0)
      alpha = new Uint8Array(w * h);
      for (let k = 0; k < w * h; k++) alpha[k] = px[k * 4 + 3];
    }
    const masked = alpha ? classifyMasked(px, w, h, nc, alpha) : null;
    const judged = cls0 === "auto" ? masked ?? classify(px, w, h, nc) : null;
    const small = judged && !masked ? judged.down : undefined; // the small copy classify() made of these pixels
    let cls = judged ? judged.cls : cls0 === "layer" ? "diagram" : cls0;
    const e = { made: null, masks: false, scan: false, fitted, // fitted: made smaller for the size it is drawn at
       before: null, after: null, alpha: null, w: 0, h: 0 };
    let live = null;
    if (cls === "scan") {
      e.pictureScan = !!processScan(px, w, h, nc, mapper, lut, IMG.lutApply, { photoDim: 0.9 * photoDim, pictureDim: 0.85 * photoDim }).picturePage;
      e.made = { jpeg: pix.asJPEG(compress?.quality ?? 82).slice() };
      e.scan = true;
    } else if (cls !== "photo") {
      const s = transform(px, w, h, nc, cls, lut, { ref: masked?.ref, photoDim: 0.92 * photoDim, before: small });
      e.before = s.before; e.after = s.after;
      if (nc === 4) for (let k = 0; k < w * h; k++) if (!alpha[k]) px[k * 4] = px[k * 4 + 1] = px[k * 4 + 2] = 0; // stays premultiplied
      const wasJpeg = nc === 3 && /DCTDecode/.test(ref.get("Filter").toString());
      if (wasJpeg) e.made = { jpeg: pix.asJPEG(compress?.quality ?? 88).slice() };
      else if (options.collect) e.made = { raw: px.slice(), w, h, alpha: nc === 4 }; // a helper hands the pixels over
      else { e.made = { pix: true }; live = pix; }
      e.masks = true;
    } else {
      const s = transform(px, w, h, nc, "keep", lut, { before: small });
      e.before = s.before; e.after = s.after;
      // a photo stays as it is, unless photos are dimmed or the file is to become smaller
      if (nc === 3 && !(alpha && photoDim === 1) && (photoDim < 1 || (compress && (reduced || (ref.isStream() && w * h > 40000))))) {
        if (photoDim < 1) for (let i = 0; i < w * h * nc; i++) px[i] *= photoDim;
        const jpeg = pix.asJPEG(compress?.quality ?? 88).slice();
        const raw = ref.readRawStream(), before = raw.length;
        free(raw);
        if (photoDim < 1 || jpeg.length < before * 0.9) { e.made = { jpeg }; e.masks = true; }
      }
    }
    if (!live) free(pix);
    if (alpha) { e.alpha = alpha; e.w = w; e.h = h; }
    return { e, live };
  }

  // MuPDF stores equal pixels once, whatever mask belongs to them: an image that needs another mask (or layer) than
  // the stored one gets an object of its own
  const stored = new Map(), firstOwn = doc.countObjects(), plainMasks = new Map();
  const EXTRAS = ["OC", "StructParent", "Interpolate", "Intent", "Metadata", "Name", "ID"];
  function ownImage(ref, extras) {
    const num = ref.asIndirect(), id = Object.entries(extras).map(([k, v]) => k + (v.isIndirect() ? v.asIndirect() + "R" : v.toString())).join(" "), key = num + "|" + id;
    if (stored.has(key)) return stored.get(key);
    let own = ref;
    if (stored.has(num) || num < firstOwn) {
      const raw = ref.readRawStream();
      own = doc.addRawStream(raw, copyDict(doc, ref, ["Length", "Mask", ...EXTRAS, ...(extras.SMask || stored.get(num)?.smask ? ["SMask"] : [])]));
      free(raw);
    } else stored.set(num, { smask: !!extras.SMask });
    for (const [k, v] of Object.entries(extras)) own.put(k, v);
    stored.set(key, own);
    return own;
  }
  /** A soft mask without /Matte: the colours of the new image are not mixed with a background colour any more. */
  function plainMask(smask) {
    if (!smask.isIndirect() || smask.get("Matte").isNull()) return smask;
    const num = smask.asIndirect();
    if (!plainMasks.has(num)) { const raw = smask.readRawStream(); plainMasks.set(num, doc.addRawStream(raw, copyDict(doc, smask, ["Length", "Matte"]))); free(raw); }
    return plainMasks.get(num);
  }

  /**
   * The second half: put the prepared image into the document. The entry comes from prepareImage() just
   * now, or from a helper worker that prepared it ahead (options.imageCache); both give the same file.
   */
  function placeImage(ref, key, e, live, size) {
    const obj = ref; // never resolve(): it breaks stream objects on save (see rewrite.js)
    let newRef = null;
    if (e.pictureScan !== undefined) pictureScan = e.pictureScan;
    if (e.made) {
      let ni;
      if (e.made.jpeg) ni = new mupdf.Image(e.made.jpeg);
      else if (live) { ni = new mupdf.Image(live); free(live); }
      else {
        const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, e.made.w, e.made.h], e.made.alpha);
        pix.getPixels().set(e.made.raw);
        ni = new mupdf.Image(pix);
        free(pix);
      }
      newRef = doc.addImage(ni);
      free(ni);
      const extras = {};
      if (e.masks) {
        const smask = obj.get("SMask"); if (!smask.isNull()) extras.SMask = plainMask(smask);
        // an explicit stencil mask (a stream) still fits the new image; a colour-key mask (an array of
        // sample ranges) does not, because the colours have changed
        const mask = obj.get("Mask"); if (mask.isIndirect()) extras.Mask = mask;
      }
      // keep what the image means apart from its pixels: optional-content layer, tagged-PDF link,
      // smoothing and rendering intent
      for (const k of EXTRAS) { const v = obj.get(k); if (!v.isNull()) extras[k] = v; }
      newRef = ownImage(newRef, extras);
    }
    let sample = e.scan ? () => ({ color: mapper.bg, changed: true }) : sampler(e.before, e.after);
    if (e.alpha) { // text over a see-through part has what lies below the image behind it
      const inner = sample, { alpha, w, h } = e;
      sample = (u, v) => (alpha[Math.min(h - 1, Math.max(0, Math.floor(v * h))) * w + Math.min(w - 1, Math.max(0, Math.floor(u * w)))] < 128 ? null : inner(u, v));
    }
    const r = { newRef, sample, fitted: e.fitted ? size : 0, pictureScan: e.pictureScan };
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
    let half = 0, median = 0; for (let v = 0; v < 256; v++) { half += hist[v]; if (half >= tot / 2) { median = v; break; } }
    return { darkFraction: dark / tot, p90: p90 / 255, median: median / 255 };
  }

  separateRepeatedPages(doc);
  let n = 0;
  try { n = doc.countPages(); } catch (e) { if (isFatal(e)) throw e; }
  if (n < 1) throw new ConversionError("corrupt", "No pages were found in this PDF. It may be damaged.");
  // Changes to single pages: { remove, rotate (90, 180, 270), keep: areas left as in the original }.
  // An area is [x0, y0, x1, y1] in fractions of the page as it is shown before any rotation.
  const pageEdits = options.pageEdits ?? {};
  const removed = (p) => !!pageEdits[p]?.remove;
  const turn = (i) => {
    const deg = pageEdits[i + 1]?.rotate;
    if (!deg) return;
    const pobj = doc.findPage(i), cur = pobj.getInheritable("Rotate");
    pobj.put("Rotate", ((((cur.isNumber() ? cur.asNumber() : 0) + deg) % 360) + 360) % 360);
  };
  /** The kept areas of a page as closed paths (PDF user space). */
  function areaPaths(i, page, bounds) {
    const areas = (pageEdits[i + 1]?.keep ?? []).filter((a) => Array.isArray(a) && a.length === 4 && a.every(Number.isFinite));
    // page space of the viewer (top left origin) -> PDF user space
    const [a, b, c, d, e, f] = page.getTransform(), det = a * d - b * c || 1;
    const toPdf = (x, y) => { const u = x - e, v = y - f; return [(d * u - c * v) / det, (a * v - b * u) / det]; };
    const n4 = (v) => (Math.round(v * 1000) / 1000).toString();
    return areas.map(([ax0, ay0, ax1, ay1]) => {
      const X = (t) => bounds[0] + Math.min(1, Math.max(0, t)) * (bounds[2] - bounds[0]), Y = (t) => bounds[1] + Math.min(1, Math.max(0, t)) * (bounds[3] - bounds[1]);
      const pts = [[X(ax0), Y(ay0)], [X(ax1), Y(ay0)], [X(ax1), Y(ay1)], [X(ax0), Y(ay1)]].map(([x, y]) => toPdf(x, y).map(n4).join(" "));
      return `${pts[0]} m ${pts[1]} l ${pts[2]} l ${pts[3]} l h`;
    });
  }
  /** Draw the original page again inside the kept areas, on top of the converted page. */
  function keepAreas(i, page, pobj, res, src, bounds) {
    const paths = areaPaths(i, page, bounds);
    if (!paths.length) return "";
    const fm = doc.newDictionary();
    fm.put("Type", doc.newName("XObject")); fm.put("Subtype", doc.newName("Form"));
    const bb = doc.newArray(); [-32000, -32000, 32000, 32000].forEach((v) => bb.push(v)); fm.put("BBox", bb);
    let r = res;
    if (!r.isDictionary()) { r = doc.newDictionary(); pobj.put("Resources", r); }
    // the page and the form share the resources: as one object of its own (a dictionary written into both
    // would have its references renumbered twice when the file is saved)
    if (!r.isIndirect()) { r = doc.addObject(r); pobj.put("Resources", r); }
    fm.put("Resources", r);
    const form = doc.addStream(latin1ToBytes(src), fm);
    let xo = r.get("XObject");
    if (!xo.isDictionary()) { xo = doc.newDictionary(); r.put("XObject", xo); }
    const name = "DkOrig" + (i + 1);
    xo.put(name, form);
    // white paper first: the original page has none of its own
    return paths.map((path) => `\nq ${path} W n 1 g ${path} f /${name} Do Q`).join("");
  }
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
        if (!res.isDictionary() || ["Page", "Pages"].includes(o.get("Type").isName() ? o.get("Type").asName() : "")) continue;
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
  /**
   * The other direction, for printing: a dark page becomes a light one. Nothing is rewritten. The page is
   * drawn twice, once as it is and once inverted (Difference with white) and brightened until its
   * background is white (ColorDodge); the second drawing gives only its lightness (Luminosity), so colours
   * keep their hue. Photos would turn into negatives: they are drawn once more, unchanged, on top.
   */
  function lightenPage(i, page) {
    const mode = pageModes[i + 1] ?? "auto";
    if (options.findUnsearchable) measurePage(i);
    if (mode === "keep") return coverPages.has(i + 1) ? "kept (cover)" : "kept (manual)";
    const { darkFraction, median } = pageLuma(i);
    if (darkFraction <= 0.5 && mode !== "invert") return "already light (kept)";
    onProgress({ page: i + 1, total: n, stage: "Making page light" });
    const pobj = page.getObject(), c = pobj.get("Contents");
    let src = "";
    if (c.isArray()) for (let k = 0; k < c.length; k++) { if (c.get(k).isStream()) src += readStream(c.get(k)) + "\n"; }
    else if (c.isStream()) src = readStream(c);
    let res = pobj.getInheritable("Resources");
    if (!res.isDictionary()) res = doc.newDictionary();
    if (!res.isIndirect()) res = doc.addObject(res);
    const dict = (entries) => { const d = doc.newDictionary(); for (const [k, v] of Object.entries(entries)) d.put(k, typeof v === "string" ? doc.newName(v) : v); return d; };
    const arr = (list) => { const a = doc.newArray(); list.forEach((v) => a.push(v)); return a; };
    const BIG = [-32000, -32000, 32000, 32000], all = "-32000 -32000 64000 64000 re f";
    const orig = doc.addStream(latin1ToBytes(src), dict({ Type: "XObject", Subtype: "Form", BBox: arr(BIG), Resources: res }));
    const gs = (bm) => doc.addObject(dict({ Type: "ExtGState", BM: bm }));
    const group = dict({ S: "Transparency", I: true, CS: "DeviceRGB" });
    const dodge = Math.min(0.6, median + 0.04).toFixed(3); // the level of the dark background, which becomes white
    const inverted = doc.addStream(latin1ToBytes(`1 g ${all} /O Do /Diff gs 1 g ${all} /Dodge gs ${dodge} g ${all}`),
      dict({ Type: "XObject", Subtype: "Form", BBox: arr(BIG), Group: group, Resources: dict({ XObject: dict({ O: orig }), ExtGState: dict({ Diff: gs("Difference"), Dodge: gs("ColorDodge") }) }) }));
    // photos: large pictures with many middle tones or with colour
    const b = origDoc.loadPage(i), keep = [];
    const dev = new mupdf.Device({ fillImage(img, m) {
      const w = Math.hypot(m[0], m[1]), h = Math.hypot(m[2], m[3]);
      if (w < 40 || h < 40 || keep.length >= 40) return;
      let pix = null, small = null;
      try {
        pix = img.toPixmap();
        const iw = pix.getWidth(), ih = pix.getHeight(), nc = pix.getNumberOfComponents(), p = pix.getPixels(), step = Math.max(1, Math.floor(Math.sqrt(iw * ih / 4000)));
        if (nc < 3) { // grey: a photo has many middle tones
          let mid = 0, tot = 0;
          for (let y = 0; y < ih; y += step) for (let x = 0; x < iw; x += step) { const v = p[(y * iw + x) * nc]; tot++; if (v > 50 && v < 205) mid++; }
          if (mid / tot > 0.5) keep.push(m);
        } else {
          let mid = 0, col = 0, tot = 0;
          for (let y = 0; y < ih; y += step) for (let x = 0; x < iw; x += step) { const k = (y * iw + x) * nc, r = p[k], g = p[k + 1], bl = p[k + 2], Y = 0.2126 * r + 0.7152 * g + 0.0722 * bl; tot++; if (Y > 50 && Y < 205) mid++; if (Math.max(r, g, bl) - Math.min(r, g, bl) > 40) col++; }
          if (mid / tot > 0.5 || col / tot > 0.3) keep.push(m);
        }
      } catch { /* an image that cannot be decoded is inverted with the rest */ } finally { free(pix, small); }
    } });
    try { b.run(dev, mupdf.Matrix.identity); dev.close(); } finally { free(dev, b); }
    const [ta, tb, tc, td, te, tf] = page.getTransform(), det = ta * td - tb * tc || 1;
    const toPdf = (x, y) => { const u = x - te, v = y - tf; return [(td * u - tc * v) / det, (ta * v - tb * u) / det].map((q) => (Math.round(q * 100) / 100).toString()).join(" "); };
    let body = `q 1 g ${all} /DkO Do /DkLum gs /DkInv Do Q`;
    for (const m of keep) { // the unit square of the image in viewer space -> PDF space
      const pt = (x, y) => toPdf(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
      body += `\nq ${pt(0, 0)} m ${pt(1, 0)} l ${pt(1, 1)} l ${pt(0, 1)} l h W n /DkO Do Q`;
    }
    for (const path of areaPaths(i, page, page.getBounds())) body += `\nq ${path} W n 1 g ${path} f /DkO Do Q`; // left as they are
    pobj.put("Resources", dict({ XObject: dict({ DkO: orig, DkInv: inverted }), ExtGState: dict({ DkLum: gs("Luminosity") }) }));
    pobj.put("Contents", doc.addStream(latin1ToBytes(body), {}));
    pobj.put("Group", dict({ S: "Transparency", CS: "DeviceRGB" }));
    // comments and form fields are not part of the page content: their light text would vanish on the white page
    lightCtx ??= { ...ctx, mapper: createLightMapper(), formCache: new Map(), patternCache: new Map(), type3Cache: new Map(), formPoints: new Map(), convertImage: null, flatColor: null, textPoints: null, links: null, keepBlend: true };
    stats.annots = (stats.annots ?? 0) + convertAnnotations(pobj, { doc, mapper: lightCtx.mapper, ctx: lightCtx, readStream, acroDA, light: true });
    return "made light";
  }
  let lightCtx = null; // for the annotations of pages made light
  const toLight = options.direction === "light";
  /** What a page shows: how much of it large images cover, visible and hidden text. Notes the pages that need OCR. */
  function measurePage(i) {
    const opage = origDoc.loadPage(i), b = opage.getBounds().slice(), pageArea = (b[2] - b[0]) * (b[3] - b[1]);
    // Image coverage: scanners and PDF tools often store one page as several strips, so large images
    // are summed. Text: only painted text counts; the invisible OCR layer of a searchable scan
    // (render mode 3) reaches the device as ignoreText and is not visible text.
    let maxImg = 0, bigImg = 0, stencil = 0, visibleText = 0, hiddenText = 0, shapes = 0;
    const dev = new mupdf.Device({
      fillImage(img, m) {
        const a = Math.abs(m[0] * m[3] - m[1] * m[2]);
        maxImg = Math.max(maxImg, a);
        if (a >= pageArea * 0.05) bigImg += a;
      },
      fillImageMask(img, m) { stencil = Math.max(stencil, Math.abs(m[0] * m[3] - m[1] * m[2])); }, // a black and white scan
      fillPath() { shapes++; },
      fillText() { visibleText++; },
      strokeText() { visibleText++; },
      ignoreText() { hiddenText++; },
    });
    try { opage.run(dev, mupdf.Matrix.identity); dev.close(); } finally { free(dev, opage); }
    const imgCover = Math.min(1, maxImg >= pageArea * 0.2 ? bigImg / pageArea : maxImg / pageArea);
    // a picture of a page without any text: worth reading with OCR
    if (visibleText + hiddenText === 0 && Math.max(imgCover, stencil / pageArea) >= 0.4) unsearchable.push(i + 1);
    return { b, imgCover, visibleText, shapes };
  }
  let converted = null; // names used by the page that was just converted; null when it was left as it is
  /** Convert page i (0-based) in place; returns its type for the report. */
  function convertPage(i, page) {
    const pobj = page.getObject();
    const res = pobj.getInheritable("Resources");
    const mode = pageModes[i + 1] ?? "auto";
    const keep = mode === "keep";
    if (keep && !options.findUnsearchable) return coverPages.has(i + 1) ? "kept (cover)" : "kept (manual)";

    const { b, imgCover, visibleText, shapes } = measurePage(i);
    if (keep) return coverPages.has(i + 1) ? "kept (cover)" : "kept (manual)";
    const { darkFraction, p90 } = pageLuma(i);
    pictureScan = false;
    invertMode = mode === "invert";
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
    let body = rewriteStream(src, res, ctx);
    converted = ctx.used;
    if (pageEdits[i + 1]?.keep?.length) {
      body = "q\n" + body + "\nQ" + keepAreas(i, page, pobj, res, src, b);
      converted = null; // the originals are drawn again: nothing of this page may be dropped
    }
    ctx.used = null; // annotations have resources of their own
    const mb = pobj.getInheritable("MediaBox");
    const [x0, y0, x1, y1] = mb.isArray() && mb.length === 4 ? [0, 1, 2, 3].map((k) => mb.get(k).asNumber()) : [0, 0, 612, 792]; // no page size: US Letter
    const bgOp = `q ${mapper.bg.map((v) => v.toFixed(4)).join(" ")} rg ${x0} ${y0} ${x1 - x0} ${y1 - y0} re f Q\n`;
    pobj.put("Contents", doc.addStream(latin1ToBytes(bgOp + "q\n" + body + "\nQ\n"), {}));
    rgbGroup(pobj);
    // comments, shapes, stamps, highlights and form fields are drawn from their own appearance streams
    stats.annots = (stats.annots ?? 0) + convertAnnotations(pobj, { doc, mapper, ctx, readStream, acroDA });
    return scanMode ? "scanned" : invertMode ? "inverted (manual)" : "digital";
  }
  /** Link areas of a page (PDF space), for the theme's link colour. */
  const linkRects = (pobj) => {
    const annots = pobj.get("Annots"), list = [];
    if (!mapper.link || !annots.isArray()) return null;
    for (let k = 0; k < annots.length; k++) {
      const a = annots.get(k), q = a.isDictionary() && a.get("Subtype").isName() && a.get("Subtype").asName() === "Link" ? a.get("Rect") : null;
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
    try { type = removed(i + 1) ? "removed" : toLight ? lightenPage(i, page) : convertPage(i, page); } finally { free(page); }
    turn(i);
    return { type, pages: n, result: options.onPage(doc, i) };
  }
  // a helper: only these pages (a list of page numbers, or a function that says yes or no)
  const listed = Array.isArray(options.pages) ? new Set(options.pages) : null;
  const lost = new Set();
  const mine = listed ? (i) => listed.has(i) : options.pages ?? null;
  for (let i = 0; i < n; i++) {
    if (shouldCancel()) throw new ConversionError("cancelled", "Conversion cancelled.");
    if (removed(i + 1)) { pageReports.push({ page: i + 1, type: "removed" }); continue; }
    if (mine && !mine(i)) continue;
    yield i;
    onProgress({ page: i + 1, total: n, stage: "Analysing page" });
    converted = null;
    let page;
    try { page = doc.loadPage(i); if (!page.getObject().isDictionary()) { free(page); throw new Error("no page"); } } catch (e) { // damaged file: the list of pages names one that is not there
      if (isFatal(e)) throw e;
      lost.add(i); pageReports.push({ page: i + 1, type: "missing" });
      continue;
    }
    try {
      pageReports.push({ page: i + 1, type: toLight ? lightenPage(i, page) : convertPage(i, page) });
      noteXObjects(page.getObject(), toLight ? null : converted);
    } catch (e) {
      noteXObjects(page.getObject(), null);
      if (isFatal(e)) throw e;
      // one damaged page must not cost the user the whole document
      failedPages.push(i + 1);
      pageReports.push({ page: i + 1, type: "kept (damaged)" });
    } finally { free(page); }
    // decoded images and fonts of finished pages are not needed any more
    if (options.saveMemory || mine) mupdf.emptyStore();
  }
  if (mine) return { helper: true, pages: n };
  const left = [...Array(n).keys()].filter((i) => !removed(i + 1) && !lost.has(i));
  if (!left.length && lost.size) throw new ConversionError("corrupt", "None of the pages could be read. The PDF may be damaged.");
  if (!left.length) throw new ConversionError("no-pages", "Every page of this file is removed. Restore at least one page.");
  if (failedPages.length === left.length) throw new ConversionError("corrupt", "None of the pages could be converted. The PDF may be damaged.");
  if (failedPages.length) warnings.push(`${failedPages.length === 1 ? "Page" : "Pages"} ${failedPages.slice(0, 10).join(", ")}${failedPages.length > 10 ? "…" : ""} could not be converted (damaged) and stayed as in the original.`);
  if (badImages.size) warnings.push(badImages.size === 1 ? "1 damaged image was left unchanged." : `${badImages.size} damaged images were left unchanged.`);

  onProgress({ page: n, total: n, stage: "Saving" });
  dropUnused();
  if (lost.size) warnings.push(`${lost.size === 1 ? "1 page is" : `${lost.size} pages are`} missing in this damaged file.`);
  for (const i of left) turn(i);
  if (left.length < n) doc.rearrangePages(left); // also drops the bookmarks and links that led to the removed pages
  const outBuf = doc.saveToBuffer(saveOptions({ compress: options.compress, outputPassword }));
  const bytes = outBuf.asUint8Array().slice();
  free(outBuf);
  if (stats.approxColor) warnings.push("Some spot colours were approximated.");
  return {
    bytes,
    report: { pages: left.length, ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, pageReports, warnings, stats, unsearchable, light: options.direction === "light" || undefined },
  };
}
