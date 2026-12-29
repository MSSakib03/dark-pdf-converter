// Annotations of a converted page: comments, shapes, stamps, highlights and form fields.
//
// An annotation is drawn from its appearance stream (/AP), which is separate from the page content,
// so it needs its own conversion: otherwise typed comments keep black text (invisible on the dark
// page), white boxes and form fields stay bright white, and highlights (Multiply blend) vanish.
//
// - Appearance streams are rewritten like forms and stored as new objects (the original stays for
//   any kept page that shares it).
// - Multiply/Darken appearances (highlights, highlighter pens) are drawn with Screen instead, with
//   colours chosen so that the band is a dimmed tint of the original colour and the light text
//   underneath stays light.
// - What a viewer uses to redraw an annotation (/DA text colour, form-field /MK colours, FreeText
//   /DS style) is mapped too, so an edited form field keeps the dark look.

import { cmykToRgb, rewriteStream, copyDict } from "./rewrite.js";
import { tokenize } from "./tokenizer.js";
import { Points, Regions } from "./spatial.js";
import { contrast } from "./color.js";

const IDENT = [1, 0, 0, 1, 0, 0];
const SKIP = new Set(["Link", "Popup"]);
const DARKEN = new Set(["Multiply", "Darken", "ColorBurn"]), LIGHTEN = new Set(["Screen", "Lighten", "ColorDodge"]);

/** Colour components of an annotation array (/C, /MK BG...) -> rgb, or null. */
function arrayRgb(arr) {
  if (!arr?.isArray?.()) return null;
  const v = [...Array(arr.length).keys()].map((i) => arr.get(i).asNumber());
  if (v.length === 1) return [v[0], v[0], v[0]];
  if (v.length === 3) return v;
  if (v.length === 4) return cmykToRgb(...v);
  return null;
}
const f4 = (v) => (Math.round(v * 10000) / 10000).toString();

/**
 * @param pobj the page object
 * @param env { doc, mapper, ctx (rewriter context), readStream, acroDA (AcroForm /DA string or null),
 *              light (the page was dark and is now white: Screen becomes Multiply, not the other way round) }
 */
