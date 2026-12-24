// Scanned-page pipeline: paper/illumination estimation -> normalisation -> soft ink mask ->
// theme composition, with photo regions preserved.
//
//   1. Paper map: per-block bright-pixel colour (robust max), smoothed -> removes yellowing,
//      uneven lighting and shadows in one step.
//   2. Normalise: I / paper  -> paper becomes white, ink keeps its hue (purple stamps, red text).
//   3. Ink alpha: smoothstep on normalised darkness -> suppresses noise and bleed-through.
//   4. Compose through the theme LUT (dark paper, light ink, colours lifted).
//   5. Photo regions (large, textured, after opening) keep their pixels (slightly dimmed).

import { rgbToOklab } from "./color.js";
import { _internal as I } from "./images.js";

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };

/** Robust bright colour per block: mean of the pixels at or above the block's 90th luminance percentile. */
function paperMap(px, w, h, nc, B) {
  const W = Math.ceil(w / B), H = Math.ceil(h / B);
  const map = new Float32Array(W * H * 3);
  const hist = new Uint32Array(256);
  for (let by = 0; by < H; by++) for (let bx = 0; bx < W; bx++) {
    hist.fill(0);
    const x0 = bx * B, y0 = by * B, x1 = Math.min(w, x0 + B), y1 = Math.min(h, y0 + B);
    let n = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const i = (y * w + x) * nc; hist[(px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8]++; n++; }
    let acc = 0, thr = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.1) { thr = v; break; } }
    let r = 0, g = 0, b = 0, c = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const i = (y * w + x) * nc;
      if (((px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8) >= thr) { r += px[i]; g += px[i + 1]; b += px[i + 2]; c++; }
    }
    const j = (by * W + bx) * 3; map[j] = r / c; map[j + 1] = g / c; map[j + 2] = b / c;
  }
  // Blocks that are entirely ink/photo get a too-dark estimate: replace by the brighter of the
  // neighbourhood (dilation), then smooth.
  const dil = new Float32Array(map.length);
  const R = 2;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let best = -1, bj = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const xx = clamp(x + dx, 0, W - 1), yy = clamp(y + dy, 0, H - 1), j = (yy * W + xx) * 3;
      const L = map[j] + map[j + 1] + map[j + 2]; if (L > best) { best = L; bj = j; }
    }
    const j = (y * W + x) * 3; dil[j] = map[bj]; dil[j + 1] = map[bj + 1]; dil[j + 2] = map[bj + 2];
  }
  const out = new Float32Array(map.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let r = 0, g = 0, b = 0, c = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const j = (clamp(y + dy, 0, H - 1) * W + clamp(x + dx, 0, W - 1)) * 3; r += dil[j]; g += dil[j + 1]; b += dil[j + 2]; c++;
    }
    const j = (y * W + x) * 3; out[j] = r / c; out[j + 1] = g / c; out[j + 2] = b / c;
  }
  return { map: out, W, H };
}

/** Median paper colour (0..1) of the whole page. */
function medianPaper({ map, W, H }) {
  const ch = [[], [], []];
  for (let j = 0; j < W * H; j++) for (let c = 0; c < 3; c++) ch[c].push(map[j * 3 + c]);
  return ch.map((a) => { a.sort((x, y) => x - y); return a[a.length >> 1] / 255; });
}

/**
 * Process one scanned page image in place.
 * @returns info about the page (paper colour, photo fraction)
 */
