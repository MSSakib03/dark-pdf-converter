// Colour-remapped copies of shadings (gradients) of every type.
//   2, 3 axial / radial   colour stops are mapped; other functions are sampled
//   1    function-based   sampled on a grid
//   4-7  meshes           vertex colours are mapped, or their function is sampled

import { copyDict } from "./rewrite.js";
import { makeFunction } from "./functions.js";

const numbers = (o) => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i).asNumber()) : null);

/**
 * Map an exponential/stitching function's colour stops. Input components are converted with the
 * shading's colour space (conv); the output is grey for grey input, otherwise RGB (the caller then
 * switches the shading to DeviceRGB). Returns a new direct dict, or null when it cannot be mapped.
 */
function mapFunction(doc, f, n, fn, conv, grey) {
  if (!f.isDictionary()) return null;
  const type = f.get("FunctionType").asNumber();
  if (type !== 2 && type !== 3) return null;
  const d = copyDict(doc, f, ["Functions"]);
  // the optional /Range describes the old outputs (4 for CMYK, Lab bounds...): drop it
  d.delete("Range");
  if (type === 2) {
    for (const key of ["C0", "C1"]) {
      const comps = numbers(f.get(key)) ?? (key === "C0" ? [0] : [1]);
      if (comps.length !== n) return null;
      const rgb = conv(comps);
      if (!rgb) return null;
      d.put(key, colorArray(doc, fn(rgb), grey));
    }
    return d;
  }
  const fs = f.get("Functions"), arr = doc.newArray();
  for (let i = 0; i < fs.length; i++) { const sub = mapFunction(doc, fs.get(i), n, fn, conv, grey); if (!sub) return null; arr.push(sub); }
  d.put("Functions", arr);
  return d;
}

function colorArray(doc, m, grey) {
  const a = doc.newArray();
  if (grey) a.push((m[0] + m[1] + m[2]) / 3); else m.forEach((v) => a.push(v));
  return a;
}
const arrayOf = (doc, v) => { const a = doc.newArray(); v.forEach((x) => a.push(x)); return a; };

/** A sampled (type 0) function with RGB output; color(x) takes the input values. */
function sampledFunction(doc, domain, size, color) {
  const total = size.reduce((a, b) => a * b, 1), data = new Uint8Array(total * 3);
  for (let i = 0; i < total; i++) {
    let rest = i;
    const x = size.map((s, k) => { const v = rest % s; rest = Math.floor(rest / s); return domain[2 * k] + (v / (s - 1)) * (domain[2 * k + 1] - domain[2 * k]); });
    const c = color(x);
    if (!c || !c.every(Number.isFinite)) return null;
    for (let k = 0; k < 3; k++) data[i * 3 + k] = Math.round(Math.min(1, Math.max(0, c[k])) * 255);
  }
  const d = doc.newDictionary();
  d.put("FunctionType", 0); d.put("BitsPerSample", 8);
  d.put("Domain", arrayOf(doc, domain)); d.put("Range", arrayOf(doc, [0, 1, 0, 1, 0, 1])); d.put("Size", arrayOf(doc, size));
  return doc.addStream(data, d);
}

/** Vertex colours of a mesh (types 4-7 without a function), re-encoded as mapped RGB. */
function remapMesh(doc, sh, type, cs, color) {
  const bc = sh.get("BitsPerCoordinate").asNumber(), bn = sh.get("BitsPerComponent").asNumber(), decode = numbers(sh.get("Decode"));
  const bf = type === 5 ? 0 : sh.get("BitsPerFlag").asNumber();
  if (!decode || decode.length < 4 + 2 * cs.n || !bc || !bn) return null;
  const buf = sh.readStream(), src = buf.asUint8Array().slice();
  buf.destroy();
  const out = [];
  let pos = 0, acc = 0, nacc = 0;
  const read = (bits) => { let v = 0; for (let left = bits; left > 0;) { const take = Math.min(left, 8 - (pos & 7)); v = v * 2 ** take + ((src[pos >> 3] >> (8 - (pos & 7) - take)) & (2 ** take - 1)); pos += take; left -= take; } return v; };
  const write = (v, bits) => { for (let left = bits; left > 0;) { const take = Math.min(left, 8 - nacc); acc = (acc << take) | (Math.floor(v / 2 ** (left - take)) % 2 ** take); nacc += take; left -= take; if (nacc === 8) { out.push(acc); acc = 0; nacc = 0; } } };
  const align = () => { pos = (pos + 7) & ~7; if (nacc) write(0, 8 - nacc); };
  const max = 2 ** bn - 1, end = src.length * 8;
  for (;;) {
    let points = 1, colors = 1;
    if (pos + bf + 2 * bc + cs.n * bn > end) break;
    if (bf) {
      const flag = read(bf);
      write(flag, bf);
      if (type >= 6) { const first = (flag & 3) === 0; points = (type === 6 ? 12 : 16) - (first ? 0 : 4); colors = first ? 4 : 2; }
    }
    if (pos + points * 2 * bc + colors * cs.n * bn > end) return null;
    for (let i = 0; i < points * 2; i++) write(read(bc), bc);
    for (let i = 0; i < colors; i++) {
      const comps = Array.from({ length: cs.n }, (_, k) => { const [lo, hi] = decode.slice(4 + 2 * k); return lo + (read(bn) / max) * (hi - lo); });
      const c = color(comps);
      if (!c) return null;
      for (const v of c) write(Math.round(Math.min(1, Math.max(0, v)) * max), bn);
    }
    align();
  }
  const d = copyDict(doc, sh, ["Length", "Filter", "DecodeParms", "ColorSpace", "Background", "Decode"]);
  d.put("Decode", arrayOf(doc, [...decode.slice(0, 4), 0, 1, 0, 1, 0, 1]));
  return doc.addStream(Uint8Array.from(out), d);
}

