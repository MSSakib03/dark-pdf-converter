// Image classification and transformation (classical heuristics, no ML).
//  - "diagram": flat-colour line-art on light paper  -> full smart remap (hue kept, lightness flipped)
//  - "photo-on-paper": photo/illustration embedded in a light page-like background
//                        -> remap only the border-connected paper region (soft mask), keep the photo
//  - "photo": natural image                           -> keep (optionally dimmed)

import { rgbToOklab } from "./color.js";

/** Smaller copy of RGB(A) pixels (box filter over whole source pixels). */
export function shrink(px, w, h, nc, W, H) {
  const out = new Uint8ClampedArray(W * H * nc);
  const x0 = Array.from({ length: W + 1 }, (_, i) => Math.floor((i * w) / W));
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor((y * h) / H), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / H));
    for (let x = 0; x < W; x++) {
      const a = x0[x], b = Math.max(a + 1, x0[x + 1]), n = (b - a) * (y1 - y0);
      for (let c = 0; c < nc; c++) {
        let s = 0;
        for (let yy = y0; yy < y1; yy++) for (let i = (yy * w + a) * nc + c, e = (yy * w + b) * nc; i < e; i += nc) s += px[i];
        out[(y * W + x) * nc + c] = s / n;
      }
    }
  }
  return out;
}

/** 3D LUT (N^3) of mapper.mapPaint for fast per-pixel mapping with trilinear interpolation. */
export function buildLut(mapper, N = 33) {
  const lut = new Float32Array(N * N * N * 3);
  let p = 0;
  for (let r = 0; r < N; r++) for (let g = 0; g < N; g++) for (let b = 0; b < N; b++) {
    const o = mapper.mapPaint([r / (N - 1), g / (N - 1), b / (N - 1)]);
    lut[p++] = o[0] * 255; lut[p++] = o[1] * 255; lut[p++] = o[2] * 255;
  }
  return { lut, N };
}

function lutApply({ lut, N }, r, g, b, out, o) {
  const s = (N - 1) / 255;
  // guard: callers may pass slightly out-of-range values
  r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; b = b < 0 ? 0 : b > 255 ? 255 : b;
  const fr = r * s, fg = g * s, fb = b * s;
  const r0 = Math.min(N - 2, fr | 0), g0 = Math.min(N - 2, fg | 0), b0 = Math.min(N - 2, fb | 0);
  const dr = fr - r0, dg = fg - g0, db = fb - b0;
  const p00 = ((r0 * N + g0) * N + b0) * 3, p01 = p00 + N * 3, p10 = p00 + N * N * 3, p11 = p10 + N * 3;
  for (let c = 0; c < 3; c++) { // runs for every pixel: no inner functions
    const c00 = lut[p00 + c] * (1 - db) + lut[p00 + 3 + c] * db;
    const c01 = lut[p01 + c] * (1 - db) + lut[p01 + 3 + c] * db;
    const c10 = lut[p10 + c] * (1 - db) + lut[p10 + 3 + c] * db;
    const c11 = lut[p11 + c] * (1 - db) + lut[p11 + 3 + c] * db;
    out[o + c] = (c00 * (1 - dg) + c01 * dg) * (1 - dr) + (c10 * (1 - dg) + c11 * dg) * dr;
  }
}

/** Downscale RGB(A) pixels to at most `max` px on the long side (box filter). */
function downscale(px, w, h, nc, max) {
  const f = Math.max(1, Math.ceil(Math.max(w, h) / max));
  const W = Math.ceil(w / f), H = Math.ceil(h / f);
  const out = new Float32Array(W * H * 3);
  const cnt = new Float32Array(W * H);
  // runs over every pixel of every image, several times: the column of each x is looked up, not divided
  const col = new Int32Array(w);
  for (let x = 0; x < w; x++) col[x] = (x / f | 0) * 3;
  for (let y = 0, i = 0; y < h; y++) {
    const row = (y / f | 0) * W * 3;
    for (let x = 0; x < w; x++, i += nc) {
      const o = row + col[x];
      out[o] += px[i]; out[o + 1] += px[i + 1]; out[o + 2] += px[i + 2]; cnt[o / 3]++;
    }
  }
  for (let j = 0; j < W * H; j++) { out[j * 3] /= cnt[j]; out[j * 3 + 1] /= cnt[j]; out[j * 3 + 2] /= cnt[j]; }
  return { small: out, W, H, f };
}

