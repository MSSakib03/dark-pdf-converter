// Content-stream colour rewriter with graphics-state tracking and lazy colour emission.
//
// Original colour operators are dropped; before every painting operator the colour mapped
// for that role (text / fill / stroke / image-mask) is emitted if it differs from the colour
// currently in effect. Path-construction operators are buffered so that colour operators are
// always emitted *before* the path (PDF spec: no colour ops between path construction and paint).
//
// A lightweight backdrop model (filled shapes, images, pattern areas in device space) lets text
// be mapped against what is really underneath it.

import { tokenize, serialize, num } from "./tokenizer.js";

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
const rgbL = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const cmykToRgb = (c, m, y, k) => [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];

/** Resolve a colour-space name into a converter: comps[] -> rgb. */
function colorSpaceInfo(name, resources) {
  if (name === "DeviceGray" || name === "G" || name === "CalGray") return { n: 1, conv: (c) => [c[0], c[0], c[0]] };
  if (name === "DeviceRGB" || name === "RGB" || name === "CalRGB") return { n: 3, conv: (c) => [c[0], c[1], c[2]] };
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
  if (family === "Lab") return { n: 3, conv: (c) => labToRgb(c[0], c[1], c[2]) };
  if (family === "CalGray") return colorSpaceInfo("DeviceGray");
  if (family === "Pattern") return { n: 0, pattern: true };
  if (family === "Indexed") {
    const base = colorSpaceFromObject(R(obj.get(1)), resources);
    const hival = obj.get(2).asNumber();
    const lookupRef = obj.get(3);
    const bytes = R(lookupRef).isString() ? R(lookupRef).asByteString() : lookupRef.readStream().asUint8Array();
    return { n: 1, indexed: true, conv: (c) => { const i = Math.max(0, Math.min(hival, Math.round(c[0]))); const comps = []; for (let k = 0; k < base.n; k++) comps.push(bytes[i * base.n + k] / 255); return base.conv(comps); } };
  }
  if (family === "Separation" || family === "DeviceN") {
    // Approximation: treat tint as ink coverage on white (exact tint transforms: later stage).
    const n = family === "Separation" ? 1 : obj.get(1).length;
    const name = family === "Separation" ? obj.get(1).asName() : "";
    if (name === "None") return { n, conv: () => null };
    return { n, approx: true, conv: (c) => { const t = Math.min(1, c.reduce((a, b) => a + b, 0)); return [1 - t, 1 - t, 1 - t]; } };
  }
  return { n: 1, unknown: true, conv: (c) => [c[0], c[0], c[0]] };
}

// ---------------------------------------------------------------- shading patterns

/**
 * Map an exponential/stitching function's colour stops. Input components are converted with the
 * shading's colour space (conv); the output is grey for 1 component, otherwise RGB (the caller then
 * switches the shading to DeviceRGB). Returns a new direct dict, or null when it cannot be mapped.
 */
function mapFunction(doc, fobj, n, fn, conv) {
  const f = R(fobj);
  // an array of 1-output functions (one per colour component) is valid too: kept as-is
  if (!f.isDictionary()) return null;
  const type = f.get("FunctionType").asNumber();
  const d = copyDict(doc, f, ["Functions"]);
  // the optional /Range describes the old outputs (4 for CMYK, Lab bounds...): drop it
  d.delete("Range");
  if (type === 2) {
    for (const key of ["C0", "C1"]) {
      const arr = f.get(key);
      const comps = arr.isArray() ? [...Array(arr.length).keys()].map((i) => arr.get(i).asNumber()) : (key === "C0" ? [0] : [1]);
      if (comps.length !== n) return null;
      const rgb = conv(comps);
      if (!rgb) return null;
      const m = fn(rgb);
      const outArr = doc.newArray();
      if (n === 1) outArr.push((m[0] + m[1] + m[2]) / 3);
      else m.forEach((v) => outArr.push(v)); // RGB, and CMYK input written as RGB
      d.put(key, outArr);
    }
    return d;
  }
  if (type === 3) {
    const fs = f.get("Functions");
    const arr = doc.newArray();
    for (let i = 0; i < fs.length; i++) { const sub = mapFunction(doc, fs.get(i), n, fn, conv); if (!sub) return null; arr.push(sub); }
    d.put("Functions", arr);
    return d;
  }
  return null; // sampled (0) / PostScript (4): kept as-is
}