export function processScan(px, w, h, nc, mapper, lut, lutApply, opts = {}) {
  const B = Math.max(24, Math.round(Math.max(w, h) / 90));
  const pm = paperMap(px, w, h, nc, B);
  const paper = medianPaper(pm);
  const [pL, pa, pb] = rgbToOklab(paper);
  const paperChroma = Math.hypot(pa, pb);

  // --- normalise (into a scratch RGB buffer at full resolution) ---
  const norm = new Uint8ClampedArray(w * h * 3);
  const X0 = new Int32Array(w), X1 = new Int32Array(w), TX = new Float64Array(w);
  for (let x = 0; x < w; x++) { const fx = clamp((x + 0.5) / B - 0.5, 0, pm.W - 1); X0[x] = (fx | 0) * 3; X1[x] = Math.min(pm.W - 1, (fx | 0) + 1) * 3; TX[x] = fx - (fx | 0); }
  for (let y = 0; y < h; y++) {
    const fy = clamp((y + 0.5) / B - 0.5, 0, pm.H - 1), y0 = fy | 0, y1 = Math.min(pm.H - 1, y0 + 1), ty = fy - y0;
    const m = pm.map, r0 = y0 * pm.W * 3, r1 = y1 * pm.W * 3;
    for (let x = 0; x < w; x++) {
      const x0 = X0[x], x1 = X1[x], tx = TX[x];
      const i = (y * w + x) * nc, o = (y * w + x) * 3;
      for (let c = 0; c < 3; c++) {
        const a = m[r0 + x0 + c] * (1 - tx) + m[r0 + x1 + c] * tx;
        const b = m[r1 + x0 + c] * (1 - tx) + m[r1 + x1 + c] * tx;
        const p = a * (1 - ty) + b * ty;
        norm[o + c] = (px[i + c] / Math.max(24, p)) * 255;
      }
    }
  }

  // --- photo regions: blocks dominated by mid-tones (text blocks are bimodal: paper + ink) ---
  // measured at full resolution (every 2nd pixel): downscaling would turn dense text into grey
  const fB = Math.max(16, Math.round(Math.max(w, h) / 80)); // full-res pixels per block
  const BW = Math.ceil(w / fB), BH = Math.ceil(h / fB);
  let photoBlk = new Uint8Array(BW * BH);
  // Measured on the ORIGINAL pixels (normalisation flattens light photo areas into "paper").
  // Photo block: real contrast (sd) AND many pixels in the middle of the block's own range AND almost
  // no paper. Text blocks are bimodal (few mid pixels) and always show paper between strokes and lines:
  // thick or blurred type (old Bangla books) has many mid-tone edge pixels, but still 20-45 % paper.
  // Blank paper has tiny sd.
  const paperMaxFrac = opts.photoPaperMax ?? 0.15;
  for (let by = 0; by < BH; by++) for (let bx = 0; bx < BW; bx++) {
    const x0 = bx * fB, y0 = by * fB, x1 = Math.min(w, x0 + fB), y1 = Math.min(h, y0 + fB);
    // local paper luminance (from the paper map, at the block centre)
    const pj = (Math.min(pm.H - 1, (((y0 + y1) / 2 / B) | 0)) * pm.W + Math.min(pm.W - 1, (((x0 + x1) / 2 / B) | 0))) * 3;
    const paperY = (0.2126 * pm.map[pj] + 0.7152 * pm.map[pj + 1] + 0.0722 * pm.map[pj + 2]) / 255;
    let n = 0, sum = 0, sum2 = 0, lo = 1, hi = 0, paperN = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const i = (y * w + x) * nc; const Y = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      sum += Y; sum2 += Y * Y; n++; if (Y < lo) lo = Y; if (Y > hi) hi = Y;
      if (Y >= paperY * 0.85) paperN++;
    }
    if (paperN / n > paperMaxFrac) continue;
    const mean = sum / n, sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    // continuous tone without paper (smooth photo areas, shadows): no texture, but clearly not paper
    if (sd < 0.06) { if (paperN === 0 && mean < paperY * 0.8) photoBlk[by * BW + bx] = 1; continue; }
    let mid = 0; const rg = Math.max(0.05, hi - lo);
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const i = (y * w + x) * nc; const Y = (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
      const t = (Y - lo) / rg;
      if (t > 0.2 && t < 0.7) mid++;
    }
    photoBlk[by * BW + bx] = mid / n > 0.3 ? 1 : 0;
  }
  const rawBlk = photoBlk.slice();
  // close gaps, then keep only large components, then fill holes
  photoBlk = I.morph(I.morph(photoBlk, BW, BH, 3, "max"), BW, BH, 3, "min");
  photoBlk = keepLarge(photoBlk, BW, BH, Math.max(6, (BW * BH) / 25)); // stamps / bold headings are smaller
  const faded = fadedPhotos(px, w, h, nc, fB, BW, BH, 0.2126 * paper[0] + 0.7152 * paper[1] + 0.0722 * paper[2]);
  for (let j = 0; j < BW * BH; j++) if (faded[j]) photoBlk[j] = 1;
  photoBlk = fillHoles(photoBlk, BW, BH);
  // printed photos are rectangles: square up the ragged block mask, so no part of a photo is inverted
  const { irregular, rects } = squareUp(photoBlk, BW, BH);
  let photoPx = 0; for (let j = 0; j < BW * BH; j++) photoPx += photoBlk[j];
  const photoFrac = photoPx / (BW * BH);
  // Picture pages (covers, plates, cut-out artwork): partial masks look broken, keep the whole page
  // (dimmed). A rectangular photo on a text page is kept by itself and the text around it is converted.
  // Coloured cover: paper clearly tinted in a hue that ageing does not produce (yellow/brown 60-110 deg).
  const paperHue = ((Math.atan2(pb, pa) * 180) / Math.PI + 360) % 360;
  const colouredCover = paperChroma > 0.08 || (paperChroma > 0.035 && (paperHue < 60 || paperHue > 110));
  const picturePage = photoFrac >= (opts.picturePageFrac ?? 0.5) || irregular / (BW * BH) >= 0.12 || colouredCover;
  if (picturePage) {
    const dimP = opts.pictureDim ?? 0.85;
    for (let k = 0; k < w * h; k++) { const i = k * nc; px[i] *= dimP; px[i + 1] *= dimP; px[i + 2] *= dimP; }
    return { paper: paper.map((v) => +v.toFixed(3)), paperL: +pL.toFixed(3), photoFrac: +photoFrac.toFixed(3), picturePage: true };
  }
  // rectangular photos get their exact outline, other shapes a soft mask
  const photos = rects.map((q) => exactRect(q, px, w, h, nc, fB, (0.2126 * paper[0] + 0.7152 * paper[1] + 0.0722 * paper[2]) * 255));
  for (const q of rects) for (let y = q.y0; y <= q.y1; y++) for (let x = q.x0; x <= q.x1; x++) photoBlk[y * BW + x] = 0;
  const photoSoft = irregular > 0 ? blur(photoBlk, BW, BH, 1) : null;

  // --- local paper tint (coloured covers keep a dark version of their colour) ---
  const tintMap = new Float32Array(pm.W * pm.H * 3); // additive shift relative to theme bg (0..255)
  let anyTint = false;
  for (let j = 0; j < pm.W * pm.H; j++) {
    const pc = [pm.map[j * 3] / 255, pm.map[j * 3 + 1] / 255, pm.map[j * 3 + 2] / 255];
    const [, a, b] = rgbToOklab(pc);
    const wgt = smooth(0.05, 0.09, Math.hypot(a, b));
    if (wgt > 0) {
      anyTint = true;
      const t = mapper.mapPaint(pc);
      for (let c = 0; c < 3; c++) tintMap[j * 3 + c] = (t[c] - mapper.bg[c]) * 255 * wgt;
    }
  }

  // Strongly coloured paper (book covers) keeps a dark tint of its colour; yellowed paper -> theme bg.
  const lo = opts.inkLo ?? 0.14, hi = opts.inkHi ?? 0.62;
  const dim = opts.photoDim ?? 0.9;
  const tmp = [0, 0, 0];

  // ink alpha per pixel (0..255). Coloured ink (stamps, red/blue pen, pencil marks in colour) is often
  // light: its saturation counts as ink strength too, otherwise it fades into the dark paper.
  const satGain = opts.inkSatGain ?? 2.4;
  const inkness = (o) => {
    const r = norm[o], g = norm[o + 1], b = norm[o + 2];
    const dark = 1 - (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    return Math.max(dark, sat * satGain);
  };
  const A = new Uint8Array(w * h);
  for (let k = 0; k < w * h; k++) { const v = inkness(k * 3); if (v > lo) A[k] = Math.round(smooth(lo, hi, v) * 255); }
  const removed = despeckle(A, w, h, opts);

  // most of a page is plain paper: its colour is looked up once
  const ground = [0, 0, 0];
  lutApply(lut, 255, 255, 255, ground, 0);
  const plain = !anyTint && !photoSoft;
  for (let y = 0; y < h; y++) {
    const inRow = photos.some((q) => y >= q.y0 && y <= q.y1);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * nc, o = (y * w + x) * 3;
      if (plain && !inRow && A[y * w + x] === 0) { px[i] = ground[0]; px[i + 1] = ground[1]; px[i + 2] = ground[2]; continue; }
      let r = norm[o], g = norm[o + 1], b = norm[o + 2];
      const dark = inkness(o);
      const alpha = A[y * w + x] / 255;
      // rescale ink strength: faint marks/bleed-through -> paper, real ink -> full strength
      const k = dark > 1e-3 ? alpha / dark : 0;
      r = clamp(255 - (255 - r) * k, 0, 255); g = clamp(255 - (255 - g) * k, 0, 255); b = clamp(255 - (255 - b) * k, 0, 255);
      lutApply(lut, r, g, b, tmp, 0);
      if (anyTint) { // paper areas move to the tinted background, ink stays
        const j = (Math.min(pm.H - 1, (y / B) | 0) * pm.W + Math.min(pm.W - 1, (x / B) | 0)) * 3;
        const s = 1 - alpha;
        tmp[0] += tintMap[j] * s; tmp[1] += tintMap[j + 1] * s; tmp[2] += tintMap[j + 2] * s;
      }
      if (photoSoft) {
        const a = bilinear(photoSoft, BW, BH, Math.min(BW - 1, x / fB), Math.min(BH - 1, y / fB));
        if (a > 0) { tmp[0] = tmp[0] * (1 - a) + px[i] * dim * a; tmp[1] = tmp[1] * (1 - a) + px[i + 1] * dim * a; tmp[2] = tmp[2] * (1 - a) + px[i + 2] * dim * a; }
      }
      if (inRow && photos.some((q) => x >= q.x0 && x <= q.x1 && y >= q.y0 && y <= q.y1)) { tmp[0] = px[i] * dim; tmp[1] = px[i + 1] * dim; tmp[2] = px[i + 2] * dim; }
      px[i] = tmp[0]; px[i + 1] = tmp[1]; px[i + 2] = tmp[2];
    }
  }
  return { paper: paper.map((v) => +v.toFixed(3)), paperL: +pL.toFixed(3), paperChroma: +paperChroma.toFixed(3), photoFrac: +photoFrac.toFixed(3), block: B, tinted: anyTint, specksRemoved: removed };
}