/**
 * An image with transparency, judged by what is visible of it. The hidden pixels are usually black, so
 * looking at the raw pixels a transparent logo or drawing seems to be a dark photo.
 * alpha: one byte per pixel (255 = visible).
 * Returns { cls, ref } where ref is the image on white paper (RGB), for classify() and transform().
 */
export function classifyMasked(px, w, h, nc, alpha) {
  const ref = new Uint8ClampedArray(w * h * 3);
  let vis = 0, soft = 0, light = 0, dark = 0;
  for (let k = 0; k < w * h; k++) {
    const a = alpha[k] / 255, i = k * nc, o = k * 3;
    for (let c = 0; c < 3; c++) ref[o + c] = px[i + c] * a + 255 * (1 - a);
    if (alpha[k] < 8) continue;
    vis++;
    if (alpha[k] < 240) soft++;
    const Y = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    if (Y > 200) light++; else if (Y < 60) dark++;
  }
  const seeThrough = vis < w * h * 0.98;
  // white artwork on a transparent ground was made for a dark surface; a dark, mostly translucent
  // image is a drop shadow (light, it would become a glow): both stay as they are
  if (!vis || (seeThrough && light > vis * 0.9) || (soft > vis * 0.6 && dark > vis * 0.9)) return { cls: "photo", ref };
  // dark line art or lettering on a transparent ground
  if (seeThrough && dark > vis * 0.9) return { cls: "diagram", ref };
  return { cls: classify(ref, w, h, 3).cls, ref };
}

/** Skin colours of drawn or photographed people, and the dark of hair: such pictures never become negatives. */
const isSkin = (r, g, b) => r > 120 && r > g + 18 && g > b + 8 && r - b > 40 && r - b < 130 && g > r * 0.55;
const isDark = (r, g, b) => Math.max(r, g, b) < 75;

/** Paper mask: light, low-chroma pixels flood-filled from the image border (on downscaled image). */
function paperMask(small, W, H) {
  const cand = new Uint8Array(W * H);
  for (let j = 0; j < W * H; j++) {
    const [L, a, b] = rgbToOklab([small[j * 3] / 255, small[j * 3 + 1] / 255, small[j * 3 + 2] / 255]);
    if (L > 0.86 && Math.hypot(a, b) < 0.06) cand[j] = 1;
  }
  const mask = new Uint8Array(W * H);
  const stack = [];
  const push = (x, y) => { const j = y * W + x; if (cand[j] && !mask[j]) { mask[j] = 1; stack.push(j); } };
  for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
  for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }
  // a framed picture (chart or screenshot with an outline): the paper starts just inside the frame
  const d = Math.round(Math.min(W, H) * 0.02) + 1;
  if (W > 4 * d && H > 4 * d) {
    for (let x = d; x < W - d; x++) { push(x, d); push(x, H - 1 - d); }
    for (let y = d; y < H - d; y++) { push(d, y); push(W - 1 - d, y); }
  }
  while (stack.length) {
    const j = stack.pop(), x = j % W, y = (j / W) | 0;
    if (x > 0) push(x - 1, y); if (x < W - 1) push(x + 1, y); if (y > 0) push(x, y - 1); if (y < H - 1) push(x, y + 1);
  }
  return { mask, cand };
}

/**
 * The even background of a cut-out picture: the most common light colour along the border and what is
 * connected to it. Unlike paperMask it does not take bright sky, water or skin for paper.
 * Returns { mask, frac, ring, bottom, chroma }: ring = share of the picture's outline that is paper.
 */