export function convertAnnotations(pobj, env) {
  const annots = pobj.get("Annots");
  if (!annots.isArray()) return 0;
  const { doc, mapper } = env;
  let count = 0;
  const from = env.light ? new Set([...LIGHTEN, ...DARKEN]) : DARKEN, blend = mapper.tintMode;

  const screenColor = mapper.screenPaint;
  const screenMapper = { ...mapper, mapPaint: screenColor, mapSurface: screenColor, mapText: (c) => screenColor(c), ensureContrast: (c) => c };

  /** back: colour of the box the text is in, or null for the page. */
  const mapDA = (da, back) => {
    // "/Helv 12 Tf 0 g" -> the same with the colour operator replaced by the mapped text colour
    const ins = tokenize(da);
    let rgb = null;
    const kept = [];
    for (const x of ins) {
      const n = x.operands.filter((o) => o.type === "number").map((o) => o.value);
      if (x.op === "g" && n.length === 1) rgb = [n[0], n[0], n[0]];
      else if (x.op === "rg" && n.length === 3) rgb = n;
      else if (x.op === "k" && n.length === 4) rgb = cmykToRgb(...n);
      else { kept.push(x.operands.map((o) => o.raw).concat(x.op).join(" ")); continue; }
    }
    const m = mapper.mapText(rgb ?? [0, 0, 0], back);
    return kept.concat(`${m.map(f4).join(" ")} rg`).join(" ");
  };

  /** The one thing on the page that lies under an annotation, or null. */
  const below = (a) => {
    const q = a.get("Rect"), regions = env.light ? null : env.ctx.regions;
    if (!regions?.length || !q.isArray() || q.length !== 4) return null;
    const v = [0, 1, 2, 3].map((k) => q.get(k).asNumber()), at = (tx, ty) => { const x = v[0] + (v[2] - v[0]) * tx, y = v[1] + (v[3] - v[1]) * ty; return regions.find(x, y, (r) => (r.tint || r.alpha < 0.98 || (r.inside && !r.inside(x, y)) ? null : r.keep ? { keep: true } : r.sample ? r.sample(x, y) : { color: r.color, changed: r.changed !== false, surface: r.surface, orig: r.orig })); };
    const mid = at(0.5, 0.5);
    if (!mid || mid.keep) return null;
    return [[0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]].every(([x, y]) => { const c = at(x, y); return c && !c.keep && contrast(c.color, mid.color) < 1.3; }) ? mid : null;
  };
  const cache = env.ctx.annotCache ?? (env.ctx.annotCache = new Map());
  /** Converted copy of one appearance stream (indirect reference). */
  const convertAppearance = (ref, on = null) => {
    if (!ref.isIndirect() || !ref.isStream()) return ref;
    const num = ref.asIndirect() + (on ? "|" + on.color.map((v) => v.toFixed(2)).join() : "");
    if (cache.has(num)) return cache.get(num);
    let res = ref.get("Resources");
    // appearance with a Multiply-like blend: copy its graphics states with Screen instead (light: the other way round)
    let screen = false;
    if (res.isDictionary()) {
      const eg = res.get("ExtGState");
      if (eg.isDictionary()) {
        const blends = [];
        eg.forEach((g, k) => {
          if (!g.isDictionary()) return;
          const bm = g.get("BM");
          const names = bm.isArray() ? [...Array(bm.length).keys()].map((i) => bm.get(i).asName?.()) : [bm.asName?.()];
          if (names.some((x) => from.has(x))) blends.push(k);
        });
        if (blends.length) {
          screen = true;
          res = copyDict(doc, res);
          const neg = copyDict(doc, eg);
          for (const k of blends) { const ng = copyDict(doc, eg.get(k)); ng.put("BM", doc.newName(blend)); neg.put(k, doc.addObject(ng)); }
          res.put("ExtGState", doc.addObject(neg));
        }
      }
    }
    const regions = new Regions();
    if (on && !screen) regions.push({ x0: -1e5, y0: -1e5, x1: 1e5, y1: 1e5, ...on });
    const sctx = { ...env.ctx, regions, textPoints: new Points(), links: null, analyze: false, keepBlend: env.ctx.keepBlend || (screen && blend === "Multiply"), ...(screen ? { mapper: screenMapper, patternCache: new Map(), formCache: new Map() } : {}) };
    // an appearance starts with the default graphics state (black): not inherited from the page
    const body = rewriteStream(env.readStream(ref), res.isNull() ? null : res, sctx, IDENT, false);
    const nd = copyDict(doc, ref, ["Length", "Filter", "DecodeParms", "Group", "Resources"]);
    if (!res.isNull()) nd.put("Resources", res);
    const grp = ref.get("Group");
    if (grp.isDictionary()) nd.put("Group", copyDict(doc, grp));
    const nref = doc.addStream(env.ctx.toBytes(body), nd);
    env.ctx.rgbGroup?.(nref);
    cache.set(num, nref);
    return nref;
  };

  /** Appearance of a highlight: its quadrilaterals, blended with the page. Null when it has none. */
  const markAppearance = (a, rgb) => {
    const q = a.get("QuadPoints"), v = q.isArray() ? [...Array(q.length).keys()].map((i) => q.get(i).asNumber()) : [];
    if (v.length < 8 || !v.every(Number.isFinite)) return null;
    let path = "", box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i + 7 < v.length; i += 8) { // upper left, upper right, lower left, lower right
      const p = (k) => `${f4(v[i + 2 * k])} ${f4(v[i + 2 * k + 1])}`;
      path += `${p(0)} m ${p(1)} l ${p(3)} l ${p(2)} l h `;
      for (let k = 0; k < 8; k += 2) box = [Math.min(box[0], v[i + k]), Math.min(box[1], v[i + k + 1]), Math.max(box[2], v[i + k]), Math.max(box[3], v[i + k + 1])];
    }
    const arr = (list) => { const o = doc.newArray(); list.forEach((x) => o.push(x)); return o; };
    const gs = doc.newDictionary(), eg = doc.newDictionary(), res = doc.newDictionary(), form = doc.newDictionary(), group = doc.newDictionary(), ap = doc.newDictionary();
    gs.put("BM", doc.newName(blend)); gs.put("ca", a.get("CA").isNumber() ? a.get("CA").asNumber() : 1);
    eg.put("G", doc.addObject(gs)); res.put("ExtGState", eg);
    form.put("Type", doc.newName("XObject")); form.put("Subtype", doc.newName("Form")); form.put("BBox", arr(box)); form.put("Resources", res);
    group.put("S", doc.newName("Transparency")); form.put("Group", group);
    a.put("Rect", arr(box)); // the appearance fills it exactly
    ap.put("N", doc.addStream(env.ctx.toBytes(`/G gs ${screenColor(rgb).map(f4).join(" ")} rg ${path}f`), form));
    return ap;
  };

  for (let k = 0; k < annots.length; k++) {
    const a = annots.get(k);
    if (!a.isDictionary()) continue;
    const sub = a.get("Subtype").isName() ? a.get("Subtype").asName() : "";
    if (SKIP.has(sub)) continue;

    const ap = a.get("AP"), on = below(a);
    if (ap.isDictionary()) {
      const nap = doc.newDictionary();
      ap.forEach((v, key) => {
        if (v.isIndirect() && v.isStream()) nap.put(key, convertAppearance(v, on));
        else if (v.isDictionary()) { // appearance states (check boxes, radio buttons)
          const states = doc.newDictionary();
          v.forEach((sv, sk) => states.put(sk, sv.isIndirect() && sv.isStream() ? convertAppearance(sv, on) : sv));
          nap.put(key, states);
        } else nap.put(key, v);
      });
      a.put("AP", nap);
      count++;
    }

    // what viewers use to redraw the annotation (form fields when edited, FreeText comments)
    if (sub === "Widget" || sub === "FreeText") {
      let da = null;
      for (let o = a, d = 0; o && o.isDictionary() && d < 10; o = o.get("Parent"), d++) { const v = o.get("DA"); if (v.isString()) { da = v.asString(); break; } }
      da ??= env.acroDA;
      const box = arrayRgb(sub === "Widget" ? (a.get("MK").isDictionary() ? a.get("MK").get("BG") : null) : a.get("C"));
      const back = box ? mapper.mapSurface(box) : on?.color ?? null; // the box is mapped below: the text goes by its new colour
      if (da) a.put("DA", doc.newString(mapDA(da, back)));
      const ds = a.get("DS");
      if (ds.isString()) {
        a.put("DS", doc.newString(ds.asString().replace(/color\s*:\s*#([0-9a-f]{6})/gi, (_, h) => {
          const m = mapper.mapText([0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255), back);
          return "color:#" + m.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
        })));
      }
    }
    // text markup without an appearance stream: viewers multiply the highlight with the page, which leaves it
    // black on a dark one. It gets a stream of its own; lines under or through the text take a lighter colour
    if (!ap.isDictionary() && (sub === "Highlight" || sub === "Underline" || sub === "StrikeOut" || sub === "Squiggly")) {
      const rgb = arrayRgb(a.get("C")) ?? (sub === "Highlight" ? [1, 1, 0] : [0, 0, 0]);
      if (sub === "Highlight") { const n = markAppearance(a, rgb); if (n) { a.put("AP", n); count++; } }
      else { const arr = doc.newArray(); mapper.mapPaint(rgb).forEach((v) => arr.push(v)); a.put("C", arr); }
    }
    // colours a viewer draws with when there is no appearance stream (or when it makes a new one):
    // the box of a FreeText comment, the outline and the inside of a shape
    const shape = !ap.isDictionary() && ["Square", "Circle", "Line", "Polygon", "PolyLine", "Ink"].includes(sub);
    for (const [key, map] of [["C", sub === "FreeText" ? mapper.mapSurface : shape ? mapper.mapPaint : null], ["IC", sub === "FreeText" || shape ? mapper.mapSurface : null]]) {
      const rgb = map && arrayRgb(a.get(key));
      if (!rgb) continue;
      const arr = doc.newArray();
      map(rgb).forEach((v) => arr.push(v));
      a.put(key, arr);
    }
    const mk = a.get("MK");
    if (mk.isDictionary()) {
      const nmk = copyDict(doc, mk);
      for (const key of ["BG", "BC"]) {
        const rgb = arrayRgb(mk.get(key));
        if (!rgb) continue;
        const arr = doc.newArray();
        (key === "BG" ? mapper.mapSurface(rgb) : mapper.mapPaint(rgb)).forEach((v) => arr.push(v));
        nmk.put(key, arr);
      }
      a.put("MK", nmk);
    }
  }
  return count;
}