/**
 * Remove faint specks (bleed-through, paper noise): connected ink components that are both small and
 * pale. Small but dark components (Bangla diacritic dots, full stops) are real ink and are kept.
 * Works in place on the alpha map; returns the number of components removed.
 */
function despeckle(A, w, h, opts = {}) {
  const seedT = 64;                                                // alpha > 0.25 belongs to a component
  const maxSize = opts.speckMaxPx ?? Math.max(12, Math.round((Math.max(w, h) / 1000) ** 2 * 8));
  const paleT = Math.round((opts.speckMaxAlpha ?? 0.7) * 255);     // a component never darker than this is pale
  const seen = new Uint8Array(w * h);
  const stack = [];
  const comp = [];
  let removed = 0;
  for (let s0 = 0; s0 < w * h; s0++) {
    if (seen[s0] || A[s0] <= seedT) continue;
    let n = 0, peak = 0;
    comp.length = 0;
    stack.push(s0); seen[s0] = 1;
    while (stack.length) {
      const j = stack.pop();
      n++;
      if (n <= maxSize) comp.push(j);
      if (A[j] > peak) peak = A[j];
      const x = j % w, y = (j / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((!dx && !dy) || xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const k = yy * w + xx;
        if (!seen[k] && A[k] > seedT) { seen[k] = 1; stack.push(k); }
      }
    }
    if (n <= maxSize && peak < paleT) {
      // erase the component and its faint halo
      for (const j of comp) {
        const x = j % w, y = (j / w) | 0;
        A[j] = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h && A[yy * w + xx] <= seedT) A[yy * w + xx] = 0;
        }
      }
      removed++;
    }
  }
  return removed;
}