function evenPaper(small, W, H) {
  const n = W * H, L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
  for (let j = 0; j < n; j++) [L[j], A[j], B[j]] = rgbToOklab([small[j * 3] / 255, small[j * 3 + 1] / 255, small[j * 3 + 2] / 255]);
  const outline = (d) => {
    const top = [], sides = [], bottom = [];
    for (let x = d; x < W - d; x++) { top.push(d * W + x); bottom.push((H - 1 - d) * W + x); }
    for (let y = d + 1; y < H - 1 - d; y++) sides.push(y * W + d, y * W + W - 1 - d);
    return { all: [...top, ...sides, ...bottom], bottom };
  };
  const d = Math.round(Math.min(W, H) * 0.02) + 1;
  let best = null;
  for (const depth of W > 4 * d && H > 4 * d ? [0, d] : [0]) { // just inside the frame of a framed picture
    const line = outline(depth), bins = new Map();
    for (const j of line.all) if (L[j] > 0.86 && Math.hypot(A[j], B[j]) < 0.06) {
      const k = Math.round(L[j] * 50) * 10000 + Math.round(A[j] * 60 + 50) * 100 + Math.round(B[j] * 60 + 50), b = bins.get(k) ?? [0, 0, 0, 0];
      b[0]++; b[1] += L[j]; b[2] += A[j]; b[3] += B[j]; bins.set(k, b);
    }
    const top = [...bins.values()].sort((a, b) => b[0] - a[0])[0];
    if (!top) continue;
    const [pl, pa, pb] = [top[1] / top[0], top[2] / top[0], top[3] / top[0]];
    const even = (j) => Math.abs(L[j] - pl) < 0.035 && Math.hypot(A[j] - pa, B[j] - pb) < 0.018;
    const share = (list) => list.reduce((s, j) => s + (even(j) ? 1 : 0), 0) / list.length;
    const ring = share(line.all);
    if (!best || ring > best.ring) best = { ring, bottom: share(line.bottom), chroma: Math.hypot(pa, pb), even, line, pl, pa, pb };
  }
  const mask = new Uint8Array(n);
  if (!best) return { mask, light: 0, open: 0, frac: 0, ring: 0, bottom: 0, chroma: 0 };
  const stack = [];
  for (const j of best.line.all) if (best.even(j) && !mask[j]) { mask[j] = 1; stack.push(j); }
  let count = 0;
  while (stack.length) {
    const j = stack.pop(), x = j % W; count++;
    for (const k of [x > 0 ? j - 1 : -1, x < W - 1 ? j + 1 : -1, j - W, j + W]) {
      if (k < 0 || k >= n || mask[k]) continue;
      // soft shadows and glows around the picture belong to the paper: same hue, slowly getting darker
      if (best.even(k) || (L[k] > 0.78 && Math.abs(L[k] - L[j]) < 0.03 && Math.hypot(A[k] - best.pa, B[k] - best.pb) < 0.014)) { mask[k] = 1; stack.push(k); }
    }
  }
  // where the background ends without an edge (washes, clouds) the cut would be an arbitrary, ragged line
  let rim = 0, open = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const j = y * W + x;
    if (mask[j]) for (const k of [j + 1, j - 1, j + W, j - W]) if (!mask[k]) { rim++; if (Math.abs(L[k] - L[j]) + Math.hypot(A[k] - A[j], B[k] - B[j]) < 0.025) open++; }
  }
  // large areas of exactly the same white enclosed by lines (maps, diagrams) are paper as well
  const pl = best.pl, exact = (j) => !mask[j] && !seen[j] && Math.abs(L[j] - pl) < 0.012 && Math.hypot(A[j] - best.pa, B[j] - best.pb) < 0.008, seen = new Uint8Array(n);
  if (pl > 0.96) for (let s = 0; s < n; s++) {
    if (!exact(s)) continue;
    const area = [s]; seen[s] = 1;
    for (let q = 0; q < area.length; q++) {
      const j = area[q], x = j % W;
      for (const k of [x > 0 ? j - 1 : -1, x < W - 1 ? j + 1 : -1, j - W, j + W]) if (k >= 0 && k < n && exact(k)) { seen[k] = 1; area.push(k); }
    }
    if (area.length > n * 0.04) { for (const j of area) mask[j] = 1; count += area.length; }
  }
  return { mask, light: pl, open: rim ? open / rim : 0, frac: count / n, ring: best.ring, bottom: best.bottom, chroma: best.chroma };
}

