// Content-stream colour rewriter with graphics-state tracking and lazy colour emission.
//
// Original colour operators are dropped; before every painting operator the colour mapped
// for that role (text / fill / stroke / image-mask) is emitted if it differs from the colour
// currently in effect. Path-construction operators are buffered so that colour operators are
// always emitted *before* the path (PDF spec: no colour ops between path construction and paint).
//
// A lightweight backdrop model (filled shapes, images, pattern areas in device space) lets text
// be mapped against what is really underneath it.

import { contrast } from "./color.js";
import { tokenize, serialize, num } from "./tokenizer.js";
import { makeFunction } from "./functions.js";
import { remapShading as remapShadingObject, shadingColor } from "./shading.js";
import { Points, Regions } from "./spatial.js";
import { fontMetrics, stringBytes } from "./fonts.js";

const IDENT = [1, 0, 0, 1, 0, 0];
const mul = (a, b) => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
// MuPDF resolves indirect references by itself in get()/is*()/as*()/forEach(). Calling resolve() on a
// stream object (image, form, shading, ICC profile...) breaks it: after saving, the object is no longer
// a stream (MuPDF.js 1.28.6), so images and forms vanish from the output. Never resolve explicitly.
const R = (o) => o;
/** Dictionary entry of a resources dictionary, or a null object when the dictionary or entry is missing. */
const resGet = (resources, kind, name) => {
  const d = resources && !resources.isNull() ? R(resources.get(kind)) : null;
  return d && d.isDictionary() ? d.get(name) : null;
};
/**
 * Shallow copy of a dictionary into a new direct dictionary, skipping some keys. A direct dictionary
 * or array value that two objects share breaks MuPDF's garbage=compact (it is renumbered twice, so
 * references inside it end up pointing at unrelated objects): such values are first turned into
 * indirect objects, in the source as well, and both dictionaries then share the reference.
 */