/**
 * Pale photos (faded halftones, washed-out prints): areas where even the brightest pixels of a block
 * are clearly darker than the page's paper. Not photos: shadows along a page edge (book gutter) and
 * stains, which show ordinary text on evenly darker paper.
 */
function fadedPhotos(px, w, h, nc, fB, BW, BH, paperY) {
  const cand = new Uint8Array(BW * BH), texty = new Uint8Array(BW * BH), mean = new Float32Array(BW * BH);
  const hist = new Uint32Array(256);
  for (let by = 0; by < BH; by++) for (let bx = 0; bx < BW; bx++) {
    const x1 = Math.min(w, (bx + 1) * fB), y1 = Math.min(h, (by + 1) * fB), j = by * BW + bx;
    hist.fill(0);
    let n = 0, sum = 0;
    for (let y = by * fB; y < y1; y += 2) for (let x = bx * fB; x < x1; x += 2) { const i = (y * w + x) * nc, Y = (px[i] * 54 + px[i + 1] * 183 + px[i + 2] * 19) >> 8; hist[Y]++; sum += Y; n++; }
    let acc = 0, bright = 255;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.08) { bright = v; break; } }
    let ink = 0, ground = 0;
    for (let v = 0; v < bright * 0.6; v++) ink += hist[v];
    for (let v = Math.floor(bright * 0.88); v < 256; v++) ground += hist[v];
    mean[j] = sum / n / 255 / paperY;
    cand[j] = bright / 255 < paperY * 0.94 ? 1 : 0;
    texty[j] = ink > n * 0.03 && ink < n * 0.5 && ground > n * 0.3 ? 1 : 0;
  }
  const closed = I.morph(I.morph(cand, BW, BH, 2, "max"), BW, BH, 2, "min");
  const out = new Uint8Array(BW * BH);
  for (const c of components(closed, BW, BH)) {
    if (c.members.length < Math.max(6, (BW * BH) / 50)) continue;
    const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1;
    const edge = ((c.x0 === 0 || c.x1 === BW - 1) && ch > BH * 0.5) || ((c.y0 === 0 || c.y1 === BH - 1) && cw > BW * 0.5);
    let text = 0, s = 0, s2 = 0;
    for (const j of c.members) { text += texty[j]; s += mean[j]; s2 += mean[j] * mean[j]; }
    const k = c.members.length, sd = Math.sqrt(Math.max(0, s2 / k - (s / k) ** 2));
    if (edge || text > k * 0.3 || sd < 0.025 || k < cw * ch * 0.6) continue;
    for (const j of c.members) out[j] = 1;
  }
  return out;
}