export function classify(px, w, h, nc) {
  if (w < 8 || h < 8) { // too small to analyse (1-pixel backgrounds, rules): light ones are paper
    let sum = 0;
    for (let i = 0; i < w * h * nc; i += nc) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    return { cls: sum / (w * h) > 215 ? "diagram" : "photo", stats: {} };
  }
  const down = downscale(px, w, h, nc, 256), { small, W, H } = down;
  const { mask, cand } = paperMask(small, W, H);
  let paper = 0, light = 0, flat = 0, nonPaper = 0, sat = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const j = y * W + x;
    if (mask[j]) paper++;
    if (cand[j]) light++;
    if (!mask[j]) {
      nonPaper++;
      let g = 0;
      for (const k of [j - 1, j + 1, j - W, j + W]) g += Math.abs(small[j * 3] - small[k * 3]) + Math.abs(small[j * 3 + 1] - small[k * 3 + 1]) + Math.abs(small[j * 3 + 2] - small[k * 3 + 2]);
      if (g < 12) flat++;
      const mx = Math.max(small[j * 3], small[j * 3 + 1], small[j * 3 + 2]), mn = Math.min(small[j * 3], small[j * 3 + 1], small[j * 3 + 2]);
      sat += (mx - mn) / 255;
    }
  }
  const tot = (W - 2) * (H - 2);
  const paperFrac = paper / tot;
  const flatFrac = nonPaper ? flat / nonPaper : 1;
  // "Solid" content: non-paper pixels that survive an erosion of radius R (thin strokes/text vanish).
  const R = 2;
  let solid = 0, solidFlat = 0;
  for (let y = R; y < H - R; y++) for (let x = R; x < W - R; x++) {
    let ok = true;
    for (let dy = -R; dy <= R && ok; dy++) for (let dx = -R; dx <= R; dx++) if (mask[(y + dy) * W + x + dx]) { ok = false; break; }
    if (!ok) continue;
    solid++;
    const j = y * W + x;
    let g = 0;
    for (const k of [j - 1, j + 1, j - W, j + W]) g += Math.abs(small[j * 3] - small[k * 3]) + Math.abs(small[j * 3 + 1] - small[k * 3 + 1]) + Math.abs(small[j * 3 + 2] - small[k * 3 + 2]);
    if (g < 12) solidFlat++;
  }
  const solidFrac = solid / tot;
  const solidFlatFrac = solid ? solidFlat / solid : 1;
  /**
   * A map or a line drawing on white: its lines close off white areas that the paper mask (filled
   * from the border) cannot reach, so the inside of the outline looks like "solid" content with
   * texture. It is a drawing when much of what is not paper is white all the same, and what is left
   * after taking every white pixel away is only thin lines or flat colour (rivers, borders, a sea).
   */
  const lineDrawing = () => {
    if (!nonPaper || (light - paper) / nonPaper < 0.3) return false;
    let body = 0, bodyFlat = 0;
    for (let y = R; y < H - R; y++) for (let x = R; x < W - R; x++) {
      let ok = true;
      for (let dy = -R; dy <= R && ok; dy++) for (let dx = -R; dx <= R; dx++) if (cand[(y + dy) * W + x + dx]) { ok = false; break; }
      if (!ok) continue;
      body++;
      const j = y * W + x;
      let g = 0;
      for (const k of [j - 1, j + 1, j - W, j + W]) g += Math.abs(small[j * 3] - small[k * 3]) + Math.abs(small[j * 3 + 1] - small[k * 3 + 1]) + Math.abs(small[j * 3 + 2] - small[k * 3 + 2]);
      if (g < 12) bodyFlat++;
    }
    stats.body = +(body / tot).toFixed(3); stats.bodyFlat = +(body ? bodyFlat / body : 1).toFixed(3);
    return !(body / tot > 0.05 && bodyFlat / body < 0.45);
  };
  const stats = { paperFrac: +paperFrac.toFixed(3), lightFrac: +(light / tot).toFixed(3), flatFrac: +flatFrac.toFixed(3), solidFrac: +solidFrac.toFixed(3), solidFlatFrac: +solidFlatFrac.toFixed(3), meanSat: +(nonPaper ? sat / nonPaper : 0).toFixed(3) };
  let cls = "photo";
  // one light, even colour (a banner or box exported as an image): a tint like any other
  let mean = 0, varied = 0;
  for (let j = 0; j < W * H; j++) mean += (0.2126 * small[j * 3] + 0.7152 * small[j * 3 + 1] + 0.0722 * small[j * 3 + 2]) / (W * H);
  if (mean > 165) for (let j = 0; j < W * H; j++) if (Math.abs(0.2126 * small[j * 3] + 0.7152 * small[j * 3 + 1] + 0.0722 * small[j * 3 + 2] - mean) > 14) varied++;
  if (mean > 165 && varied < W * H * 0.03) return { cls: "diagram", stats, down };
  let skin = 0, dark = 0;
  for (let j = 0; j < W * H; j++) { const c = [small[j * 3], small[j * 3 + 1], small[j * 3 + 2]]; if (isSkin(...c)) skin++; else if (isDark(...c)) dark++; }
  const people = solidFrac > 0.08 && skin > W * H * 0.008 && dark > W * H * 0.015;
  const hasPhotoRegion = (solidFrac > 0.05 && solidFlatFrac < 0.45) || people;
  if (paperFrac > 0.2 && !hasPhotoRegion) cls = "diagram";
  else if (paperFrac > 0.2 && !people && lineDrawing()) cls = "diagram";
  else if (paperFrac > 0.08) {
    // A drawing or object cut out on paper has the paper on most sides. In a photograph a bright sky
    // touches the top only; a cream wall or a pale face is no paper either.
    const p = evenPaper(small, W, H);
    Object.assign(stats, { ring: +p.ring.toFixed(2), bottom: +p.bottom.toFixed(2), even: +p.frac.toFixed(2), open: +p.open.toFixed(2), chroma: +p.chroma.toFixed(3) });
    if (p.frac > 0.08 && p.light >= 0.95 && p.open < (p.chroma > 0.02 ? 0.2 : 0.55) && p.ring >= (p.chroma > 0.02 ? 0.75 : p.bottom < 0.1 ? 0.5 : 0.4)) cls = "photo-on-paper";
  }
  return { cls, stats, down }; // down: the small copy of the image, which transform() needs again
}