export function copyDict(doc, src, skip = []) {
  const d = doc.newDictionary();
  const moved = [];
  src.forEach((v, k) => {
    if (skip.includes(k)) return;
    if (!v.isIndirect() && (v.isDictionary() || v.isArray())) { const ref = doc.addObject(v); moved.push([k, ref]); d.put(k, ref); }
    else d.put(k, v);
  });
  for (const [k, ref] of moved) src.put(k, ref);
  return d;
}
/** Name -> PDF name token, escaping bytes that are not allowed in a name as #xx. */
const nameToken = (s) => "/" + s.replace(/[^\x21-\x7e]|[#()<>[\]{}/%]/g, (c) => "#" + c.charCodeAt(0).toString(16).padStart(2, "0"));

/** CIE L*a*b* (D50 white point, as PDF Lab spaces usually are) -> sRGB in 0..1. */
function labToRgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const f = (t) => (t > 6 / 29 ? t * t * t : 3 * (6 / 29) ** 2 * (t - 4 / 29));
  const X = 0.9642 * f(fx), Y = f(fy), Z = 0.8249 * f(fz);
  // Bradford-adapted D50 XYZ -> linear sRGB
  const lin = [3.1339 * X - 1.6169 * Y - 0.4906 * Z, -0.9788 * X + 1.9161 * Y + 0.0335 * Z, 0.0719 * X - 0.2290 * Y + 1.4052 * Z];
  return lin.map((v) => { v = Math.min(1, Math.max(0, v)); return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055; });
}
/** The last n numbers of an operator's operands as colour components: missing ones are 0, values stay in 0..1. */
const components = (v, n) => Array.from({ length: n }, (_, k) => { const x = v[Math.max(0, v.length - n) + k]; return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0; });
const isTrue = (o) => o.isBoolean() && o.asBoolean(); // also through a reference
const rgbL = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
/**
 * CMYK as viewers show it (press inks: a 75/0/100 green is not neon). cmykTable: RGB of a 9x9x9x9 grid
 * made with MuPDF's own colour management (see cmykGrid in pdf.js). Pure K stays a neutral grey.
 */
let cmykTable = null;
export const setCmykTable = (t) => { cmykTable = t; };
export const CMYK_STEPS = 9;
export function cmykToRgb(...v) {
  const [c, m, y, k] = v.map((x) => Math.min(1, Math.max(0, x || 0)));
  if (!cmykTable || (c < 0.005 && m < 0.005 && y < 0.005)) return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  const N = CMYK_STEPS, out = [0, 0, 0], pos = [c, m, y, k].map((x) => { const p = x * (N - 1), i = Math.min(N - 2, Math.floor(p)); return [i, p - i]; });
  for (let corner = 0; corner < 16; corner++) {
    let w = 1, at = 0;
    for (let d = 0; d < 4; d++) { const up = (corner >> d) & 1; w *= up ? pos[d][1] : 1 - pos[d][1]; at = at * N + pos[d][0] + up; }
    if (w) for (let q = 0; q < 3; q++) out[q] += (w * cmykTable[at * 3 + q]) / 255;
  }
  return out;
}

/** Resolve a colour-space name into a converter: comps[] -> rgb. */
function colorSpaceInfo(name, resources) {
  // G, RGB and CMYK are short names in inline images only: elsewhere they may be the names of any space
  if (name === "G" || name === "RGB" || name === "CMYK") { const o = resGet(resources, "ColorSpace", name); if (o && !o.isNull() && !(o.isName() && o.asName() === name)) return colorSpaceFromObject(o, resources); }
  if (name === "DeviceGray" || name === "G" || name === "CalGray") return { n: 1, grey: true, conv: (c) => { const [v] = components(c, 1); return [v, v, v]; } };
  if (name === "DeviceRGB" || name === "RGB" || name === "CalRGB") return { n: 3, conv: (c) => components(c, 3) };
  if (name === "DeviceCMYK" || name === "CMYK") return { n: 4, conv: (c) => cmykToRgb(c[0], c[1], c[2], c[3]) };
  if (name === "Pattern") return { n: 0, pattern: true };
  const csDict = resources && !resources.isNull() ? resources.get("ColorSpace") : null;
  const obj = csDict && !csDict.isNull() ? R(csDict.get(name)) : null;
  if (!obj || obj.isNull()) return { n: 1, unknown: true, conv: (c) => [c[0], c[0], c[0]] };
  return colorSpaceFromObject(obj, resources);
}

function colorSpaceFromObject(obj, resources) {
  if (obj.isName()) return colorSpaceInfo(obj.asName(), resources);
  if (!obj.isArray()) return { n: 1, unknown: true, conv: (c) => [c[0], c[0], c[0]] };
  const family = obj.get(0).asName();
  if (family === "ICCBased") {
    const N = R(obj.get(1)).get("N").asNumber();
    return colorSpaceInfo(N === 1 ? "DeviceGray" : N === 4 ? "DeviceCMYK" : "DeviceRGB");
  }
  if (family === "CalRGB") return colorSpaceInfo("DeviceRGB");
  if (family === "Lab") {
    const rg = obj.get(1).get("Range"), ab = rg.isArray() && rg.length === 4 ? [0, 1, 2, 3].map((k) => rg.get(k).asNumber()) : [-100, 100, -100, 100];
    // decode: lookup-table bytes of an Indexed space (0..1) -> L*, a*, b*
    return { n: 3, conv: (c) => labToRgb(c[0], c[1], c[2]), decode: (c) => [c[0] * 100, ab[0] + c[1] * (ab[1] - ab[0]), ab[2] + c[2] * (ab[3] - ab[2])] };
  }
  if (family === "CalGray") return colorSpaceInfo("DeviceGray");
  if (family === "Pattern") return { n: 0, pattern: true, base: obj.length > 1 ? colorSpaceFromObject(obj.get(1), resources) : null };
  if (family === "Indexed") {
    const base = colorSpaceFromObject(R(obj.get(1)), resources);
    const hival = obj.get(2).asNumber();
    const lookupRef = obj.get(3);
    let bytes;
    if (lookupRef.isString()) bytes = lookupRef.asByteString();
    else { const b = lookupRef.readStream(); bytes = b.asUint8Array().slice(); b.destroy(); } // copy: a view dies when WASM memory grows
    const decode = base.decode ?? ((c) => c);
    return { n: 1, indexed: true, conv: (c) => { const i = Math.max(0, Math.min(hival, Math.round(c[0]))); const comps = []; for (let k = 0; k < base.n; k++) comps.push((bytes[i * base.n + k] ?? 0) / 255); return base.conv(decode(comps)); } };
  }
  if (family === "Separation" || family === "DeviceN") {
    const n = family === "Separation" ? 1 : obj.get(1).length;
    const name = family === "Separation" ? obj.get(1).asName() : "";
    if (name === "None") return { n, conv: () => null };
    // exact: the tint transform gives the ink's colour in the alternate space
    const alt = colorSpaceFromObject(obj.get(2), resources), tint = makeFunction(obj.get(3));
    if (tint && alt.conv && !alt.unknown) {
      const conv = (c) => alt.conv(tint(c));
      try {
        const probe = conv(new Array(n).fill(1));
        if (probe?.length === 3 && probe.every(Number.isFinite)) return { n, tint: true, conv };
      } catch { /* broken function: approximate */ }
    }
    // otherwise treat the tint as ink coverage on white
    return { n, approx: true, tint: true, conv: (c) => { const t = Math.min(1, c.reduce((a, b) => a + b, 0)); return [1 - t, 1 - t, 1 - t]; } };
  }
  return { n: 1, unknown: true, conv: (c) => [c[0], c[0], c[0]] };
}

// ---------------------------------------------------------------- shading patterns

/** Colour-remapped copy of a shading (new indirect object), or null. */
function remapShading(ctx, sh, resources, fn) {
  const cs = sh.get("ColorSpace");
  try { return remapShadingObject(ctx.doc, sh, colorSpaceFromObject(cs, resources), fn); } catch (e) { if (e instanceof WebAssembly.RuntimeError) throw e; return null; } // damaged: kept as it is
}

/**
 * Copy of a Type3 font whose coloured glyphs are converted, or null when there is nothing to convert.
 * Glyphs are small content streams: those that start with d1 take the text colour, those with d0 set
 * their own (icons, emoji, bitmap letters with a colour).
 */
function remapType3(ctx, resources, font) {
  if (!font.isDictionary() || !font.get("Subtype").isName() || font.get("Subtype").asName() !== "Type3") return null;
  if (ctx.used?.res === resources && !font.get("Resources").isDictionary()) ctx.used.all = true; // its glyphs may use the page's
  const memo = ctx.type3Cache ?? (ctx.type3Cache = new Map()), key = font.isIndirect() ? font.asIndirect() + "|" + (ctx.variant ?? "") : null;
  if (memo.has(key)) return memo.get(key);
  if (key) memo.set(key, null); // a glyph that uses its own font
  const doc = ctx.doc, procs = font.get("CharProcs"), res = font.get("Resources").isDictionary() ? font.get("Resources") : resources;
  if (!procs.isDictionary() || (ctx.depth ?? 0) >= MAX_DEPTH) return null;
  const nprocs = doc.newDictionary();
  let changed = 0;
  procs.forEach((p, name) => {
    let ref = p;
    if (p.isIndirect() && p.isStream()) {
      const src = ctx.readStream(p);
      if (!/\bd1\b/.test(src.slice(0, 200))) {
        const body = rewriteStream(src, res, { ...ctx, ...FRESH, regions: new Regions(), textPoints: new Points(), links: null, depth: (ctx.depth ?? 0) + 1 }, IDENT, true);
        ref = doc.addStream(ctx.toBytes(body), doc.newDictionary());
        changed++;
      }
    }
    nprocs.put(name, ref);
  });
  if (!changed) return null;
  const nf = copyDict(doc, font, ["CharProcs"]);
  nf.put("CharProcs", doc.addObject(nprocs));
  const nref = doc.addObject(nf);
  if (key) memo.set(key, nref);
  return nref;
}

/** Create (cached) a colour-remapped copy of a shading resource used by the sh operator. Returns new name or null. */
function remapShadingResource(ctx, resources, name, fn, mode = "") {
  const sdict = resources && !resources.isNull() ? R(resources.get("Shading")) : null;
  if (!sdict || !sdict.isDictionary()) return null;
  const ref = sdict.get(name);
  if (ref.isNull() || !ref.isDictionary()) return null;
  const key = ref.isIndirect() ? "sh" + ref.asIndirect() + mode : null;
  let result;
  if (key !== null && ctx.patternCache.has(key)) result = ctx.patternCache.get(key);
  else {
    result = remapShading(ctx, R(ref), resources, fn);
    if (key !== null) ctx.patternCache.set(key, result);
    if (result) ctx.stats.shadingsRemapped = (ctx.stats.shadingsRemapped ?? 0) + 1;
  }
  if (!result) return null;
  const newName = name + "_dkS" + result.asIndirect();
  sdict.put(newName, result);
  return newName;
}

/** Create (cached) a colour-remapped copy of a shading pattern. Returns new resource name or null. */
function remapPattern(ctx, resources, name, mode, fn) {
  const pdict = resources && !resources.isNull() ? R(resources.get("Pattern")) : null;
  if (!pdict || !pdict.isDictionary()) return null;
  const ref = pdict.get(name);
  if (ref.isNull()) return null;
  // only indirect patterns can be shared between resource dictionaries: a direct one is
  // identified by its name, which may mean a different pattern on another page
  const key = ref.isIndirect() ? ref.asIndirect() + "|" + mode + "|" + (ctx.variant ?? "") : null;
  // the object number keeps versions apart when pages share one resources dictionary
  const nameOf = (obj) => name + "_dk" + mode + obj.asIndirect();
  if (key !== null && ctx.patternCache.has(key)) {
    const r = ctx.patternCache.get(key);
    if (r) pdict.put(nameOf(r), r);
    return r ? nameOf(r) : null;
  }
  const doc = ctx.doc;
  let result = null;
  const p = R(ref);
  if (p.get("PatternType").asNumber() === 2) {
    const nsh = remapShading(ctx, R(p.get("Shading")), resources, fn);
    if (nsh) {
      const np = copyDict(doc, p, ["Shading"]); np.put("Shading", nsh);
      result = doc.addObject(np);
      ctx.stats.patternsRemapped++;
    }
  } else if (ref.isIndirect() && ref.isStream() && (ctx.depth ?? 0) < MAX_DEPTH) {
    // tiling pattern: its cell is a small content stream (hatches, textures, images drawn as patterns).
    // An uncoloured one (PaintType 2) contains no colours: it takes the colour given with scn.
    const res = p.get("Resources");
    const tctx = { ...ctx, ...FRESH, regions: new Regions(), textPoints: new Points(), links: null, analyze: false, depth: (ctx.depth ?? 0) + 1 };
    const body = rewriteStream(ctx.readStream(ref), res.isNull() ? null : res, tctx);
    result = doc.addStream(ctx.toBytes(body), copyDict(doc, p, ["Length", "Filter", "DecodeParms"]));
    ctx.stats.patternsRemapped++;
  }
  if (key !== null) ctx.patternCache.set(key, result);
  if (!result) { ctx.stats.patternsKept++; return null; }
  pdict.put(nameOf(result), result);
  return nameOf(result);
}

// ---------------------------------------------------------------- rewriter

const FRESH = { alpha: 1, startAlpha: 1, startStrokeAlpha: 1, startFill: undefined, startStroke: undefined, sees: null, startClip: null, hidden: false }; // opacity, colours and clip of the surroundings, for streams that are looked at by themselves
const MAX_DEPTH = 12; // nested forms/patterns (a damaged file may contain a form that draws itself)
const DARKEN = new Set(["Multiply", "Darken", "ColorBurn"]);
/** Full names of the abbreviations allowed in inline images. */
const INLINE_KEYS = { BPC: "BitsPerComponent", CS: "ColorSpace", D: "Decode", DP: "DecodeParms", F: "Filter", H: "Height", I: "Interpolate", IM: "ImageMask", W: "Width" };
const INLINE_NAMES = { G: "DeviceGray", RGB: "DeviceRGB", CMYK: "DeviceCMYK", I: "Indexed", AHx: "ASCIIHexDecode", A85: "ASCII85Decode", LZW: "LZWDecode", Fl: "FlateDecode", RL: "RunLengthDecode", CCF: "CCITTFaxDecode", DCT: "DCTDecode" };

/** Inline image (BI ... EI) -> image XObject, so it can be converted like any other image. Null if unusual. */
function inlineToXObject(doc, inline, resources) {
  const items = tokenize("<<" + inline.dictRaw + ">> x")[0]?.operands[0]?.items;
  if (!items) return null;
  const value = (o, key) => {
    if (o.type === "number" || o.type === "bool") return o.value;
    if (o.type === "name") {
      const named = key === "ColorSpace" ? resGet(resources, "ColorSpace", o.value) : null;
      return named && !named.isNull() ? named : doc.newName(INLINE_NAMES[o.value] ?? o.value);
    }
    if (o.type === "array") { const a = doc.newArray(); for (const x of o.items) a.push(value(x, key)); return a; }
    if (o.type === "dict") { const d = doc.newDictionary(); for (let k = 0; k + 1 < o.items.length; k += 2) d.put(o.items[k].value, value(o.items[k + 1], "")); return d; }
    if (o.type === "string") { // Indexed lookup table
      return doc.newByteString(Uint8Array.from(stringBytes(o.raw)));
    }
    throw new Error("unexpected value");
  };
  const d = doc.newDictionary();
  d.put("Type", doc.newName("XObject")); d.put("Subtype", doc.newName("Image"));
  for (let k = 0; k + 1 < items.length; k += 2) { const key = INLINE_KEYS[items[k].value] ?? items[k].value; if (key !== "Length" && key !== "L") d.put(key, value(items[k + 1], key)); }
  return doc.addRawStream(Uint8Array.from(inline.data, (c) => c.charCodeAt(0) & 0xff), d);
}

const PATH_OPS = new Set(["m", "l", "c", "v", "y", "h", "re", "W", "W*"]);
/** A painting operator without its fill or its stroke, by what is left of it. */
const PAINT_WITHOUT = { "": () => "n", f: (op) => (op.includes("*") ? "f*" : "f"), s: (op) => (op.startsWith("b") ? "s" : "S") };
const PAINT_OPS = new Set(["f", "F", "f*", "B", "B*", "b", "b*", "S", "s", "n"]);

/**
 * @param ctx { mapper, doc, regions, stats, formCache, patternCache, readStream, toBytes, convertImage,
 *              keepBlend (leave Multiply as it is: annotations on a page made light),
 *              startFill, startStroke (inherit: the colours of the caller, when they are known), sees (told when they are used),
 *              hiddenLayer(oc) (is this optional content switched off?), runs (see fillRun) }
 */
export function rewriteStream(src, resources, ctx, baseCtm = IDENT, inherit = false) {
  const instrs = tokenize(src);
  const out = [];
  const regions = ctx.regions;

  let gs = {
    ctm: baseCtm,
    fill: inherit ? ctx.startFill : [0, 0, 0], stroke: inherit ? ctx.startStroke : [0, 0, 0],
    fillCS: colorSpaceInfo("DeviceGray"), strokeCS: colorSpaceInfo("DeviceGray"),
    fillPattern: null, strokePattern: null, // pattern resource name when a pattern is selected
    eFill: inherit ? "inherit" : "0 0 0", eStroke: inherit ? "inherit" : "0 0 0", // in effect (mapped)
    tr: 0, fontSize: 1, leading: 0, font: null, charSpace: 0, wordSpace: 0, hScale: 1,
    fillComps: null, strokeComps: null, // colour given with an uncoloured tiling pattern
    blend: "Normal", eBlend: "Normal", // blend mode of the original / in effect
    alpha: ctx.startAlpha ?? 1, strokeAlpha: ctx.startStrokeAlpha ?? 1, masked: false, // fill and stroke opacity; painted through a soft mask
    lineWidth: 1, clip: ctx.startClip ?? null, clipShape: null, textClip: null, // textClip: what is painted shows inside letters only
  };
  // layers that are switched off are converted, too (they can be switched on), but nothing is seen on them
  const marked = [];
  const hidden = () => ctx.hidden || marked.includes(true);
  /** Opacity of what is filled now, with that of the forms around it. A soft mask hides an unknown part. */
  const opacity = (own = gs.alpha) => own * (ctx.alpha ?? 1) * (gs.masked ? 0.6 : 1);
  /** The colour of the caller is used here: what comes out depends on it. */
  const inherited = () => { if (inherit && ctx.sees && ((gs.fill && gs.fill === ctx.startFill) || (gs.stroke && gs.stroke === ctx.startStroke))) ctx.sees.used = true; };
  const csCache = new Map(); // colour spaces used by this stream
  const colorSpace = (name) => { let i = csCache.get(name); if (!i) csCache.set(name, (i = colorSpaceInfo(name, resources))); return i; };
  /**
   * Multiply/Darken were chosen for a light page: on the dark one they swallow the light text and
   * tables below. Paints made in such a state use Screen or Normal instead (set right before painting,
   * like colours, because the right mode depends on what is painted).
   */
  const setBlend = (mode) => {
    if (gs.eBlend === mode) return;
    const eg = resources?.get("ExtGState");
    if (!eg?.isDictionary()) return;
    const name = "DkBM" + mode;
    if (eg.get(name).isNull()) { const g = ctx.doc.newDictionary(); g.put("BM", ctx.doc.newName(mode)); eg.put(name, ctx.doc.addObject(g)); }
    gs.eBlend = mode;
    out.push({ op: "gs", operands: [{ type: "name", raw: "/" + name, value: name }] });
  };
  /**
   * Overprint only means something for CMYK and spot inks. Every colour written here is RGB, and a viewer that
   * simulates overprint lets the black of the dark background show through light text. A graphics state
   * that turns it on is used as a copy without it: kept pages may use the same one.
   */
  const withoutOverprint = (g, name) => {
    if (!g.isDictionary() || !["OP", "op"].some((k) => isTrue(g.get(k)))) return null;
    const memo = ctx.gsCache ?? (ctx.gsCache = new Map()), key = g.isIndirect() ? g.asIndirect() : null;
    let copy = key === null ? undefined : memo.get(key);
    if (!copy) {
      const d = copyDict(ctx.doc, g, ["OP", "op"]);
      d.put("OP", false); d.put("op", false);
      copy = ctx.doc.addObject(d);
      if (key !== null) memo.set(key, copy);
      ctx.stats.overprintOff = (ctx.stats.overprintOff ?? 0) + 1;
    }
    const nn = name + "_dkG" + copy.asIndirect();
    resources.get("ExtGState").put(nn, copy);
    return { op: "gs", operands: [{ type: "name", raw: nameToken(nn), value: nn }] };
  };
  const darkens = () => !ctx.analyze && !ctx.keepBlend && DARKEN.has(gs.blend);
  const stack = [];
  let tm = IDENT, tlm = IDENT;

  // current path
  let pending = []; let pathRects = []; let pathOther = false; let pathBox = null; let pathSegs = 0;
  const addPt = (x, y) => {
    const [dx, dy] = apply(gs.ctm, x, y);
    if (!pathBox) pathBox = { x0: dx, y0: dy, x1: dx, y1: dy };
    else { pathBox.x0 = Math.min(pathBox.x0, dx); pathBox.y0 = Math.min(pathBox.y0, dy); pathBox.x1 = Math.max(pathBox.x1, dx); pathBox.y1 = Math.max(pathBox.y1, dy); }
  };
  const flushPath = () => { for (const p of pending) out.push(p); pending = []; pathRects = []; pathOther = false; pathBox = null; pathSegs = 0; shape = null; };

  const emitRgb = (which, rgb) => {
    const key = rgb.map((v) => v.toFixed(4)).join(" ");
    if (which === "fill") { if (gs.eFill === key) return; gs.eFill = key; out.push({ op: "rg", operands: rgb.map(num) }); }
    else { if (gs.eStroke === key) return; gs.eStroke = key; out.push({ op: "RG", operands: rgb.map(num) }); }
  };
  const emitPattern = (which, pname, mapColor) => {
    const comps = which === "fill" ? gs.fillComps : gs.strokeComps;
    if (comps) { // uncoloured tiling pattern: "/CS cs r g b /P scn" with an RGB base space
      const rgb = mapColor ? mapColor(comps) : comps;
      const key = "pattern:" + pname + rgb.map((v) => v.toFixed(4)).join(" ");
      if ((which === "fill" ? gs.eFill : gs.eStroke) === key) return;
      let cs = resources.get("ColorSpace");
      if (!cs.isDictionary()) { cs = ctx.doc.newDictionary(); resources.put("ColorSpace", cs); cs = resources.get("ColorSpace"); }
      if (cs.get("DkPattern").isNull()) { const a = ctx.doc.newArray(); a.push(ctx.doc.newName("Pattern")); a.push(ctx.doc.newName("DeviceRGB")); cs.put("DkPattern", ctx.doc.addObject(a)); }
      const ops = [...rgb.map(num), { type: "name", raw: nameToken(pname), value: pname }], space = [{ type: "name", raw: "/DkPattern", value: "DkPattern" }];
      if (which === "fill") { gs.eFill = key; out.push({ op: "cs", operands: space }, { op: "scn", operands: ops }); }
      else { gs.eStroke = key; out.push({ op: "CS", operands: space }, { op: "SCN", operands: ops }); }
      return;
    }
    const key = "pattern:" + pname;
    const nm = { type: "name", raw: nameToken(pname), value: pname };
    const pat = { type: "name", raw: "/Pattern", value: "Pattern" };
    if (which === "fill") { if (gs.eFill === key) return; gs.eFill = key; out.push({ op: "cs", operands: [pat] }, { op: "scn", operands: [nm] }); }
    else { if (gs.eStroke === key) return; gs.eStroke = key; out.push({ op: "CS", operands: [pat] }, { op: "SCN", operands: [nm] }); }
  };

  /**
   * What lies under a point: { color, changed, orig, surface }, { keep: true } when it is unchanged but its colour
   * is not known, or null for the page background. Translucent areas are mixed with what is below them: a
   * faint grey panel or a faded watermark is almost as dark as the page, whatever its own colour is.
   */
  function backdropAt(x, y) {
    let sheer = null;
    const base = regions.find(x, y, (r) => {
      if (r.inside && !r.inside(x, y)) return null;
      if (r.tint) { (sheer ??= []).push([r, r.alpha ?? 1]); return null; }
      const v = r.keep ? { keep: true } : r.sample ? r.sample(x, y) // null: see-through here
        : { color: r.color, changed: r.changed !== false, surface: r.surface, orig: r.orig };
      if (!v || !(r.alpha < 0.98)) return v;
      (sheer ??= []).push([v, r.alpha]);
      return null;
    });
    if (!sheer) return base;
    let under = base;
    for (let k = sheer.length - 1; k >= 0; k--) {
      const [v, a] = sheer[k];
      if (v.tint) { // Multiply: what is below shows through, in another colour
        if (under?.keep) continue;
        const u = under ?? { color: ctx.mapper.bg, changed: true, orig: [1, 1, 1] }, o = u.orig ?? [1, 1, 1];
        under = { ...u, sheer: true, color: u.color.map((c, i) => c + (v.tint(c, i) - c) * a), orig: o.map((c, i) => c + (c * v.orig[i] - c) * a) };
        continue;
      }
      if (v.keep || under?.keep) { if (a >= 0.6) under = v; continue; }
      const u = under ?? { color: ctx.mapper.bg, changed: true, orig: [1, 1, 1] };
      const mix = (p, q) => p.map((c, i) => c + (q[i] - c) * a);
      const solid = a >= 0.6;
      under = {
        color: mix(u.color, v.color), orig: mix(u.orig ?? [1, 1, 1], v.orig ?? v.color), sheer: true,
        changed: solid ? v.changed !== false : u.changed !== false || (v.changed !== false && a >= 0.3), surface: solid ? v.surface : u.surface,
      };
    }
    return under;
  }
  const unchanged = (bd) => bd && (bd.keep || bd.changed === false);
  /** Colour of text or ink on a backdrop that is not changed: its own, unless the page showing through made that unreadable. */
  const asDesigned = (rgb, bd) => (bd.sheer && contrast(rgb, bd.color) < Math.min(4.5, contrast(rgb, bd.orig)) ? ctx.mapper.mapText(rgb, bd.color) : rgb);
  /** Colour of a line, a stencil or an icon: it stands out from what is under it as much as it did, up to the level of text. */
  const inkOn = (rgb, bd) => {
    if (!bd) return ctx.mapper.mapPaint(rgb);
    if (unchanged(bd)) return bd.keep ? rgb : asDesigned(rgb, bd);
    const mapped = ctx.mapper.mapPaint(rgb), was = contrast(rgb, bd.orig ?? [1, 1, 1]), need = Math.min(4.5, was);
    if (was <= 1.6 || contrast(mapped, bd.color) >= need) return mapped;
    return contrast(rgb, bd.color) >= need ? rgb : ctx.mapper.ensureContrast(mapped, bd.color, need);
  };
  /** What lies under the whole current path (and a little around it): null when that is more than one thing. */
  const boxBackdrop = (grow = 0) => {
    if (!pathBox) return null;
    const { x0, y0, x1, y1 } = pathBox, bd = backdropAt((x0 + x1) / 2, (y0 + y1) / 2);
    if (!bd) return null;
    for (const [x, y] of [[x0 - grow, y0 - grow], [x1 + grow, y0 - grow], [x0 - grow, y1 + grow], [x1 + grow, y1 + grow]]) {
      const c = backdropAt(x, y);
      if (!c || !!unchanged(c) !== !!unchanged(bd) || (!unchanged(bd) && contrast(c.color, bd.color) > 1.5)) return null;
    }
    return bd;
  };

  /**
   * A small curved shape: usually a letter or a line of text converted to outlines (common in books
   * from design software), or an icon. It has to stay as readable as it was.
   */
  // regions are cut to the clipping box: a clipped background is not behind text outside of it
  const clipped = (g) => {
    const c = gs.clip;
    if (!c) return g;
    const own = g.inside, tests = c.tests;
    return { ...g, x0: Math.max(g.x0, c.x0), y0: Math.max(g.y0, c.y0), x1: Math.min(g.x1, c.x1), y1: Math.min(g.y1, c.y1), ...(tests.length ? { inside: (x, y) => (!own || own(x, y)) && tests.every((t) => t(x, y)) } : {}) };
  };
  const addRegion = (g, alpha = opacity()) => {
    if (hidden() || gs.textClip) return;
    g = clipped(alpha < 0.98 ? { ...g, alpha } : g);
    if (g.x1 > g.x0 && g.y1 > g.y0) regions.push(g);
  };
  const addTextPoint = (x, y) => { if (!hidden()) ctx.textPoints.push([x, y]); };
  const addDarkPoint = (x, y) => { if (!hidden()) (ctx.textPoints.dark ??= new Points()).push([x, y]); }; // other text
  const isOutline = () => {
    if (!pathOther || pathSegs < 3 || !pathBox) return false;
    const size = Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0), light = gs.fill && rgbL(gs.fill) > 0.6;
    if (pathSegs <= 10 && size >= 16 && gs.fill && rgbL(gs.fill) > 0.85) { // a white disc or label, or a simple letter, an arrow, a tick
      if (ctx.textPoints?.dark?.anyIn(pathBox.x0, pathBox.y0, pathBox.x1, pathBox.y1, inShape()) || coverage(10) > 0.7) return false;
      if (size <= 160) return true;
    }
    if (pathSegs < 4) return false;
    if (pathSegs >= 14 && size >= 12 && ctx.textPoints?.anyIn(pathBox.x0, pathBox.y0, pathBox.x1, pathBox.y1, inShape()) && (light ? coverage(10) > 0.7 : isArea())) return false; // (light letters are counted as light text themselves)
    // an oval or a slice of a pie drawn as a polygon, with text on it
    if (size <= 48 || (pathSegs >= 14 && size <= 160)) return true; // many segments: large letters and ornaments, not boxes
    return pathSegs >= 60 && coverage() < 0.4; // a whole paragraph in one path
  };
  /** Test for points inside the current path, made once per path. */
  let shape = null, shapeEvenOdd = false;
  const inShape = () => (shape ??= insideTest(pending, shapeCtm ?? gs.ctm, shapeEvenOdd));
  let shapeCtm = null;
  /** Share of the path's box that is painted: letters leave most of it free, backgrounds do not. */
  const coverage = (N = 24) => {
    const test = inShape();
    let n = 0;
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) if (test(pathBox.x0 + ((i + 0.5) / N) * (pathBox.x1 - pathBox.x0), pathBox.y0 + ((j + 0.5) / N) * (pathBox.y1 - pathBox.y0))) n++;
    return n / (N * N);
  };
  /** A letter, an icon or a thin bar. Solid boxes (panels, cells, the ground of a logo) are paper, which turns dark. */
  const isMark = () => {
    const w = pathBox.x1 - pathBox.x0, h = pathBox.y1 - pathBox.y0, size = Math.min(w, h);
    return size < 8 || (pathOther && size <= 160 && ((w <= h && size < 24) || coverage(10) <= 0.7));
  };
  /** Is a path with many segments an area (an oval, a slice of a pie), not a letter? */
  const isArea = () => { const c = coverage(10); return c > 0.7 || (c > 0.3 && Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) >= 24 && pending.filter((p) => p.op === "m" || p.op === "re").length === 1); };
  /**
   * Test for points in a filled path that is not simply its box, otherwise null: other shapes than rectangles, turned
   * ones, and rectangles that may leave a hole (a frame is two rectangles, the inner one cut out).
   */
  const pathTest = () => {
    const [a, b, c, d] = gs.ctm, turned = (Math.abs(b) > 1e-3 || Math.abs(c) > 1e-3) && (Math.abs(a) > 1e-3 || Math.abs(d) > 1e-3);
    const holes = pathRects.length > 1 && pathRects.length <= 200 && (shapeEvenOdd || new Set(pathRects.map(([, , w, h]) => w * h > 0)).size > 1);
    return pathOther || turned || holes ? inShape() : null;
  };
  /**
   * Gradients are often exported as many strips, each a little lighter than the one before. They are treated as one:
   * all strips keep their colours, or all of them are mapped, so that there is no seam. (Shapes of similar colours that
   * leave much of their common box free are a drawing.) The runs are found in the
   * analysis pass, by the number of the fill in its stream.
   */
  let fillNo = 0, run = null;
  /** Painted area of a simple path in square points. */
  const pathArea = () => { const e = flatten(pending, gs.ctm, true); let a = 0; for (let k = 0; k < e.length; k += 4) a += e[k] * e[k + 3] - e[k + 2] * e[k + 1]; return Math.abs(a) / 2; };
  const runs = ctx.analyze ? new Map() : ctx.runs?.get(src);
  const fillRun = () => {
    fillNo++;
    if (!ctx.analyze) return;
    const c = gs.fill;
    if (!c || gs.fillPattern || !pathBox || pathSegs > 12) { run = null; return; }
    const b = pathBox, r = run, near = r && c.every((v, k) => Math.abs(v - r.last[k]) < 0.08) && b.x0 <= r.box.x1 + 0.7 && b.x1 >= r.box.x0 - 0.7 && b.y0 <= r.box.y1 + 0.7 && b.y1 >= r.box.y0 - 0.7;
    if (!near) run = { box: { ...b }, last: c, colors: new Set(), dark: true, deep: true, area: 0 };
    run.last = c; run.colors.add(String(c)); run.dark &&= contrast(c, [1, 1, 1]) >= 2.5; run.deep &&= ctx.mapper.isDeep(c); run.area += pathArea();
    run.box = { x0: Math.min(run.box.x0, b.x0), y0: Math.min(run.box.y0, b.y0), x1: Math.max(run.box.x1, b.x1), y1: Math.max(run.box.y1, b.y1) };
    runs.set(fillNo, run);
  };
  /** "keep" or "map" for a strip of a run, otherwise null. */
  const runKind = () => {
    const r = runs?.get(fillNo);
    if (!r) return null;
    const { x0, y0, x1, y1 } = r.box, p = [apply(baseCtm, x0, y0), apply(baseCtm, x1, y0), apply(baseCtm, x0, y1), apply(baseCtm, x1, y1)], xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    return (r.dark && ctx.textPoints?.anyIn(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys))) || (r.deep && w * h >= 8000) ? "keep" : "map";
  };

  /** Colour of a shading pattern of this stream at a point of the page, or null when it is not known. */
  const gradients = new Map();
  const gradientOf = (name) => {
    if (gradients.has(name)) return gradients.get(name);
    let at = null;
    const p = resGet(resources, "Pattern", name);
    if (p && p.isStream() && p.get("PatternType").asNumber() === 1) { const c = tileColor(p); at = c && (() => c); }
    else if (p && p.isDictionary() && p.get("PatternType").asNumber() === 2) {
      const mo = p.get("Matrix"), m = mo.isArray() && mo.length === 6 ? [0, 1, 2, 3, 4, 5].map((k) => mo.get(k).asNumber()) : IDENT;
      at = shadingAt(p.get("Shading"), mul(m, baseCtm)); // a pattern belongs to the page or form, not to the current matrix
    }
    gradients.set(name, at);
    return at;
  };
  /** Ground colour of a tiling pattern: what its cell is filled with first, when that fills the whole cell. */
  const tileColor = (p) => {
    const bb = p.get("BBox"), res = p.get("Resources");
    if (!bb.isArray() || bb.length !== 4 || p.get("PaintType").asNumber() !== 1) return null;
    const [x0, y0, x1, y1] = [0, 1, 2, 3].map((k) => bb.get(k).asNumber());
    let color = [0, 0, 0], rect = null, cs = null;
    for (const { op, operands } of tokenize(ctx.readStream(p)).slice(0, 40)) {
      const v = nums(operands);
      if (op === "g") { const [q] = components(v, 1); color = [q, q, q]; }
      else if (op === "rg") color = components(v, 3);
      else if (op === "k") color = cmykToRgb(...components(v, 4));
      else if (op === "cs") cs = colorSpaceInfo(operands[0]?.value, res.isNull() ? null : res);
      else if (op === "sc" || op === "scn") { if (!cs?.conv) return null; color = cs.conv(v); }
      else if (op === "re") rect = v;
      else if (op === "f" || op === "F" || op === "f*") {
        if (!rect || !color) return null;
        const [x, y, w, h] = rect, near = 0.05 * Math.max(x1 - x0, y1 - y0);
        return Math.min(x, x + w) <= x0 + near && Math.max(x, x + w) >= x1 - near && Math.min(y, y + h) <= y0 + near && Math.max(y, y + h) >= y1 - near ? color : null;
      } else if (!["q", "n", "w", "J", "j", "M", "d", "G", "RG", "K", "CS", "gs", "i", "ri"].includes(op)) return null;
    }
    return null;
  };
  const shadingAt = (sh, m) => {
    let color = null;
    try { color = shadingColor(sh, colorSpaceFromObject(sh.get("ColorSpace"), resources)); } catch (e) { if (e instanceof WebAssembly.RuntimeError) throw e; }
    const inv = color && invert(m);
    return color && ((x, y) => color(...apply(inv, x, y)));
  };
  /** A dark gradient with light text on it was designed that way and stays, like a dark box does. */
  const madeForLightText = (grad, b, test) => {
    if (!ctx.textPoints?.anyIn(b.x0, b.y0, b.x1, b.y1, test)) return false;
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
      const c = grad(b.x0 + ((i + 0.5) / 5) * (b.x1 - b.x0), b.y0 + ((j + 0.5) / 5) * (b.y1 - b.y0));
      if (c && contrast(c, [1, 1, 1]) < 2.5) return false;
    }
    return true;
  };

  /** Emit the colour for a fill of the given role. Returns the mapped rgb (if a plain colour). */
  /** Position of the text being painted, and what lies under it. */
  function textBackdrop() {
    // first, middle and last letter: a string may start outside the box that holds most of it
    const m = mul(mul([gs.fontSize, 0, 0, gs.fontSize, 0, 0], tm), gs.ctm);
    const v = gs.font?.vertical, first = v ? textLead - 0.25 : textLead + 0.25, last = v ? Math.min(first, textEnd + 0.25) : Math.max(first, textEnd - 0.25);
    const at = (t) => (v ? apply(m, 0, t) : apply(m, t, 0.3)), [x, y] = at((first + last) / 2);
    if (ctx.analyze) return { x, y, bd: null };
    let bd = backdropAt(x, y), all = null; // all: a string that lies on more than one thing
    if (Math.abs(last - first) > 0.5) {
      const a = backdropAt(...at(first)), b = backdropAt(...at(last));
      const same = (p, q) => p === q || (!!p && !!q && !!p.keep === !!q.keep && String(p.color) === String(q.color));
      if (!same(a, bd) && same(a, b)) bd = a; // the middle letter is the exception (e.g. a marked word)
      else if (!same(a, bd) || !same(b, bd)) all = [bd, a, b];
    }
    return { x, y, bd, all };
  }
  function paintFill(role) {
    let bd = null, linked = false, all = null;
    if (role === "text") {
      const at = textBackdrop(), { x, y } = at;
      if (ctx.analyze) { // analysis pass: only record where light text sits
        if (gs.fill && !gs.fillPattern && rgbL(gs.fill) > 0.6) addTextPoint(x, y); else addDarkPoint(x, y);
        return null;
      }
      bd = at.bd; all = at.all;
      ctx.stats.text++;
      // coloured text on a link gets the theme's link colour (black entries of a contents list do not)
      linked = !!ctx.links && !!gs.fill && Math.max(...gs.fill) - Math.min(...gs.fill) > 0.25 && ctx.links.some((l) => x >= l[0] && x <= l[2] && y >= l[1] && y <= l[3]);
    } else if (ctx.analyze) {
      // light letters drawn as shapes mark the box below them as made for light text, too
      if (isOutline() && gs.fill && !gs.fillPattern && gs.alpha > 0.5 && rgbL(gs.fill) > 0.85 && (Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) < 16 || coverage(10) <= 0.7)) addTextPoint((pathBox.x0 + pathBox.x1) / 2, (pathBox.y0 + pathBox.y1) / 2);
      return null;
    } else if (pathBox) {
      bd = backdropAt((pathBox.x0 + pathBox.x1) / 2, (pathBox.y0 + pathBox.y1) / 2);
    }
    if (gs.fillPattern) {
      // Patterns over unchanged content (photo overlays) stay; otherwise remap the gradient stops.
      if (unchanged(bd)) { emitPattern("fill", gs.fillPattern); return { keep: true }; }
      if (darkens()) setBlend(ctx.mapper.mixMode);
      const back = bd ? bd.color : null;
      // the colours of a gradient at every point, for the text that is painted on it later
      const grad = role === "text" ? null : gradientOf(gs.fillPattern);
      if (grad && pathBox && madeForLightText(grad, pathBox, pathTest())) {
        emitPattern("fill", gs.fillPattern);
        return { sample: (x, y) => { const c = grad(x, y); return c && { color: c, changed: false, surface: true, orig: c }; } };
      }
      const pname = role === "text"
        ? remapPattern(ctx, resources, gs.fillPattern, "T" + (back ? back.map((v) => Math.round(v * 20)).join("-") : ""), (c) => ctx.mapper.mapText(c, back))
        : remapPattern(ctx, resources, gs.fillPattern, "P", (c) => ctx.mapper.mapPaint(c));
      emitPattern("fill", pname || gs.fillPattern, role === "text" ? (c) => ctx.mapper.mapText(c, back) : ctx.mapper.mapPaint);
      // tiling textures and gradients that cannot be evaluated are no backdrop
      return pname && grad ? { sample: (x, y) => { const c = grad(x, y); return c && { color: ctx.mapper.mapPaint(c), changed: true, orig: c }; } } : null;
    }
    if (gs.fill === undefined || gs.fill === null) return null;
    inherited();
    let rgb;
    if (role === "stencil") { // an image mask: bitmap letters, icons, the ink of a scan
      if (darkens()) setBlend("Normal");
      emitRgb("fill", inkOn(gs.fill, boxBackdrop()));
      return null;
    }
    if (role === "text") {
      if (unchanged(bd)) { rgb = bd.keep ? gs.fill : asDesigned(gs.fill, bd); ctx.stats.textKept++; }
      else { rgb = linked ? ctx.mapper.ensureContrast(ctx.mapper.link, bd ? bd.color : ctx.mapper.bg) : ctx.mapper.mapText(gs.fill, bd ? bd.color : null); if (darkens()) setBlend("Normal"); }
      if (all) { // the colour that can be read on all of it
        const grounds = all.filter((b) => !b?.keep).map((b) => b?.color ?? ctx.mapper.bg), worst = (c) => Math.min(...grounds.map((g) => contrast(c, g)));
        if (grounds.length && worst(rgb) < 3) for (const c of [gs.fill, ...grounds.map((g) => ctx.mapper.mapText(gs.fill, g))]) if (worst(c) > worst(rgb) * 1.3) rgb = c;
      }
    } else if (gs.textClip) {
      rgb = unchanged(bd) ? gs.fill : ctx.mapper.mapText(gs.fill, bd?.color ?? null); // a rectangle seen through letters
      if (darkens()) setBlend("Normal");
    } else if (darkens() && unchanged(bd) && !bd.surface) {
      rgb = gs.fill; setBlend(gs.blend); // shade on a photo: as designed
    } else if (!darkens() && unchanged(bd) && rgbL(gs.fill) > 0.85 && pathBox && isMark() && !ctx.textPoints?.dark?.anyIn(pathBox.x0, pathBox.y0, pathBox.x1, pathBox.y1, pathTest())) {
      // a white bar, letter or icon on a dark banner or a photo. (One with text on it is a label, which turns dark like paper.)
      emitRgb("fill", gs.fill);
      return { rgb: gs.fill, kept: true };
    } else if (unchanged(bd) && isOutline()) {
      rgb = bd.keep ? gs.fill : asDesigned(gs.fill, bd); // lettering on a photo or on a banner that keeps its colour
      if (darkens()) setBlend("Normal");
    } else {
      // A "surface" is a container that carries light text (dark card / banner designed for light
      // text). Such dark surfaces keep their colour; everything else (logos, icons, rules) is mapped.
      const lettering = isOutline() && pathSegs > 16, inRun = lettering ? null : runKind();
      // a thin bar is a line: an underline, a rule or a border
      const line = !inRun && !pathOther && pathBox && Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) < 3 && !darkens() ? boxBackdrop(1.5) : null;
      if (line) { rgb = inkOn(gs.fill, line); emitRgb("fill", rgb); return { rgb, kept: !!unchanged(line) }; }
      const surface = !inRun && (!lettering && pathBox && pathBox.x1 - pathBox.x0 >= 12 && pathBox.y1 - pathBox.y0 >= 12 &&
        !!ctx.textPoints?.anyIn(pathBox.x0, pathBox.y0, pathBox.x1, pathBox.y1, pathTest()));
      // large coloured areas that are dark already (book covers, side bars) need no lightening
      const large = !lettering && !inRun && pathBox && (pathBox.x1 - pathBox.x0) * (pathBox.y1 - pathBox.y0) >= 8000 && ctx.mapper.isDeep(gs.fill);
      // bullets, marks and other small shapes go by what they are drawn on, like lines and icons (light labels turn dark like paper)
      const small = !surface && !inRun && !darkens() && pathBox && !(rgbL(gs.fill) > 0.85 && Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) >= 16) && Math.max(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) <= (rgbL(gs.fill) < 0.35 ? 600 : 60) ? boxBackdrop() : null;
      // where the ground turned dark, one colour stays one colour, whatever the size (bars of a chart, squares of its key)
      const bySpot = small && (unchanged(small) || contrast(ctx.mapper.text, small.color) < 4.5);
      rgb = inRun === "keep" ? gs.fill : surface || large ? ctx.mapper.mapSurface(gs.fill) : bySpot ? inkOn(gs.fill, small) : ctx.mapper.mapPaint(gs.fill);
      // a dark surface kept as designed: text on it keeps its colour too (white stays white)
      if (rgb === gs.fill) { if (darkens()) setBlend("Normal"); emitRgb("fill", rgb); return { rgb, kept: true }; }
      if (isOutline()) {
        // as much contrast as in the original, up to the level required for text
        const was = contrast(gs.fill, bd ? bd.orig ?? [1, 1, 1] : [1, 1, 1]);
        if (was > 1.6) rgb = ctx.mapper.ensureContrast(rgb, bd?.color ?? ctx.mapper.bg, Math.min(4.5, was));
      }
      if (darkens()) {
        // opaque dark paint is ink. Light tints and translucent shadows only modify what is below them
        // (a shadow becomes invisible, as shadows are on a dark page): not a backdrop of their own
        if (gs.alpha > 0.9 && rgbL(gs.fill) < 0.35) setBlend("Normal");
        else {
          const t = tinted(gs.fill);
          setBlend(ctx.mapper.tintMode); emitRgb("fill", t.paint);
          return t.tint ? { tint: t.tint } : null;
        }
      }
    }
    emitRgb("fill", rgb);
    return { rgb };
  }
  /** Paint of a Multiply tint, and what it makes of a colour below it (null: nothing). */
  function tinted(rgb) {
    const paint = ctx.mapper.screenPaint(rgb), dark = ctx.mapper.tintMode === "Screen";
    return { paint, tint: dark && Math.max(...paint) < 0.02 ? null : dark ? (c, i) => c + paint[i] - c * paint[i] : (c, i) => c * paint[i] };
  }
  function paintStroke(role) {
    if (ctx.analyze) {
      if (role === "text" && gs.tr % 4 === 1 && gs.stroke && !gs.strokePattern && rgbL(gs.stroke) > 0.6) { const { x, y } = textBackdrop(); addTextPoint(x, y); }
      return;
    }
    const width = gs.lineWidth * Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2])), thick = role !== "text" && width >= 8 && pathBox && pathSegs <= 60;
    const area = () => { const h = width / 2; return { x0: pathBox.x0 - h, y0: pathBox.y0 - h, x1: pathBox.x1 + h, y1: pathBox.y1 + h, inside: strokeTest(pending, gs.ctm, h) }; };
    // a highlighter: the text below shows through
    if (thick && darkens() && gs.stroke && !gs.strokePattern && !(gs.strokeAlpha > 0.9 && rgbL(gs.stroke) < 0.35)) {
      const t = tinted(gs.stroke);
      inherited();
      setBlend(ctx.mapper.tintMode); emitRgb("stroke", t.paint);
      if (t.tint) addRegion({ ...area(), tint: t.tint, orig: gs.stroke }, opacity(gs.strokeAlpha));
      return;
    }
    if (darkens()) setBlend("Normal");
    if (gs.strokePattern) {
      const pname = remapPattern(ctx, resources, gs.strokePattern, "P", (c) => ctx.mapper.mapPaint(c));
      emitPattern("stroke", pname || gs.strokePattern, ctx.mapper.mapPaint);
      return;
    }
    if (gs.stroke === undefined || gs.stroke === null) return;
    inherited();
    if (role === "text") {
      const { bd } = textBackdrop();
      emitRgb("stroke", !unchanged(bd) ? ctx.mapper.mapText(gs.stroke, bd ? bd.color : null) : bd.keep ? gs.stroke : asDesigned(gs.stroke, bd));
      return;
    }
    const lineColor = (on) => {
      if (on) return inkOn(gs.stroke, on);
      // light lines on a photo or on a dark area that keeps its colour stay light
      const light = pathBox && rgbL(gs.stroke) > 0.6 && unchanged(backdropAt((pathBox.x0 + pathBox.x1) / 2, (pathBox.y0 + pathBox.y1) / 2));
      return light ? gs.stroke : ctx.mapper.mapPaint(gs.stroke);
    };
    // a very thick line is an area: a bar or a banner, with text on it
    if (thick) {
      const box = area();
      const surface = !!ctx.textPoints?.anyIn(box.x0, box.y0, box.x1, box.y1, box.inside), rgb = surface ? ctx.mapper.mapSurface(gs.stroke) : lineColor(boxBackdrop());
      emitRgb("stroke", rgb);
      addRegion({ ...box, color: rgb, orig: gs.stroke, changed: rgb !== gs.stroke, surface: rgb === gs.stroke }, opacity(gs.strokeAlpha));
      return;
    }
    // lines inside a photo or a box go by what they are drawn on; a frame around it is on the page
    emitRgb("stroke", lineColor(boxBackdrop(1.5)));
  }

  const nums = (ops) => ops.filter((o) => o.type === "number").map((o) => o.value);

  /** Is a remembered clip (gs.clipShape) made of letters, not the outline of a picture? */
  function isLettering(s) {
    if (!s || s.segs < 40) return false;
    if (s.letters === undefined) {
      pathBox = s.box; shape = insideTest(s.path, s.ctm, s.evenOdd);
      s.letters = coverage() < 0.4;
      flushPath();
    }
    return s.letters;
  }

  /** Remember a filled path as backdrop of what is painted later. */
  function noteFill(res) {
    if (!res || !pathBox) return;
    const paint = { color: res.rgb, orig: gs.fill, changed: !res.kept, surface: res.kept };
    if (res.sample) { if (!pathOther || pathSegs <= 60) addRegion({ ...pathBox, inside: pathOther || pathRects.length > 1 ? inShape() : pathTest(), sample: res.sample }); }
    else if (res.tint) { if (pathSegs <= 60) addRegion({ ...pathBox, inside: pathOther || pathRects.length > 1 ? inShape() : pathTest(), tint: res.tint, orig: gs.fill }); }
    else if (res.keep) addRegion({ ...pathBox, inside: pathTest(), keep: true });
    else if (res.rgb && !pathOther) {
      const inside = pathTest();
      for (const [x, y, w, h] of pathRects) {
        const c = [apply(gs.ctm, x, y), apply(gs.ctm, x + w, y), apply(gs.ctm, x, y + h), apply(gs.ctm, x + w, y + h)], xs = c.map((q) => q[0]), ys = c.map((q) => q[1]);
        addRegion({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), ...paint, ...(inside ? { inside } : {}) });
      }
    } else if (res.rgb && (pathSegs <= (isOutline() ? 16 : 60) || (pathSegs <= 600 && Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) >= 12 && isArea())) && (pathBox.x1 - pathBox.x0) * (pathBox.y1 - pathBox.y0) > 400) { // more segments: a drawing or a line of letters
      addRegion({ ...pathBox, inside: inShape(), ...paint }); // e.g. rounded cards
    }
  }

  /**
   * An image of a single colour is paint, not a picture. Design software exports flattened pages this
   * way: whole paragraphs are one black pixel, stretched and clipped to the shapes of the letters.
   */
  function paintFlat(color) {
    const was = [gs.fill, gs.fillPattern], c = gs.clip, s = gs.clipShape;
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) addPt(x, y);
    if (c) pathBox = { x0: Math.max(pathBox.x0, c.x0), y0: Math.max(pathBox.y0, c.y0), x1: Math.min(pathBox.x1, c.x1), y1: Math.min(pathBox.y1, c.y1) };
    if (pathBox.x1 > pathBox.x0 && pathBox.y1 > pathBox.y0) {
      if (s) { pending = s.path; shapeCtm = s.ctm; shapeEvenOdd = s.evenOdd; pathSegs = s.segs; pathOther = true; } else { pathRects = [[0, 0, 1, 1]]; pathSegs = 1; }
      gs.fill = color; gs.fillPattern = null;
      // a dark tile (night sky, part of a dark picture) stays; a thin dark line does so only on a dark ground
      const tile = !s && !ctx.analyze && (rgbL(color) < 0.4 || ctx.mapper.isDeep(color)) && (Math.min(pathBox.x1 - pathBox.x0, pathBox.y1 - pathBox.y0) >= 3 ||
        unchanged(backdropAt((pathBox.x0 + pathBox.x1) / 2, (pathBox.y0 + pathBox.y1) / 2)));
      if (tile) { if (darkens()) setBlend("Normal"); emitRgb("fill", color); }
      const res = tile ? { rgb: color, kept: true } : paintFill("fill");
      if (!ctx.analyze) noteFill(res);
      [gs.fill, gs.fillPattern] = was;
    }
    pending = []; shapeCtm = null;
    flushPath();
    if (!ctx.analyze) out.push({ op: "re", operands: [0, 0, 1, 1].map(num) }, { op: "f", operands: [] });
  }

  /** Colour of an image mask, which paints with the fill colour. */
  function paintStencil() {
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) addPt(x, y);
    paintFill("stencil");
    flushPath();
  }

  /** Draw an image: a converted copy under a new name, or the original. xo: the image XObject. */
  function paintImage(xo, name, original) {
    const flat = ctx.flatColor?.(xo);
    if (flat) { paintFlat(flat); return; }
    // a dark image that is only visible through the shapes of letters is text: it must become light
    const letters = !ctx.analyze && (!!gs.textClip || isLettering(gs.clipShape));
    const mid = darkens() ? backdropAt(...apply(gs.ctm, 0.5, 0.5)) : null;
    // drawn size in points: the compression option reduces images to a resolution that fits it
    const conv = ctx.analyze || !ctx.convertImage ? null : ctx.convertImage(xo, Math.max(Math.hypot(gs.ctm[0], gs.ctm[1]), Math.hypot(gs.ctm[2], gs.ctm[3])), letters);
    if (conv?.newRef && !letters && (xo.get("SMask").isStream() || !xo.get("Mask").isNull())) {
      // a dark logo with a see-through ground on a bright box: made light, it would vanish
      const c = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => apply(gs.ctm, x, y)), was = pathBox;
      pathBox = { x0: Math.min(...c.map((q) => q[0])), y0: Math.min(...c.map((q) => q[1])), x1: Math.max(...c.map((q) => q[0])), y1: Math.max(...c.map((q) => q[1])) };
      const on = boxBackdrop();
      pathBox = was;
      if (on && !on.keep && contrast(ctx.mapper.text, on.color) < 3) {
        let own = 0, now = 0, n = 0;
        for (let i = 0; i < 256; i++) { const q = conv.sample(((i % 16) + 0.5) / 16, (Math.floor(i / 16) + 0.5) / 16); if (q) { n++; own += contrast(q.orig ?? q.color, on.color); now += contrast(q.color, on.color); } }
        if (n && now / n < 2.5 && own > now * 1.3) { if (darkens()) setBlend("Normal"); out.push(original); return; }
      }
    }
    if (conv && !letters) { // unit square -> device space bbox, with pixel sampler for text backdrop
      const m = gs.ctm; const pts = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)];
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const inv = invert(m);
      addRegion({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), sample: (x, y) => { const [u, v] = apply(inv, x, y); return u < -1e-3 || v < -1e-3 || u > 1.001 || v > 1.001 ? null : conv.sample(u, 1 - v); } });
    }
    // an unchanged photo on the dark page would be multiplied into black
    if (darkens()) setBlend(conv?.newRef ? ctx.mapper.mixMode : unchanged(mid) ? gs.blend : "Normal");
    if (!conv?.newRef) { out.push(original); return; }
    // the new object's number is part of the name: pages that share one resources dictionary may draw
    // different versions of the image (page modes)
    const nn = name + "_dkI" + conv.newRef.asIndirect();
    let xd = resources.get("XObject");
    if (!xd.isDictionary()) { resources.put("XObject", ctx.doc.newDictionary()); xd = resources.get("XObject"); }
    xd.put(nn, conv.newRef);
    out.push({ op: "Do", operands: [{ type: "name", raw: nameToken(nn), value: nn }] });
  }

  // A form can paint with the colours of its caller. Which forms do is known once they have been read.
  const uses = ctx.formUses ?? (ctx.formUses = new Map());
  const colours = (fill, stroke, id) => (uses.get(id) === false ? "" : [fill, stroke].map((c) => (c ? c.map((v) => v.toFixed(2)).join() : "")).join("/"));
  const given = (id) => ({ startFill: gs.fillPattern ? undefined : gs.fill ?? undefined, startStroke: gs.strokePattern ? undefined : gs.stroke ?? undefined, sees: { get used() { return false; }, set used(v) { uses.set(id, true); inherited(); } } });
  /** Light text inside a form (analysis pass), in the form's own space; measured once per form. */
  function formTextPoints(xo, fres, id) {
    let key = String(id);
    const memo = ctx.formPoints ?? (ctx.formPoints = new Map());
    key += "|" + colours(gs.fillPattern ? null : gs.fill, gs.strokePattern ? null : gs.stroke, id);
    if (memo.has(key)) return memo.get(key);
    memo.set(key, new Points()); // a form that draws itself
    const textPoints = new Points();
    rewriteStream(ctx.readStream(xo), fres, { ...ctx, ...FRESH, ...given(id), textPoints, regions: new Regions(), depth: (ctx.depth ?? 0) + 1 }, IDENT, true);
    memo.set(key, textPoints);
    return textPoints;
  }

  /** Draw a form: copy-on-write, because the original may also be used by a soft mask (whose
   *  luminosity must not change), a kept page or an annotation. */
  function paintForm(xo, name, original) {
    const fmo = xo.get("Matrix");
    const fm = fmo.isArray() && fmo.length === 6 ? [0, 1, 2, 3, 4, 5].map((k) => fmo.get(k).asNumber()) : IDENT;
    const base = mul(fm, gs.ctm);
    const ownRes = !xo.get("Resources").isNull();
    const fres = ownRes ? xo.get("Resources") : resources;
    const id = xo.isIndirect() && xo.isStream() ? xo.asIndirect() : null, off = hidden() || !!ctx.hiddenLayer?.(xo.get("OC"));
    if (id === null || (ctx.depth ?? 0) >= MAX_DEPTH) { if (!ownRes && ctx.used) ctx.used.all = true; out.push(original); return; }
    if (ctx.analyze) {
      const points = off ? null : formTextPoints(xo, fres, id);
      if (points) { for (const [x, y] of points.list) ctx.textPoints.push(apply(base, x, y)); for (const [x, y] of points.dark?.list ?? []) (ctx.textPoints.dark ??= new Points()).push(apply(base, x, y)); }
      return;
    }
    // a form that sets no colour paints with the caller's (usually the default black): the mapped
    // colours must be in effect before it is drawn
    if (gs.fillPattern) paintFill("fill"); else if (gs.fill) emitRgb("fill", ctx.mapper.mapPaint(gs.fill));
    if (gs.strokePattern || gs.stroke) paintStroke("stroke");
    if (darkens()) setBlend(ctx.mapper.mixMode);

    // One converted version per situation: what lies under the form, and whether light text of the
    // page sits on it (its dark areas then keep their colour).
    const bb = xo.get("BBox"), b = bb.isArray() && bb.length === 4 ? [0, 1, 2, 3].map((k) => bb.get(k).asNumber()) : [0, 0, 0, 0];
    const cs = [apply(base, b[0], b[1]), apply(base, b[2], b[1]), apply(base, b[0], b[3]), apply(base, b[2], b[3])];
    const x0 = Math.min(...cs.map((c) => c[0])), x1 = Math.max(...cs.map((c) => c[0])), y0 = Math.min(...cs.map((c) => c[1])), y1 = Math.max(...cs.map((c) => c[1]));
    const about = (bd) => (bd ? (bd.keep ? "keep" : bd.color.map((v) => v.toFixed(1)).join() + !!bd.changed) : "");
    const under = [about(backdropAt((x0 + x1) / 2, (y0 + y1) / 2))];
    if (regions.length) for (let i = 0; i < 40; i++) { const u = about(backdropAt(x0 + (((i % 4) + 0.5) / 4) * (x1 - x0), y0 + ((Math.floor(i / 4) + 0.5) / 10) * (y1 - y0))); if (u !== under.at(-1)) under.push(i + u); }
    const light = (ctx.textPoints?.anyIn(x0, y0, x1, y1) ? "l" : "") + (ctx.textPoints?.dark?.anyIn(x0, y0, x1, y1) ? "d" : "");
    // a transparency group is blended as a whole; any other form goes on with the caller's opacity
    const grouped = xo.get("Group").isDictionary(), alpha = grouped ? opacity() : (ctx.alpha ?? 1) * (gs.masked ? 0.6 : 1), startAlpha = grouped ? 1 : gs.alpha, startStrokeAlpha = grouped ? 1 : gs.strokeAlpha;
    const makeKey = () => [colours(gs.fillPattern ? null : gs.fill, gs.strokePattern ? null : gs.stroke, id), (alpha * startAlpha).toFixed(1), id, ctx.variant ?? "", under.join(";"), light, off].join("|");
    let hit = ownRes ? ctx.formCache.get(makeKey()) : undefined;
    if (hit && uses.get(id)) inherited();
    if (!hit) {
      const start = regions.length;
      const turned = (Math.abs(base[1]) > 1e-3 || Math.abs(base[2]) > 1e-3) && (Math.abs(base[0]) > 1e-3 || Math.abs(base[3]) > 1e-3), un = invert(base);
      const startClip = x1 > x0 && y1 > y0 ? { x0, y0, x1, y1, tests: turned ? [(x, y) => { const [u, v] = apply(un, x, y); return u >= Math.min(b[0], b[2]) && u <= Math.max(b[0], b[2]) && v >= Math.min(b[1], b[3]) && v <= Math.max(b[1], b[3]); }] : [] } : null;
      const s = rewriteStream(ctx.readStream(xo), fres, { ...ctx, ...given(id), alpha, startAlpha, startStrokeAlpha, startClip, hidden: false, ...(off ? { regions: new Regions() } : {}), depth: (ctx.depth ?? 0) + 1 }, base, true);
      const nd = copyDict(ctx.doc, xo, ["Length", "Filter", "DecodeParms", "Group"]);
      const grp = xo.get("Group");
      if (grp.isDictionary()) nd.put("Group", copyDict(ctx.doc, grp));
      const nref = ctx.doc.addStream(ctx.toBytes(s), nd);
      ctx.rgbGroup?.(nref);
      hit = { nref, base, regions: regions.slice(start) };
      if (gs.clip) for (let k = start; k < regions.length; k++) regions.list[k] = clipped(regions.list[k]); // the clip around the form belongs to this place only
      if (!uses.has(id) && !gs.fillPattern && !gs.strokePattern) uses.set(id, false);
      if (ownRes) ctx.formCache.set(makeKey(), hit);
      ctx.stats.forms++;
    } else {
      // drawn before (e.g. a template on every page): text on it must still find its shapes
      const move = mul(invert(hit.base), base), back = invert(move);
      const same = move.every((v, k) => Math.abs(v - IDENT[k]) < 1e-6);
      for (const g of hit.regions) {
        if (same) { regions.push(clipped(g)); continue; }
        const p = [apply(move, g.x0, g.y0), apply(move, g.x1, g.y0), apply(move, g.x0, g.y1), apply(move, g.x1, g.y1)];
        const xs = p.map((c) => c[0]), ys = p.map((c) => c[1]);
        regions.push(clipped({ ...g, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), ...(g.sample ? { sample: (x, y) => g.sample(...apply(back, x, y)) } : {}), ...(g.inside ? { inside: (x, y) => g.inside(...apply(back, x, y)) } : {}) }));
      }
    }
    const nn = name + "_dk" + hit.nref.asIndirect();
    resources.get("XObject").put(nn, hit.nref);
    out.push({ op: "Do", operands: [{ type: "name", raw: nameToken(nn), value: nn }] });
  }

  // ---- text position ----
  let clipText = null; // text of this BT ... ET that becomes a clip: a point on it
  let textLead = 0, textEnd = 0; // first and end of the last letter of the string being painted, in font sizes
  const fonts = new Map();
  const metrics = (font) => {
    if (!font || font.isNull() || !font.isDictionary()) return null;
    const memo = ctx.fontCache ?? (ctx.fontCache = new Map()), key = font.isIndirect() ? font.asIndirect() : null;
    let m = key === null ? undefined : memo.get(key);
    if (!m) { try { m = fontMetrics(font, ctx.standardWidth); } catch { m = { bytes: 1, width: () => 0.5 }; } if (key !== null) memo.set(key, m); }
    return m;
  };
  /** Advance of a Tj/TJ operand in text space, and the width of its leading spaces. */
  function measure(items) {
    const m = gs.font ?? { bytes: 1, width: () => 0.5 }, scale = m.vertical ? 1 : gs.hScale; // vertical: downwards, so negative
    let w = 0, lead = 0, end = 0, started = false;
    for (const o of items) {
      if (o.type === "number") { w -= (o.value / 1000) * gs.fontSize * scale; continue; }
      if (o.type !== "string") continue;
      const b = stringBytes(o.raw);
      for (let i = 0; i < b.length; i += m.bytes) {
        const code = m.bytes === 2 ? b[i] * 256 + (b[i + 1] ?? 0) : b[i], space = m.bytes === 1 && code === 32;
        if (!space && !started) { started = true; lead = w; }
        w += (m.width(code) * gs.fontSize + gs.charSpace + (space ? gs.wordSpace : 0)) * scale;
        if (!space) end = w;
      }
    }
    return gs.fontSize ? { w, lead: lead / gs.fontSize, end: end / gs.fontSize } : { w, lead: 0, end: 0 };
  }

  for (const ins of instrs) {
    const { op, operands } = ins;

    // ---- path construction: buffer until the painting operator ----
    if (PATH_OPS.has(op)) {
      const v = nums(operands);
      if (op === "re") { const [x, y, w, h] = v; pathRects.push([x, y, w, h]); addPt(x, y); addPt(x + w, y + h); addPt(x + w, y); addPt(x, y + h); }
      else if (op !== "h" && op !== "W" && op !== "W*") { for (let k = 0; k + 1 < v.length; k += 2) addPt(v[k], v[k + 1]); pathOther = true; }
      if (op !== "W" && op !== "W*") pathSegs++;
      pending.push(ins);
      continue;
    }
    if (PAINT_OPS.has(op)) {
      const clips = pathBox && pending.some((p) => p.op === "W" || p.op === "W*") ? pathBox : null;
      // a clip in the shape of letters is remembered: what is painted through it is lettering (paintFlat)
      const letters = clips && pathOther && pathSegs >= 4 ? { path: pending, ctm: gs.ctm, box: pathBox, segs: pathSegs, evenOdd: pending.some((p) => p.op === "W*") } : null;
      if (clips) shapeEvenOdd = pending.some((p) => p.op === "W*");
      const test = clips && pathSegs <= 300 ? pathTest() : null; // a clip that is more than a box
      shape = null;
      const clip = () => {
        if (letters) gs.clipShape = letters;
        if (!clips) return;
        const c = gs.clip, tests = [...(c?.tests ?? []), ...(test ? [test] : [])];
        gs.clip = c ? { x0: Math.max(c.x0, clips.x0), y0: Math.max(c.y0, clips.y0), x1: Math.min(c.x1, clips.x1), y1: Math.min(c.y1, clips.y1), tests } : { ...clips, tests };
      };
      if (op === "n") { flushPath(); clip(); out.push(ins); continue; }
      const fills = !(op === "S" || op === "s");
      const strokes = op === "S" || op === "s" || op.startsWith("B") || op.startsWith("b");
      let res = null;
      shapeEvenOdd = op.includes("*");
      if (fills) fillRun();
      if (fills) res = paintFill("fill");
      if (strokes) paintStroke("stroke");
      if (fills) noteFill(res);
      flushPath();
      clip();
      // the colorant None paints nothing (its colour was dropped, so the operator must not paint either)
      const noFill = fills && gs.fill === null && !gs.fillPattern, noStroke = strokes && gs.stroke === null && !gs.strokePattern;
      out.push(noFill || noStroke ? { op: PAINT_WITHOUT[(fills && !noFill ? "f" : "") + (strokes && !noStroke ? "s" : "")](op), operands: [] } : ins);
      continue;
    }
    if (pending.length) flushPath(); // malformed stream: path not terminated

    switch (op) {
      case "q": stack.push({ ...gs }); out.push(ins); break;
      // an unmatched Q would pop the page wrapper's q and reset colours behind our back: drop it
      case "Q": if (stack.length) { gs = stack.pop(); out.push(ins); } break;
      case "cm": { const v = nums(operands); if (v.length === 6) gs.ctm = mul(v, gs.ctm); out.push(ins); break; }

      // ---- colour setting: record original, drop instruction ----
      case "g": { const [v] = components(nums(operands), 1); gs.fill = [v, v, v]; } gs.fillPattern = null; gs.fillCS = colorSpaceInfo("DeviceGray"); break;
      case "G": { const [v] = components(nums(operands), 1); gs.stroke = [v, v, v]; } gs.strokePattern = null; gs.strokeCS = colorSpaceInfo("DeviceGray"); break;
      case "rg": gs.fill = components(nums(operands), 3); gs.fillPattern = null; gs.fillCS = colorSpaceInfo("DeviceRGB"); break;
      case "RG": gs.stroke = components(nums(operands), 3); gs.strokePattern = null; gs.strokeCS = colorSpaceInfo("DeviceRGB"); break;
      case "gs": {
        const g = operands[0] ? resGet(resources, "ExtGState", operands[0].value) : null;
        out.push(ctx.analyze || !g ? ins : withoutOverprint(g, operands[0].value) ?? ins);
        if (!g || !g.isDictionary()) break;
        const bm = g.get("BM"), first = bm.isArray() ? bm.get(0) : bm;
        if (first.isName()) gs.blend = gs.eBlend = first.asName();
        if (g.get("LW").isNumber()) gs.lineWidth = g.get("LW").asNumber();
        if (g.get("ca").isNumber()) gs.alpha = g.get("ca").asNumber();
        if (g.get("CA").isNumber()) gs.strokeAlpha = g.get("CA").asNumber();
        const sm = g.get("SMask");
        if (!sm.isNull()) gs.masked = sm.isDictionary(); // or /None
        break;
      }
      case "k": gs.fill = cmykToRgb(...components(nums(operands), 4)); gs.fillPattern = null; gs.fillCS = colorSpaceInfo("DeviceCMYK"); break;
      case "K": gs.stroke = cmykToRgb(...components(nums(operands), 4)); gs.strokePattern = null; gs.strokeCS = colorSpaceInfo("DeviceCMYK"); break;
      case "cs": case "CS": {
        const info = colorSpace(operands[0]?.value);
        const fill = op === "cs";
        // initial colour: black, except Indexed (entry 0 of the lookup table) and spot inks (full tint)
        const init = info.indexed ? info.conv([0]) : info.tint ? info.conv(new Array(info.n).fill(1)) : [0, 0, 0];
        if (fill) { gs.fillCS = info; if (!info.pattern) { gs.fillPattern = null; gs.fill = init; } }
        else { gs.strokeCS = info; if (!info.pattern) { gs.strokePattern = null; gs.stroke = init; } }
        if (info.approx) ctx.stats.approxColor++;
        break;
      }
      case "sc": case "scn": case "SC": case "SCN": {
        const fill = op === "sc" || op === "scn";
        const info = fill ? gs.fillCS : gs.strokeCS;
        if (info.pattern) {
          const nameOp = operands.find((o) => o.type === "name");
          if (nameOp) { if (fill) gs.fillPattern = nameOp.value; else gs.strokePattern = nameOp.value; ctx.stats.patterns++; }
          // an uncoloured tiling pattern comes with its colour: "0.2 0.4 0.6 /P1 scn"
          const v = nums(operands), comps = v.length && info.base?.conv ? info.base.conv(v) : null;
          if (fill) gs.fillComps = comps; else gs.strokeComps = comps;
          break;
        }
        const v = nums(operands);
        while (v.length < info.n) v.push(0); // missing operands (damaged stream)
        const rgb = info.conv(v);
        if (fill) gs.fill = rgb; else gs.stroke = rgb;
        break;
      }

      case "w": gs.lineWidth = nums(operands)[0] ?? 1; out.push(ins); break;

      // ---- optional content ----
      case "BDC": {
        const oc = operands[0]?.value === "OC" && operands[1]?.type === "name" ? resGet(resources, "Properties", operands[1].value) : null;
        marked.push(!!oc && !!ctx.hiddenLayer?.(oc)); out.push(ins); break;
      }
      case "BMC": marked.push(false); out.push(ins); break;
      case "EMC": marked.pop(); out.push(ins); break;

      // ---- text state ----
      case "BT": tm = IDENT; tlm = IDENT; clipText = null; out.push(ins); break;
      case "ET": if (clipText) gs.textClip = clipText; clipText = null; out.push(ins); break;
      case "Tm": { const v = nums(operands); if (v.length === 6) tm = tlm = v; out.push(ins); break; }
      case "Td": { const [tx = 0, ty = 0] = nums(operands); tlm = mul([1, 0, 0, 1, tx, ty], tlm); tm = tlm; out.push(ins); break; }
      case "TD": { const [tx = 0, ty = 0] = nums(operands); gs.leading = -ty; tlm = mul([1, 0, 0, 1, tx, ty], tlm); tm = tlm; out.push(ins); break; }
      case "T*": tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; out.push(ins); break;
      case "TL": gs.leading = nums(operands)[0] ?? 0; out.push(ins); break;
      case "Tf": {
        gs.fontSize = operands[1]?.value ?? 1;
        const name = operands[0]?.value;
        let info = fonts.get(name); // looked up once per stream: fonts are selected thousands of times
        if (!info) {
          const font = name === undefined ? null : resGet(resources, "Font", name);
          fonts.set(name, (info = { m: metrics(font), t3: ctx.analyze || !font ? null : remapType3(ctx, resources, font) }));
        }
        gs.font = info.m;
        const t3 = info.t3;
        gs.type3 = null;
        if (!t3) { out.push(ins); break; }
        const nn = name + "_dkT" + t3.asIndirect();
        resources.get("Font").put(nn, t3);
        gs.type3 = { own: ins, dark: { op: "Tf", operands: [{ type: "name", raw: nameToken(nn), value: nn }, operands[1]] } };
        gs.type3.now = gs.type3.dark;
        out.push(gs.type3.dark);
        break;
      }
      case "Tc": gs.charSpace = nums(operands)[0] ?? 0; out.push(ins); break;
      case "Tw": gs.wordSpace = nums(operands)[0] ?? 0; out.push(ins); break;
      case "Tz": gs.hScale = (nums(operands)[0] ?? 100) / 100; out.push(ins); break;
      case "Tr": gs.tr = nums(operands)[0] ?? 0; out.push(ins); break;
      case "Tj": case "TJ": case "'": case '"': {
        if (op === "'" || op === '"') { tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; }
        if (op === '"') { const v = nums(operands); gs.wordSpace = v[0] ?? 0; gs.charSpace = v[1] ?? 0; }
        const { w, lead, end } = measure(op === "TJ" ? operands[0]?.items ?? [] : operands.slice(-1));
        textLead = lead; textEnd = end;
        const mode = gs.tr % 4;
        if (gs.type3 && !ctx.analyze) { // glyphs with colours of their own: on a photo or a bright box as they were designed
          const { bd } = textBackdrop(), use = bd && (unchanged(bd) || contrast(ctx.mapper.text, bd.color) < 4.5) ? gs.type3.own : gs.type3.dark;
          if (use !== gs.type3.now) { out.push(use); gs.type3 = { ...gs.type3, now: use }; }
        }
        if (gs.tr >= 4) { const { x, y } = textBackdrop(); clipText = [x, y]; }
        if (mode === 0 || mode === 2) paintFill("text");
        if (mode === 1 || mode === 2) paintStroke("text");
        textLead = textEnd = 0;
        tm = mul(gs.font?.vertical ? [1, 0, 0, 1, 0, w] : [1, 0, 0, 1, w, 0], tm);
        const noFill = (mode === 0 || mode === 2) && gs.fill === null && !gs.fillPattern, noStroke = (mode === 1 || mode === 2) && gs.stroke === null && !gs.strokePattern;
        if (noFill || noStroke) { // the colorant None: the text stays, unpainted
          const left = mode === 2 && !(noFill && noStroke) ? (noFill ? 1 : 0) : 3;
          out.push({ op: "Tr", operands: [num(left + (gs.tr >= 4 ? 4 : 0))] }, ins, { op: "Tr", operands: [num(gs.tr)] });
        } else out.push(ins);
        break;
      }

      // ---- XObjects ----
      case "Do": {
        const name = operands[0]?.value;
        const xo = name === undefined ? null : resGet(resources, "XObject", name);
        if (!xo || xo.isNull()) { out.push(ins); break; }
        const sub = xo.get("Subtype").isName() ? xo.get("Subtype").asName() : "";
        if (sub === "Form") paintForm(xo, name, ins);
        else if (sub === "Image") {
          marked.push(!!ctx.hiddenLayer?.(xo.get("OC")));
          if (!isTrue(xo.get("ImageMask"))) paintImage(xo, name, ins); else { paintStencil(); out.push(ins); }
          marked.pop();
        } else out.push(ins);
        break;
      }
      case "BI": {
        if (/\/(IM|ImageMask)\s+true/.test(ins.inline.dictRaw)) { paintStencil(); out.push(ins); break; }
        ctx.stats.inlineImages++;
        let xo = null;
        if (!ctx.analyze && ctx.convertImage && resources?.isDictionary()) {
          try { xo = inlineToXObject(ctx.doc, ins.inline, resources); } catch { /* unusual image: keep as is */ }
        }
        if (xo) paintImage(xo, "Inline", ins); else out.push(ins);
        break;
      }
      case "sh": {
        ctx.stats.shadings++;
        const name = operands[0]?.value;
        if (ctx.analyze || name === undefined) { out.push(ins); break; }
        const c = gs.clip, on = gs.textClip ? backdropAt(...gs.textClip) : c ? backdropAt((c.x0 + c.x1) / 2, (c.y0 + c.y1) / 2) : null;
        const sh = resGet(resources, "Shading", name), grad = sh && sh.isDictionary() ? shadingAt(sh, gs.ctm) : null;
        const box = c ?? { x0: -20000, y0: -20000, x1: 20000, y1: 20000 }, s = gs.clipShape, inside = s && s.segs <= 60 ? insideTest(s.path, s.ctm, s.evenOdd) : null;
        // on a photo or a dark area that keeps its colours, a gradient keeps them too; so does a dark one made for light text
        const same = unchanged(on) || (grad && c && !gs.textClip && madeForLightText(grad, c, inside));
        const back = on?.color ?? null, nn = same ? null : gs.textClip // letters filled with a gradient
          ? remapShadingResource(ctx, resources, name, (c) => ctx.mapper.mapText(c, back), "T" + (back ? back.map((v) => Math.round(v * 20)).join("-") : ""))
          : remapShadingResource(ctx, resources, name, (c) => ctx.mapper.mapPaint(c));
        if (darkens()) setBlend(same ? gs.blend : ctx.mapper.mixMode);
        if (grad && (same || nn) && !(s && s.segs > 60)) addRegion({ ...box, inside, sample: (x, y) => { const v = grad(x, y); return v && { color: same ? v : ctx.mapper.mapPaint(v), changed: !same, surface: same, orig: v }; } });
        out.push(nn ? { op: "sh", operands: [{ type: "name", raw: nameToken(nn), value: nn }] } : ins);
        break;
      }
      default: out.push(ins);
    }
  }
  if (pending.length) flushPath();
  if (ctx.analyze && ctx.runs) { const found = [...runs].filter(([, r]) => r.colors.size >= 4 && r.area >= 0.8 * (r.box.x1 - r.box.x0) * (r.box.y1 - r.box.y0)); if (found.length) ctx.runs.set(src, new Map(found)); }
  if (ctx.used?.res === resources && !ctx.analyze) for (const x of out) if (x.op === "Do" && x.operands[0]) ctx.used.names.add(x.operands[0].value);
  return serialize(out);
}