/** 4-connected components of a mask with their bounding boxes. */
function components(m, W, H) {
  const seen = new Uint8Array(W * H), list = [], st = [];
  for (let s0 = 0; s0 < W * H; s0++) {
    if (!m[s0] || seen[s0]) continue;
    const c = { members: [], x0: W, y0: H, x1: 0, y1: 0 };
    seen[s0] = 1; st.push(s0);
    while (st.length) {
      const j = st.pop(), x = j % W, y = (j / W) | 0;
      c.members.push(j);
      c.x0 = Math.min(c.x0, x); c.x1 = Math.max(c.x1, x); c.y0 = Math.min(c.y0, y); c.y1 = Math.max(c.y1, y);
      for (const k of [x > 0 ? j - 1 : -1, x < W - 1 ? j + 1 : -1, y > 0 ? j - W : -1, y < H - 1 ? j + W : -1]) if (k >= 0 && m[k] && !seen[k]) { seen[k] = 1; st.push(k); }
    }
    list.push(c);
  }
  return list;
}

/** Outline of a photo in pixels, from its block rectangle: the outermost lines that are not paper. */
function exactRect(q, px, w, h, nc, fB, paperY) {
  const x0 = q.x0 * fB, x1 = Math.min(w, (q.x1 + 1) * fB) - 1, y0 = q.y0 * fB, y1 = Math.min(h, (q.y1 + 1) * fB) - 1;
  const lum = (x, y) => { const i = (y * w + x) * nc; return 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; };
  // share of a line (its middle 80 %, averaged over 3 pixels because of halftone dots) darker than paper
  const isPhoto = (pos, vertical) => {
    const a = vertical ? y0 : x0, b = vertical ? y1 : x1, from = Math.round(a + (b - a) * 0.1), to = Math.round(b - (b - a) * 0.1);
    let n = 0, dark = 0;
    for (let k = from; k + 2 <= to; k += 3) { const s = vertical ? lum(pos, k) + lum(pos, k + 1) + lum(pos, k + 2) : lum(k, pos) + lum(k + 1, pos) + lum(k + 2, pos); n++; if (s / 3 < paperY * 0.95) dark++; }
    return n > 0 && dark > n * 0.6;
  };
  const find = (start, dir, limit, vertical) => { // from inside the photo outwards, to the first paper line
    let p = start - dir * 2 * fB, last = start;
    for (let k = 0; k < 4 * fB && p >= 0 && p < limit; k++, p += dir) {
      if (isPhoto(p, vertical)) last = p; else if (k > 2 * fB || Math.abs(p - last) > 3) { if (last !== start) break; }
    }
    return last;
  };
  return { x0: find(x0, -1, w, true), x1: find(x1, 1, w, true), y0: find(y0, -1, h, false), y1: find(y1, 1, h, false) };
}