/**
 * Transform pixels in place (RGB, nc components incl. optional alpha).
 * opts.ref: the image on white paper (RGB) when it has transparency; its shape decides what is paper.
 * Returns a sampler(u, v) for backdrop lookups (u,v in 0..1, v=0 at top row).
 */
export function transform(px, w, h, nc, cls, lut, opts = {}) {
  const tmp = [0, 0, 0];
  // small copy of the original for backdrop sampling; classify() has made the same one already
  const before = opts.before ?? downscale(px, w, h, nc, 256);
  let same = false; // the pixels stay as they are
  if (cls === "diagram") {
    // drawings have long runs of one colour: the colour of the pixel before is not looked up again
    let lr = -1, lg = -1, lb = -1;
    for (let i = 0; i < w * h * nc; i += nc) {
      const r = px[i], g = px[i + 1], b = px[i + 2];
      if (r !== lr || g !== lg || b !== lb) { lutApply(lut, r, g, b, tmp, 0); lr = r; lg = g; lb = b; }
      px[i] = tmp[0]; px[i + 1] = tmp[1]; px[i + 2] = tmp[2];
    }
  } else if (cls === "photo-on-paper") {
    const { small, W, H, f } = opts.ref ? downscale(opts.ref, w, h, 3, 512) : downscale(px, w, h, nc, 512);
    const { mask } = evenPaper(small, W, H);
    // Document region = everything except "solid" picture content. Solid content is the
    // morphological opening of the non-paper mask: thin structures (text, rules, arrows)
    // vanish, large photo/illustration areas survive. Text drawn into the image on paper
    // therefore gets remapped (ink -> light) together with the paper (-> dark).
    const R = Math.max(2, Math.round(W / 128));
    const nonPaper = new Uint8Array(W * H);
    for (let j = 0; j < W * H; j++) nonPaper[j] = mask[j] ? 0 : 1;
    const opened = morph(morph(nonPaper, W, H, R, "min"), W, H, R + 1, "max");
    const solid = keepTexturedComponents(opened, small, W, H);
    const doc = new Uint8Array(W * H);
    for (let j = 0; j < W * H; j++) doc[j] = solid[j] && !mask[j] ? 0 : 1;
    const soft = blurMask(doc, W, H, 2);
    const dim = opts.photoDim ?? 0.92;
    for (let y = 0; y < h; y++) {
      const sy = Math.min(H - 1, y / f);
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * nc;
        const a = bilinear(soft, W, H, Math.min(W - 1, x / f), sy);
        lutApply(lut, px[i], px[i + 1], px[i + 2], tmp, 0);
        px[i] = tmp[0] * a + px[i] * dim * (1 - a);
        px[i + 1] = tmp[1] * a + px[i + 1] * dim * (1 - a);
        px[i + 2] = tmp[2] * a + px[i + 2] * dim * (1 - a);
      }
    }
  } else if (opts.photoDim && opts.photoDim < 1) {
    for (let i = 0; i < w * h * nc; i += nc) { px[i] *= opts.photoDim; px[i + 1] *= opts.photoDim; px[i + 2] *= opts.photoDim; }
  } else same = true;
  const after = same ? before : downscale(px, w, h, nc, 256);
  const s = sampler(before, after);
  s.before = before; s.after = after; // what the sampler is made of: a helper worker hands these over
  return s;
}