/** A path as straight edges in device space: x0, y0, x1, y1 of each. close: every part is closed, as filling does. */
function flatten(path, ctm, close) {
  const edges = [];
  let cur = [0, 0], start = cur;
  const line = (p) => { edges.push(cur[0], cur[1], p[0], p[1]); cur = p; };
  const curve = (a, b, c) => {
    const s = cur;
    for (let k = 1; k <= 8; k++) { const t = k / 8, u = 1 - t; line([0, 1].map((q) => u * u * u * s[q] + 3 * u * u * t * a[q] + 3 * u * t * t * b[q] + t * t * t * c[q])); }
  };
  for (const { op, operands } of path) {
    const v = operands.map((o) => o.value), p = (k) => apply(ctm, v[k], v[k + 1]);
    if (op === "m") { if (close) line(start); start = cur = p(0); }
    else if (op === "l") line(p(0));
    else if (op === "c") curve(p(0), p(2), p(4));
    else if (op === "v") curve(cur, p(0), p(2));
    else if (op === "y") curve(p(0), p(2), p(2));
    else if (op === "h") line(start);
    else if (op === "re") { if (close) line(start); start = cur = p(0); for (const [x, y] of [[v[0] + v[2], v[1]], [v[0] + v[2], v[1] + v[3]], [v[0], v[1] + v[3]]]) line(apply(ctm, x, y)); line(start); }
  }
  if (close) line(start);
  return Float64Array.from(edges);
}