/** Fill mostly rectangular components up to their bounding box (rects); irregular: size of the others. */
function squareUp(m, W, H) {
  let irregular = 0;
  const rects = [];
  for (const c of components(m, W, H)) {
    if (c.members.length < (c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1) * 0.75) { irregular += c.members.length; continue; }
    for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) m[y * W + x] = 1;
    rects.push(c);
  }
  return { irregular, rects };
}

function keepLarge(m, W, H, minSize) {
  const out = new Uint8Array(W * H), seen = new Uint8Array(W * H), st = [];
  for (let s0 = 0; s0 < W * H; s0++) {
    if (!m[s0] || seen[s0]) continue;
    const comp = []; seen[s0] = 1; st.push(s0);
    while (st.length) { const j = st.pop(); comp.push(j); const x = j % W, y = (j / W) | 0;
      for (const k of [x > 0 ? j - 1 : -1, x < W - 1 ? j + 1 : -1, y > 0 ? j - W : -1, y < H - 1 ? j + W : -1]) if (k >= 0 && m[k] && !seen[k]) { seen[k] = 1; st.push(k); } }
    if (comp.length >= minSize) for (const j of comp) out[j] = 1;
  }
  return out;
}
function fillHoles(m, W, H) {
  const outside = new Uint8Array(W * H), st = [];
  const push = (j) => { if (!m[j] && !outside[j]) { outside[j] = 1; st.push(j); } };
  for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
  while (st.length) { const j = st.pop(); const x = j % W, y = (j / W) | 0; if (x > 0) push(j - 1); if (x < W - 1) push(j + 1); if (y > 0) push(j - W); if (y < H - 1) push(j + W); }
  const out = new Uint8Array(W * H); for (let j = 0; j < W * H; j++) out[j] = outside[j] ? 0 : 1;
  return out;
}

function blur(mask, W, H, r) {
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