/** Backdrop lookup for text over an image, from the small copies before and after the change. */
export function sampler(before, after) {
  const { W, H } = before;
  // Sampler: average colour (3x3 on the small grid) after transformation, plus whether it changed.
  return (u, v) => {
    const cx = Math.round(Math.min(1, Math.max(0, u)) * (W - 1)), cy = Math.round(Math.min(1, Math.max(0, v)) * (H - 1));
    let r = 0, g = 0, b = 0, d = 0, c = 0;
    const o = [0, 0, 0];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = Math.min(W - 1, Math.max(0, cx + dx)), y = Math.min(H - 1, Math.max(0, cy + dy));
      const j = (y * W + x) * 3;
      for (let q = 0; q < 3; q++) o[q] += before.small[j + q];
      r += after.small[j]; g += after.small[j + 1]; b += after.small[j + 2];
      d += Math.abs(after.small[j] - before.small[j]) + Math.abs(after.small[j + 1] - before.small[j + 1]) + Math.abs(after.small[j + 2] - before.small[j + 2]);
      c++;
    }
    return { color: [r / c / 255, g / c / 255, b / c / 255], changed: d / c / 3 / 255 > 0.12, orig: o.map((v) => v / c / 255) };
  };
}

/**
 * Keep only connected components that look like pictures (textured). Flat components
 * (very bold text, solid shapes) are dropped so they get remapped like ink.
 */