/**
 * Colour of an axial or radial shading (types 2 and 3) at a point of its own space, as a function
 * (x, y) -> rgb, or null where it paints nothing. Null for other types and for what cannot be evaluated.
 */
export function shadingColor(sh, cs) {
  if (cs.unknown || cs.approx || cs.indexed || !(cs.n >= 1)) return null;
  const type = sh.get("ShadingType").asNumber(), c = numbers(sh.get("Coords"));
  if (!((type === 2 && c?.length === 4) || (type === 3 && c?.length === 6))) return null;
  const f = makeFunction(sh.get("Function")), [t0, t1] = numbers(sh.get("Domain")) ?? [0, 1];
  if (!f) return null;
  const eo = sh.get("Extend"), [before, after] = eo.isArray() && eo.length === 2 ? [0, 1].map((k) => eo.get(k).isBoolean() && eo.get(k).asBoolean()) : [false, false];
  const memo = new Map(); // the same few colours are asked for again and again
  const color = (s) => {
    if (s < 0 ? !before : s > 1 && !after) return null;
    const k = Math.round(Math.min(1, Math.max(0, s)) * 255);
    if (!memo.has(k)) { const rgb = cs.conv(f([t0 + (k / 255) * (t1 - t0)])); memo.set(k, rgb && rgb.every(Number.isFinite) ? rgb.map((v) => Math.min(1, Math.max(0, v))) : null); }
    return memo.get(k);
  };
  if (type === 2) {
    const [x0, y0, x1, y1] = c, d = (x1 - x0) ** 2 + (y1 - y0) ** 2;
    return d ? (x, y) => color(((x - x0) * (x1 - x0) + (y - y0) * (y1 - y0)) / d) : null;
  }
  const [x0, y0, r0, x1, y1, r1] = c, dx = x1 - x0, dy = y1 - y0, dr = r1 - r0, a = dx * dx + dy * dy - dr * dr;
  return (x, y) => { // the largest s whose circle passes through the point
    const px = x - x0, py = y - y0, b = px * dx + py * dy + r0 * dr, q = px * px + py * py - r0 * r0;
    let roots;
    if (Math.abs(a) < 1e-9) roots = b ? [q / (2 * b)] : [];
    else { const disc = b * b - a * q; if (disc < 0) return null; const w = Math.sqrt(disc); roots = [(b + w) / a, (b - w) / a].sort((p, r) => r - p); }
    for (const s of roots) if (r0 + s * dr >= 0) { const v = color(s); if (v) return v; }
    return null;
  };
}

/** Colour-remapped copy of a shading (new indirect object), or null. cs: its colour space, fn: rgb -> rgb. */
export function remapShading(doc, sh, cs, fn) {
  if (cs.unknown || cs.approx || cs.indexed || !(cs.n >= 1)) return null;
  const type = sh.get("ShadingType").asNumber(), func = sh.get("Function");
  const color = (comps) => { const rgb = cs.conv(comps); return rgb && fn(rgb); };
  let nsh = null, grey = false;
  if (type === 2 || type === 3) {
    let nf = mapFunction(doc, func, cs.n, fn, cs.conv, cs.grey);
    grey = !!nf && !!cs.grey;
    if (!nf) { const f = makeFunction(func); nf = f && sampledFunction(doc, numbers(sh.get("Domain")) ?? [0, 1], [256], (x) => color(f(x))); }
    if (nf) { nsh = copyDict(doc, sh, ["Function", "ColorSpace", "Background"]); nsh.put("Function", nf); }
  } else if (type === 1) {
    const f = makeFunction(func), nf = f && sampledFunction(doc, numbers(sh.get("Domain")) ?? [0, 1, 0, 1], [48, 48], (x) => color(f(x)));
    if (nf) { nsh = copyDict(doc, sh, ["Function", "ColorSpace", "Background"]); nsh.put("Function", nf); }
  } else if (type >= 4 && type <= 7 && sh.isStream()) {
    if (func.isNull()) nsh = remapMesh(doc, sh, type, cs, color);
    else {
      const f = makeFunction(func), nf = f && sampledFunction(doc, (numbers(sh.get("Decode")) ?? [0, 1, 0, 1, 0, 1]).slice(4, 6), [256], (x) => color(f(x)));
      if (nf) {
        const d = copyDict(doc, sh, ["Length", "Filter", "DecodeParms", "Function", "ColorSpace", "Background"]);
        d.put("Function", nf);
        const buf = sh.readStream();
        nsh = doc.addStream(buf.asUint8Array().slice(), d);
        buf.destroy();
      }
    }
  }
  if (!nsh) return null;
  nsh.put("ColorSpace", doc.newName(grey ? "DeviceGray" : "DeviceRGB"));
  const bg = numbers(sh.get("Background"));
  if (bg && bg.length === cs.n) { const m = color(bg); if (m) nsh.put("Background", colorArray(doc, m, grey)); }
  return nsh.isIndirect() ? nsh : doc.addObject(nsh);
}
