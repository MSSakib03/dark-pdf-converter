// Pictures outside PDFs: images embedded in Office files and e-books, and stand-alone PNG/JPEG files.

import { buildLut, classify, classifyMasked, transform, _internal as IMG } from "./images.js";
import { createMapper } from "./color.js";
import { processScan } from "./scan.js";
import { decodeText } from "./css.js";
import { ConversionError } from "./errors.js";

/** Decode to an RGB(A) pixmap owned by the caller. */
function decode(mupdf, bytes) {
  const img = new mupdf.Image(bytes);
  let pix = null;
  try {
    pix = img.toPixmap();
    if (pix.getColorSpace()?.getName?.() !== "DeviceRGB" || pix.getNumberOfComponents() - (pix.getAlpha() ? 1 : 0) !== 3) {
      const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, true);
      pix.destroy();
      pix = rgb;
    }
    return pix;
  } catch (e) { pix?.destroy(); throw e; } finally { img.destroy(); }
}

/**
 * Convert the pixels of a pixmap in place. mode: "auto", or "invert" (treat it as a diagram).
 * document: also recognise a photographed or scanned page. Returns what the picture is.
 */
function convertPixels(pix, mapper, lut, { photoDim = 1, mode = "auto", document = false }) {
  const w = pix.getWidth(), h = pix.getHeight(), nc = pix.getStride() / w, px = pix.getPixels();
  // transparency: judge the visible part; the pixels are premultiplied, so undo that while mapping
  const alpha = nc === 4 ? Uint8Array.from({ length: w * h }, (_, k) => px[k * 4 + 3]) : null;
  const scale = (f) => { for (let k = 0; k < w * h; k++) if (alpha[k] < 255) for (let c = 0; c < 3; c++) px[k * 4 + c] = Math.min(255, Math.round(f(px[k * 4 + c], alpha[k]))); };
  if (alpha) scale((v, a) => (a ? (v * 255) / a : 0));
  const masked = alpha ? classifyMasked(px, w, h, nc, alpha) : null;
  let cls = mode === "invert" ? "diagram" : (masked ?? classify(px, w, h, nc)).cls;
  if (document && mode === "auto" && !(alpha && alpha.some((a) => a < 255)) && isPage(px, w, h, nc)) {
    const copy = px.slice(), info = processScan(px, w, h, nc, mapper, lut, IMG.lutApply, { photoDim: 0.9 * photoDim });
    if (!info.picturePage && info.photoFrac < 0.3) return "scanned page";
    px.set(copy);
  }
  if (cls !== "photo") transform(px, w, h, nc, cls, lut, { ref: masked?.ref, photoDim: 0.92 * photoDim });
  else if (photoDim < 1) for (let i = 0; i < w * h * nc; i += nc) for (let c = 0; c < 3; c++) px[i + c] *= photoDim;
  if (alpha) scale((v, a) => (v * a) / 255);
  return cls;
}

function meanColor(pix) {
  const w = pix.getWidth(), h = pix.getHeight(), row = pix.getStride(), nc = row / w, px = pix.getPixels(), sum = [0, 0, 0];
  let n = 0;
  for (let y = 0; y < 24; y++) for (let x = 0; x < 24; x++) { const i = Math.floor(((y + 0.5) / 24) * h) * row + Math.floor(((x + 0.5) / 24) * w) * nc; for (let c = 0; c < 3; c++) sum[c] += px[i + c]; n++; }
  return sum.map((v) => Math.round(v / n).toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** Tinted or grey paper with ink: most of the picture is one light, low-colour level. */
function isPage(px, w, h, nc) {
  const hist = new Uint32Array(64);
  let n = 0, colourful = 0;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 60000)));
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    const i = (y * w + x) * nc, r = px[i], g = px[i + 1], b = px[i + 2];
    hist[Math.min(63, (0.2126 * r + 0.7152 * g + 0.0722 * b) >> 2)]++; n++;
    if (Math.max(r, g, b) - Math.min(r, g, b) > 70) colourful++;
  }
  let acc = 0, p90 = 63;
  for (let v = 63; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.1) { p90 = v; break; } }
  let near = 0, dark = 0;
  for (let v = 0; v < 64; v++) { if (v >= p90 * 0.72) near += hist[v]; else if (v < p90 * 0.6) dark += hist[v]; }
  return p90 * 4 > 110 && p90 < 62 && near > n * 0.6 && dark > n * 0.005 && dark < n * 0.35 && colourful < n * 0.1;
}