function keepTexturedComponents(maskIn, small, W, H) {
  const label = new Int32Array(W * H).fill(-1);
  const out = new Uint8Array(W * H);
  const stack = [];
  for (let s = 0; s < W * H; s++) {
    if (!maskIn[s] || label[s] >= 0) continue;
    const members = [];
    label[s] = s; stack.push(s);
    let flat = 0, interior = 0, skin = 0, dark = 0, sat = 0, x0 = W, x1 = 0, y0 = H, y1 = 0;
    while (stack.length) {
      const j = stack.pop(); members.push(j);
      const x = j % W, y = (j / W) | 0;
      const r = small[j * 3], g = small[j * 3 + 1], b = small[j * 3 + 2];
      if (isSkin(r, g, b)) skin++; else if (isDark(r, g, b)) dark++;
      sat += Math.max(r, g, b) - Math.min(r, g, b);
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 1 && x < W - 2 && y > 1 && y < H - 2 && maskIn[j - 2] && maskIn[j + 2] && maskIn[j - 2 * W] && maskIn[j + 2 * W]) {
        interior++;
        let g = 0;
        for (const k of [j - 1, j + 1, j - W, j + W]) g += Math.abs(small[j * 3] - small[k * 3]) + Math.abs(small[j * 3 + 1] - small[k * 3 + 1]) + Math.abs(small[j * 3 + 2] - small[k * 3 + 2]);
        if (g < 12) flat++;
      }
      for (const k of [x > 0 ? j - 1 : -1, x < W - 1 ? j + 1 : -1, y > 0 ? j - W : -1, y < H - 1 ? j + W : -1]) {
        if (k >= 0 && maskIn[k] && label[k] < 0) { label[k] = s; stack.push(k); }
      }
    }
    const n = members.length, large = n > (W * H) / 300;
    const textured = interior > 0 && flat / interior < 0.5 && large;
    const people = large && skin > n * 0.03 && dark > n * 0.03; // also when drawn in even colours
    const lettering = Math.min(x1 - x0, y1 - y0) < 0.1 * Math.max(W, H) && sat / n < 22; // black lettering on the paper
    if ((textured || people) && !lettering) for (const j of members) out[j] = 1;
  }
  return out;
}

/** Separable square min/max filter (erosion/dilation) of a binary mask. */
function morph(src, W, H, r, mode) {
  const isMin = mode === "min";
  const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = isMin ? 1 : 0;
    for (let d = -r; d <= r; d++) { const xx = Math.min(W - 1, Math.max(0, x + d)); const s = src[y * W + xx]; if (isMin ? s < v : s > v) v = s; }
    tmp[y * W + x] = v;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = isMin ? 1 : 0;
    for (let d = -r; d <= r; d++) { const yy = Math.min(H - 1, Math.max(0, y + d)); const s = tmp[yy * W + x]; if (isMin ? s < v : s > v) v = s; }
    out[y * W + x] = v;
  }
  return out;
}

function blurMask(mask, W, H, r) {
  const a = new Float32Array(W * H), b = new Float32Array(W * H);
  for (let j = 0; j < W * H; j++) a[j] = mask[j];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0, c = 0; for (let d = -r; d <= r; d++) { const xx = x + d; if (xx >= 0 && xx < W) { s += a[y * W + xx]; c++; } } b[y * W + x] = s / c; }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0, c = 0; for (let d = -r; d <= r; d++) { const yy = y + d; if (yy >= 0 && yy < H) { s += b[yy * W + x]; c++; } } a[y * W + x] = s / c; }
  return a;
}
function bilinear(a, W, H, x, y) {
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1), dx = x - x0, dy = y - y0;
  return (a[y0 * W + x0] * (1 - dx) + a[y0 * W + x1] * dx) * (1 - dy) + (a[y1 * W + x0] * (1 - dx) + a[y1 * W + x1] * dx) * dy;
}
export const _internal = { downscale, paperMask, morph, keepTexturedComponents, lutApply };