/** Colour-remapped copy of an axial/radial shading dictionary (new indirect object), or null. */
function remapShading(ctx, sh, resources, fn) {
  const doc = ctx.doc;
  const csInfo = colorSpaceFromObject(sh.get("ColorSpace").isName() ? sh.get("ColorSpace") : R(sh.get("ColorSpace")), resources);
  const st = sh.get("ShadingType").asNumber();
  if (!((st === 2 || st === 3) && !sh.get("Function").isNull() && !csInfo.unknown && !csInfo.approx && csInfo.n >= 1)) return null;
  const nf = mapFunction(doc, sh.get("Function"), csInfo.n, fn, csInfo.conv);
  if (!nf) return null;
  const nsh = copyDict(doc, sh, ["Function", "ColorSpace", "Background"]); nsh.put("Function", nf);
  nsh.put("ColorSpace", doc.newName(csInfo.n === 1 ? "DeviceGray" : "DeviceRGB"));
  const bg = sh.get("Background");
  if (bg.isArray() && bg.length === csInfo.n) {
    const m = fn(csInfo.conv([...Array(bg.length).keys()].map((i) => bg.get(i).asNumber())));
    const arr = doc.newArray();
    if (csInfo.n === 1) arr.push((m[0] + m[1] + m[2]) / 3); else m.forEach((v) => arr.push(v));
    nsh.put("Background", arr);
  }
  return doc.addObject(nsh);
}

/** Create (cached) a colour-remapped copy of a shading resource used by the sh operator. Returns new name or null. */
function remapShadingResource(ctx, resources, name, fn) {
  const sdict = resources && !resources.isNull() ? R(resources.get("Shading")) : null;
  if (!sdict || !sdict.isDictionary()) return null;
  const ref = sdict.get(name);
  if (ref.isNull() || !ref.isDictionary()) return null;
  const key = ref.isIndirect() ? "sh" + ref.asIndirect() : null;
  const newName = name + "_dkS";
  let result;
  if (key !== null && ctx.patternCache.has(key)) result = ctx.patternCache.get(key);
  else {
    result = remapShading(ctx, R(ref), resources, fn);
    if (key !== null) ctx.patternCache.set(key, result);
    if (result) ctx.stats.shadingsRemapped = (ctx.stats.shadingsRemapped ?? 0) + 1;
  }
  if (!result) return null;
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
  const key = ref.isIndirect() ? ref.asIndirect() + "|" + mode : null;
  const newName = name + "_dk" + mode;
  if (key !== null && ctx.patternCache.has(key)) {
    const r = ctx.patternCache.get(key);
    if (r) pdict.put(newName, r);
    return r ? newName : null;
  }
  const doc = ctx.doc;
  let result = null;
  const p = R(ref);
  if (p.get("PatternType").toString() === "2") {
    const nsh = remapShading(ctx, R(p.get("Shading")), resources, fn);
    if (nsh) {
      const np = copyDict(doc, p, ["Shading"]); np.put("Shading", nsh);
      result = doc.addObject(np);
      ctx.stats.patternsRemapped++;
    }
  }
  if (key !== null) ctx.patternCache.set(key, result);
  if (!result) { ctx.stats.patternsKept++; return null; }
  pdict.put(newName, result);
  return newName;
}

// ---------------------------------------------------------------- rewriter

const PATH_OPS = new Set(["m", "l", "c", "v", "y", "h", "re", "W", "W*"]);
const PAINT_OPS = new Set(["f", "F", "f*", "B", "B*", "b", "b*", "S", "s", "n"]);

/**
 * @param ctx { mapper, doc, regions, stats, formCache, patternCache, readStream, toBytes, convertImage }
 */