/** Is a point inside a path? Curves are flattened when the first point is tested. */
function insideTest(path, ctm, evenOdd) {
  let edges = null;
  return (x, y) => {
    edges ??= flatten(path, ctm, true);
    let winding = 0, crossings = 0;
    for (let k = 0; k < edges.length; k += 4) {
      const ay = edges[k + 1], by = edges[k + 3];
      if (ay > y === by > y) continue;
      const ax = edges[k], bx = edges[k + 2];
      if (x >= ax + ((y - ay) / (by - ay)) * (bx - ax)) continue;
      crossings++; winding += by > ay ? 1 : -1;
    }
    return evenOdd ? crossings % 2 === 1 : winding !== 0;
  };
}

/** Is a point on a line along the path, h away from its middle at most? */
function strokeTest(path, ctm, h) {
  let edges = null;
  return (x, y) => {
    edges ??= flatten(path, ctm, false);
    for (let k = 0; k < edges.length; k += 4) {
      const ax = edges[k], ay = edges[k + 1], dx = edges[k + 2] - ax, dy = edges[k + 3] - ay, l = dx * dx + dy * dy, t = l ? ((x - ax) * dx + (y - ay) * dy) / l : -1;
      if (t >= 0 && t <= 1 && Math.hypot(x - ax - t * dx, y - ay - t * dy) <= h) return true;
    }
    return false;
  };
}

function invert(m) {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-12;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}