/**
 * Recolour the pictures whose names match in an unpacked archive; returns how many changed.
 * svg: how SVG pictures are recoloured (as text). turn: phone photos are turned upright, where the program that shows
 * the file goes by the note in the photo (it is lost when the picture is made again).
 * photos: a Map that gets the pictures that keep their colours, with their mean colour as six hex digits.
 */
export function recolorMedia(mupdf, files, match, { mapper, imageMode = "smart", photoDim = 1, svg = null, turn = false, photos = null }) {
  if (imageMode === "keep" && photoDim >= 1 && !photos) return 0;
  const lut = buildLut(mapper);
  let count = 0;
  for (const name of Object.keys(files)) {
    if (svg && imageMode !== "keep" && match.test(name) && /\.svg$/i.test(name)) { files[name] = new TextEncoder().encode(svg(decodeText(files[name], true))); count++; continue; }
    if (!match.test(name) || !/\.(png|jpe?g)$/i.test(name)) continue;
    let pix = null;
    try {
      pix = decode(mupdf, files[name]);
      if (turn && /jpe?g$/i.test(name)) pix = upright(mupdf, pix, exifOrientation(files[name]));
      let cls = "photo";
      if (imageMode === "keep") { const px = pix.getPixels(), nc = pix.getStride() / pix.getWidth(); for (let i = 0; i < px.length; i += nc) for (let c = 0; c < 3; c++) px[i + c] *= photoDim; }
      else cls = convertPixels(pix, mapper, lut, { photoDim });
      if (cls === "photo") photos?.set(name, meanColor(pix));
      if (cls === "photo" && photoDim >= 1) continue;
      // the file name (and its content type) stays the same, so keep the format
      files[name] = (/png$/i.test(name) ? pix.asPNG() : pix.asJPEG(88)).slice();
      count++;
    } catch { /* unsupported image: keep as is */ } finally { pix?.destroy(); }
  }
  return count;
}

/** EXIF orientation (1-8) of a JPEG: phone photos are stored sideways and turned by the viewer. */
export function exifOrientation(b) {
  for (let i = 2; i + 4 < b.length && b[i] === 0xff;) {
    const marker = b[i + 1], len = b[i + 2] * 256 + b[i + 3];
    if (marker === 0xda || len < 2) break;
    if (marker === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78) { // "Ex(if)"
      const v = new DataView(b.buffer, b.byteOffset + i + 10, Math.min(len - 8, b.length - i - 10));
      try {
        const le = v.getUint16(0) === 0x4949, dir = v.getUint32(4, le), n = v.getUint16(dir, le);
        for (let k = 0; k < n; k++) if (v.getUint16(dir + 2 + k * 12, le) === 0x112) { const o = v.getUint16(dir + 10 + k * 12, le); return o >= 1 && o <= 8 ? o : 1; }
      } catch { /* damaged EXIF block */ }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

/** Pixmap turned upright (the converted file has no EXIF data that would do it). */
function upright(mupdf, pix, o) {
  if (o === 1) return pix;
  const w = pix.getWidth(), h = pix.getHeight(), nc = pix.getStride() / w, swap = o >= 5, W = swap ? h : w, H = swap ? w : h;
  const src = pix.getPixels().slice(), out = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], nc === 4), dst = out.getPixels();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [sx, sy] = [[x, y], [w - 1 - x, y], [w - 1 - x, h - 1 - y], [x, h - 1 - y], [y, x], [y, h - 1 - x], [w - 1 - y, h - 1 - x], [w - 1 - y, x]][o - 1];
    const s = (sy * w + sx) * nc, d = (y * W + x) * nc;
    for (let c = 0; c < nc; c++) dst[d + c] = src[s + c];
  }
  pix.destroy();
  return out;
}