export function rewriteStream(src, resources, ctx, baseCtm = IDENT, inherit = false) {
  const instrs = tokenize(src);
  const out = [];
  const regions = ctx.regions;

  let gs = {
    ctm: baseCtm,
    fill: inherit ? undefined : [0, 0, 0], stroke: inherit ? undefined : [0, 0, 0],
    fillCS: colorSpaceInfo("DeviceGray"), strokeCS: colorSpaceInfo("DeviceGray"),
    fillPattern: null, strokePattern: null, // pattern resource name when a pattern is selected
    eFill: inherit ? "inherit" : "0 0 0", eStroke: inherit ? "inherit" : "0 0 0", // in effect (mapped)
    tr: 0, fontSize: 1, leading: 0,
  };
  const stack = [];
  let tm = IDENT, tlm = IDENT;

  // current path
  let pending = []; let pathRects = []; let pathOther = false; let pathBox = null; let pathSegs = 0;
  const addPt = (x, y) => {
    const [dx, dy] = apply(gs.ctm, x, y);
    if (!pathBox) pathBox = { x0: dx, y0: dy, x1: dx, y1: dy };
    else { pathBox.x0 = Math.min(pathBox.x0, dx); pathBox.y0 = Math.min(pathBox.y0, dy); pathBox.x1 = Math.max(pathBox.x1, dx); pathBox.y1 = Math.max(pathBox.y1, dy); }
  };
  const flushPath = () => { for (const p of pending) out.push(p); pending = []; pathRects = []; pathOther = false; pathBox = null; pathSegs = 0; };

  const emitRgb = (which, rgb) => {
    const key = rgb.map((v) => v.toFixed(4)).join(" ");
    if (which === "fill") { if (gs.eFill === key) return; gs.eFill = key; out.push({ op: "rg", operands: rgb.map(num) }); }
    else { if (gs.eStroke === key) return; gs.eStroke = key; out.push({ op: "RG", operands: rgb.map(num) }); }
  };
  const emitPattern = (which, pname) => {
    const key = "pattern:" + pname;
    const nm = { type: "name", raw: nameToken(pname), value: pname };
    const pat = { type: "name", raw: "/Pattern", value: "Pattern" };
    if (which === "fill") { if (gs.eFill === key) return; gs.eFill = key; out.push({ op: "cs", operands: [pat] }, { op: "scn", operands: [nm] }); }
    else { if (gs.eStroke === key) return; gs.eStroke = key; out.push({ op: "CS", operands: [pat] }, { op: "SCN", operands: [nm] }); }
  };

  function backdropAt(x, y) {
    for (let k = regions.length - 1; k >= 0; k--) {
      const r = regions[k];
      if (x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1) {
        if (r.keep) return { keep: true };
        if (r.sample) return r.sample(x, y); // { color, changed }
        return { color: r.color, changed: r.changed !== false };
      }
    }
    return null; // page background
  }
  const unchanged = (bd) => bd && (bd.keep || bd.changed === false);

  /** Emit the colour for a fill of the given role. Returns the mapped rgb (if a plain colour). */
  function paintFill(role) {
    let bd = null;
    if (role === "text") {
      const [x, y] = apply(mul(mul([gs.fontSize, 0, 0, gs.fontSize, 0, 0], tm), gs.ctm), 0.25, 0.3);
      if (ctx.analyze) { // analysis pass: only record where light text sits
        if (gs.fill && !gs.fillPattern && rgbL(gs.fill) > 0.6) ctx.textPoints.push([x, y]);
        return null;
      }
      bd = backdropAt(x, y);
      ctx.stats.text++;
    } else if (ctx.analyze) {
      return null;
    } else if (pathBox) {
      bd = backdropAt((pathBox.x0 + pathBox.x1) / 2, (pathBox.y0 + pathBox.y1) / 2);
    }
    if (gs.fillPattern) {
      // Patterns over unchanged content (photo overlays) stay; otherwise remap the gradient stops.
      if (unchanged(bd)) {
        if (process.env.DEBUG_PATTERNS) console.error("pattern kept (unchanged backdrop)", gs.fillPattern, role, JSON.stringify(pathBox), JSON.stringify(bd));
        emitPattern("fill", gs.fillPattern); return { keep: true };
      }
      const back = bd ? bd.color : null;
      const pname = role === "text"
        ? remapPattern(ctx, resources, gs.fillPattern, "T", (c) => ctx.mapper.mapText(c, back))
        : remapPattern(ctx, resources, gs.fillPattern, "P", (c) => ctx.mapper.mapPaint(c));
      emitPattern("fill", pname || gs.fillPattern);
      // Unmappable patterns (tiling textures, sampled functions) are often translucent overlays:
      // do not register them as backdrop.
      if (!pname && process.env.DEBUG_PATTERNS) console.error("pattern not remappable", gs.fillPattern, role, JSON.stringify(pathBox));
      return { mappedPattern: !!pname };
    }
    if (gs.fill === undefined || gs.fill === null) return null;
    let rgb;
    if (role === "text") {
      if (unchanged(bd)) { rgb = gs.fill; ctx.stats.textKept++; }
      else rgb = ctx.mapper.mapText(gs.fill, bd ? bd.color : null);
    } else {
      // A "surface" is a container that carries light text (dark card / banner designed for light
      // text). Such dark surfaces keep their colour; everything else (logos, icons, rules) is mapped.
      const surface = pathBox && pathBox.x1 - pathBox.x0 >= 12 && pathBox.y1 - pathBox.y0 >= 12 &&
        (ctx.textPoints || []).some(([x, y]) => x >= pathBox.x0 && x <= pathBox.x1 && y >= pathBox.y0 && y <= pathBox.y1);
      rgb = surface ? ctx.mapper.mapSurface(gs.fill) : ctx.mapper.mapPaint(gs.fill);
      // a dark surface kept as designed: text on it keeps its colour too (white stays white)
      if (rgb === gs.fill) { emitRgb("fill", rgb); return { rgb, kept: true }; }
    }
    emitRgb("fill", rgb);
    return { rgb };
  }
  function paintStroke(role) {
    if (ctx.analyze) return;
    if (gs.strokePattern) {
      const pname = remapPattern(ctx, resources, gs.strokePattern, "P", (c) => ctx.mapper.mapPaint(c));
      emitPattern("stroke", pname || gs.strokePattern);
      return;
    }
    if (gs.stroke === undefined || gs.stroke === null) return;
    emitRgb("stroke", role === "text" ? ctx.mapper.mapText(gs.stroke, null) : ctx.mapper.mapPaint(gs.stroke));
  }

  const nums = (ops) => ops.filter((o) => o.type === "number").map((o) => o.value);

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
      if (op === "n") { flushPath(); out.push(ins); continue; }
      const fills = !(op === "S" || op === "s");
      const strokes = op === "S" || op === "s" || op.startsWith("B") || op.startsWith("b");
      let res = null;
      if (fills) res = paintFill("fill");
      if (strokes) paintStroke("stroke");
      if (fills && res && pathBox) {
        if (res.keep) regions.push({ ...pathBox, keep: true });
        else if (res.rgb && !pathOther) {
          for (const [x, y, w, h] of pathRects) {
            const p1 = apply(gs.ctm, x, y), p2 = apply(gs.ctm, x + w, y + h);
            regions.push({ x0: Math.min(p1[0], p2[0]), y0: Math.min(p1[1], p2[1]), x1: Math.max(p1[0], p2[0]), y1: Math.max(p1[1], p2[1]), color: res.rgb, changed: !res.kept });
          }
        } else if (res.rgb && (pathBox.x1 - pathBox.x0) * (pathBox.y1 - pathBox.y0) > 400) {
          regions.push({ ...pathBox, color: res.rgb, changed: !res.kept }); // e.g. rounded cards: bbox approximation
        }
      }
      flushPath();
      out.push(ins);
      continue;
    }
    if (pending.length) flushPath(); // malformed stream: path not terminated

    switch (op) {
      case "q": stack.push({ ...gs }); out.push(ins); break;
      // an unmatched Q would pop the page wrapper's q and reset colours behind our back: drop it
      case "Q": if (stack.length) { gs = stack.pop(); out.push(ins); } break;
      case "cm": gs.ctm = mul(nums(operands), gs.ctm); out.push(ins); break;

      // ---- colour setting: record original, drop instruction ----
      case "g": { const v = nums(operands)[0] ?? 0; gs.fill = [v, v, v]; } gs.fillPattern = null; gs.fillCS = colorSpaceInfo("DeviceGray"); break;
      case "G": { const v = nums(operands)[0] ?? 0; gs.stroke = [v, v, v]; } gs.strokePattern = null; gs.strokeCS = colorSpaceInfo("DeviceGray"); break;
      case "rg": gs.fill = nums(operands); gs.fillPattern = null; gs.fillCS = colorSpaceInfo("DeviceRGB"); break;
      case "RG": gs.stroke = nums(operands); gs.strokePattern = null; gs.strokeCS = colorSpaceInfo("DeviceRGB"); break;
      case "k": gs.fill = cmykToRgb(...nums(operands)); gs.fillPattern = null; gs.fillCS = colorSpaceInfo("DeviceCMYK"); break;
      case "K": gs.stroke = cmykToRgb(...nums(operands)); gs.strokePattern = null; gs.strokeCS = colorSpaceInfo("DeviceCMYK"); break;
      case "cs": case "CS": {
        const info = colorSpaceInfo(operands[0]?.value, resources);
        const fill = op === "cs";
        // initial colour: black, except Indexed (entry 0 of the lookup table)
        const init = info.indexed ? info.conv([0]) : [0, 0, 0];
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
          break;
        }
        const rgb = info.conv(nums(operands));
        if (fill) gs.fill = rgb; else gs.stroke = rgb;
        break;
      }

      // ---- text state ----
      case "BT": tm = IDENT; tlm = IDENT; out.push(ins); break;
      case "Tm": tm = tlm = nums(operands); out.push(ins); break;
      case "Td": { const [tx, ty] = nums(operands); tlm = mul([1, 0, 0, 1, tx, ty], tlm); tm = tlm; out.push(ins); break; }
      case "TD": { const [tx, ty] = nums(operands); gs.leading = -ty; tlm = mul([1, 0, 0, 1, tx, ty], tlm); tm = tlm; out.push(ins); break; }
      case "T*": tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; out.push(ins); break;
      case "TL": gs.leading = nums(operands)[0] ?? 0; out.push(ins); break;
      case "Tf": gs.fontSize = operands[1]?.value ?? 1; out.push(ins); break;
      case "Tr": gs.tr = nums(operands)[0] ?? 0; out.push(ins); break;
      case "Tj": case "TJ": case "'": case '"': {
        if (op === "'" || op === '"') { tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm); tm = tlm; }
        const mode = gs.tr % 4;
        if (mode === 0 || mode === 2) paintFill("text");
        if (mode === 1 || mode === 2) paintStroke("text");
        out.push(ins);
        break;
      }

      // ---- XObjects ----
      case "Do": {
        const name = operands[0]?.value;
        const xo = name === undefined ? null : resGet(resources, "XObject", name);
        if (!xo || xo.isNull()) { out.push(ins); break; }
        const obj = R(xo);
        const sub = obj.get("Subtype").asName();
        if (sub === "Image") {
          if (obj.get("ImageMask").toString() === "true") { paintFill("fill"); out.push(ins); break; }
          // converted copy (made on first use), drawn under a new name: the original image and every
          // other page or form that uses it stay unchanged
          const conv = ctx.analyze || !ctx.convertImage ? null : ctx.convertImage(xo);
          if (conv) { // unit square -> device space bbox, with pixel sampler for text backdrop
            const m = gs.ctm; const pts = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)];
            const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
            const inv = invert(m);
            regions.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), sample: (x, y) => { const [u, v] = apply(inv, x, y); return conv.sample(u, 1 - v); } });
          }
          if (conv?.newRef) {
            const nn = name + "_dkI";
            R(resources.get("XObject")).put(nn, conv.newRef);
            out.push({ op: "Do", operands: [{ type: "name", raw: nameToken(nn), value: nn }] });
            break;
          }
        } else if (sub === "Form") {
          // Copy-on-write: the converted form is a new object under a new name. The original may also
          // be used by a soft mask (whose luminosity must not change), a kept page or an annotation.
          if (!ctx.analyze && xo.isIndirect()) {
            const key = xo.asIndirect();
            let nref = ctx.formCache.get(key);
            if (nref === undefined) {
              const fmo = obj.get("Matrix");
              const fm = fmo.isArray() ? [0, 1, 2, 3, 4, 5].map((k) => fmo.get(k).asNumber()) : IDENT;
              const fres = obj.get("Resources").isNull() ? resources : obj.get("Resources");
              const s = rewriteStream(ctx.readStream(xo), fres, ctx, mul(fm, gs.ctm), true);
              const nd = copyDict(ctx.doc, obj, ["Length", "Filter", "DecodeParms", "Group"]);
              const grp = obj.get("Group");
              if (grp.isDictionary()) nd.put("Group", copyDict(ctx.doc, grp));
              nref = ctx.doc.addStream(ctx.toBytes(s), nd);
              ctx.rgbGroup?.(nref);
              ctx.noOverprint?.(fres);
              ctx.formCache.set(key, nref);
              ctx.stats.forms++;
            }
            const xd = R(resources.get("XObject"));
            const nn = name + "_dk";
            xd.put(nn, nref);
            out.push({ op: "Do", operands: [{ type: "name", raw: nameToken(nn), value: nn }] });
          } else out.push(ins);
          // the form paints with whatever is currently in effect: make sure mapped colours are
          if (gs.fill && !gs.fillPattern) emitRgb("fill", ctx.mapper.mapPaint(gs.fill));
          if (gs.stroke && !gs.strokePattern) emitRgb("stroke", ctx.mapper.mapPaint(gs.stroke));
          break;
        }
        out.push(ins);
        break;
      }
      case "BI": {
        if (/\/(IM|ImageMask)\s+true/.test(ins.inline.dictRaw)) paintFill("fill");
        else ctx.stats.inlineImages++;
        out.push(ins);
        break;
      }
      case "sh": {
        ctx.stats.shadings++;
        const name = operands[0]?.value;
        const nn = ctx.analyze || name === undefined ? null : remapShadingResource(ctx, resources, name, (c) => ctx.mapper.mapPaint(c));
        out.push(nn ? { op: "sh", operands: [{ type: "name", raw: nameToken(nn), value: nn }] } : ins);
        break;
      }
      default: out.push(ins);
    }
  }
  if (pending.length) flushPath();
  return serialize(out);
}

function invert(m) {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-12;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}