/** A PNG or JPEG file -> dark version in the same format. */
export function convertImageFile(mupdf, input, { theme, imageMode = "smart", photoDim = 1, pageModes = {}, compress = "off", onProgress = () => {} }) {
  const t0 = Date.now(), png = input[0] === 0x89, mode = pageModes[1] ?? "auto";
  onProgress({ page: 1, total: 1, stage: "Converting image" });
  let pix, bytes, type;
  try { pix = decode(mupdf, input); } catch (e) {
    if (/memory|abort|alloc/i.test(String(e?.message))) throw e;
    throw new ConversionError("corrupt", "This image could not be opened. It may be damaged.");
  }
  try {
    const orientation = png ? 1 : exifOrientation(input);
    if (mode === "keep" || (imageMode === "keep" && photoDim >= 1 && mode === "auto")) { bytes = input.slice(); type = "kept"; }
    else {
      pix = upright(mupdf, pix, orientation);
      const mapper = createMapper(theme);
      type = convertPixels(pix, mapper, buildLut(mapper), { photoDim, mode: mode === "invert" ? "invert" : "auto", document: true });
      bytes = type === "photo" && photoDim >= 1 ? input.slice() : (png ? pix.asPNG() : pix.asJPEG({ balanced: 75, small: 55 }[compress] ?? 92)).slice();
    }
  } finally { pix.destroy(); }
  const warnings = type === "photo" && photoDim >= 1 ? ["This looks like a photo, so it was left as it is. Choose Invert in the preview to convert it anyway."] : [];
  return { bytes, report: { pages: 1, ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, warnings, pageReports: [{ page: 1, type }] } };
}

/**
 * Drawings in the old Windows formats (EMF, WMF: formulas, embedded tables) cannot be recoloured, and are mostly black
 * on nothing: they get white paper behind them. xml: a part, rels: its relationships.
 */
export function onPaper(xml, rels) {
  const ids = [...rels.matchAll(/<Relationship\b[^>]*>/g)].filter((m) => /\bTarget="[^"]*\.(?:emf|wmf)"/i.test(m[0])).map((m) => /\bId="([^"]*)"/.exec(m[0])?.[1]);
  if (!ids.length) return xml;
  const old = (b, re) => ids.includes(re.exec(b)?.[1]), white = '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>';
  return xml.replace(/<(pic|p|xdr):pic(?=[\s>])[\s\S]*?<\/\1:pic>/g, (b) => (!old(b, /\br:embed="([^"]+)"/) ? b : b.replace(/(<(?:pic|p|xdr):spPr\b[^>]*>)([\s\S]*?)(<\/(?:pic|p|xdr):spPr>)/, (m, a, inner, z) => {
    if (/<a:(?:solid|grad|patt|blip)Fill\b/.test(inner.replace(/<a:extLst>[\s\S]*?<\/a:extLst>/g, "").replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, ""))) return m;
    return a + inner.replace(/(<\/a:prstGeom>|<a:prstGeom\b[^>]*\/>|<\/a:custGeom>)(\s*<a:noFill\s*\/>)?/, (_, g) => g + white) + z;
  }))).replace(/<v:shape\b[^>]*>(?=(?:(?!<\/v:shape>)[\s\S])*?<v:imagedata\b[^>]*\br:id="([^"]+)")/g, (tag, id) => (ids.includes(id) ? tag.replace(/\s(?:filled|fillcolor)="[^"]*"/g, "").replace(/>$/, ' filled="t" fillcolor="white">') : tag));
}
