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
  const first = medianPaper(paperMap(px, w, h, nc, B));
  const edged = clearEdges(px, w, h, nc, first), pm = paperMap(px, w, h, nc, B);
  const paper = edged ? medianPaper(pm) : first;
  const [pL, pa, pb] = rgbToOklab(paper);
  const paperChroma = Math.hypot(pa, pb);

  // --- normalise (into a scratch RGB buffer at full resolution) ---
  const norm = new Uint8ClampedArray(w * h * 3);
  const X0 = new Int32Array(w), X1 = new Int32Array(w), TX = new Float64Array(w);
  for (let x = 0; x < w; x++) { const fx = clamp((x + 0.5) / B - 0.5, 0, pm.W - 1); X0[x] = (fx | 0) * 3; X1[x] = Math.min(pm.W - 1, (fx | 0) + 1) * 3; TX[x] = fx - (fx | 0); }
  // The paper colour between two rows of the map is the same for every pixel row that lies between
  // them: it is worked out across the width once per pair of rows (rowA, rowB), not for every pixel.
  const rowA = new Float64Array(w * 3), rowB = new Float64Array(w * 3);
  let rowOf = -1;
  for (let y = 0; y < h; y++) {
    const fy = clamp((y + 0.5) / B - 0.5, 0, pm.H - 1), y0 = fy | 0, y1 = Math.min(pm.H - 1, y0 + 1), ty = fy - y0, sy = 1 - ty;
    if (y0 !== rowOf) {
      rowOf = y0;
      const m = pm.map, r0 = y0 * pm.W * 3, r1 = y1 * pm.W * 3;
      for (let x = 0, q = 0; x < w; x++) {
        const x0 = X0[x], x1 = X1[x], tx = TX[x], sx = 1 - tx;
        for (let c = 0; c < 3; c++, q++) {
          rowA[q] = m[r0 + x0 + c] * sx + m[r0 + x1 + c] * tx;
          rowB[q] = m[r1 + x0 + c] * sx + m[r1 + x1 + c] * tx;
        }
      }
    }
    for (let x = 0, i = y * w * nc, o = y * w * 3, q = 0; x < w; x++, i += nc, o += 3, q += 3) {
      const p0 = rowA[q] * sy + rowB[q] * ty, p1 = rowA[q + 1] * sy + rowB[q + 1] * ty, p2 = rowA[q + 2] * sy + rowB[q + 2] * ty;
      norm[o] = (px[i] / Math.max(24, p0)) * 255;
      norm[o + 1] = (px[i + 1] / Math.max(24, p1)) * 255;
      norm[o + 2] = (px[i + 2] / Math.max(24, p2)) * 255;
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
  // The paper colour can come from a white label on the cover, so the pixels are counted as well.
  let coloured = 0, seen = 0;
  for (let y = 4; y < h; y += 9) for (let x = 4; x < w; x += 9, seen++) {
    const i = (y * w + x) * nc, [, a, b] = rgbToOklab([px[i] / 255, px[i + 1] / 255, px[i + 2] / 255]);
    const hue = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
    if (Math.hypot(a, b) > 0.05 && (hue < 60 || hue > 110)) coloured++;
  }
  const colouredCover = coloured > seen * 0.3 || paperChroma > 0.08 || (paperChroma > 0.035 && (paperHue < 60 || paperHue > 110));
  const picturePage = photoFrac >= (opts.picturePageFrac ?? 0.5) || irregular / (BW * BH) >= 0.12 || colouredCover;
  // Photo plates: several photos with captions on white paper. The photos are kept, the paper turns dark.
  // Pale photos are only partly found above, so every page with a large photo is looked at this way.
  const plate = (picturePage || photoFrac >= 0.12) && !colouredCover ? platePhotos(px, w, h, nc, pm) : null;
  if (picturePage && !plate) {
    const dimP = opts.pictureDim ?? 0.85;
    for (let k = 0; k < w * h; k++) { const i = k * nc; px[i] *= dimP; px[i + 1] *= dimP; px[i + 2] *= dimP; }
    return { paper: paper.map((v) => +v.toFixed(3)), paperL: +pL.toFixed(3), photoFrac: +photoFrac.toFixed(3), picturePage: true };
  }
  // rectangular photos get their exact outline, other shapes a soft mask
  if (plate) { rects.length = 0; photoBlk.fill(0); }
  const photos = rects.map((q) => exactRect(q, px, w, h, nc, fB, (0.2126 * paper[0] + 0.7152 * paper[1] + 0.0722 * paper[2]) * 255));
  for (const q of rects) for (let y = q.y0; y <= q.y1; y++) for (let x = q.x0; x <= q.x1; x++) photoBlk[y * BW + x] = 0;
  const photoSoft = irregular > 0 && !plate ? blur(photoBlk, BW, BH, 1) : null;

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
  const plain = !anyTint && !photoSoft && !plate;
  for (let y = 0; y < h; y++) {
    const inRow = photos.some((q) => y >= q.y0 && y <= q.y1);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * nc, o = (y * w + x) * 3;
      if (plate && plate[y * w + x]) { px[i] *= dim; px[i + 1] *= dim; px[i + 2] *= dim; continue; }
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
  return { paper: paper.map((v) => +v.toFixed(3)), paperL: +pL.toFixed(3), paperChroma: +paperChroma.toFixed(3), photoFrac: +photoFrac.toFixed(3), plate: !!plate, block: B, tinted: anyTint, specksRemoved: removed };
}

/**
 * Black edges of a photocopy or a book scan (the open lid, the gutter) become paper, so that they are neither taken for
 * a photo nor turned bright. Only along sides that are mostly black, less than a fifth of the page deep, and only on pages
 * that are paper otherwise. Returns whether there were any.
 */
function clearEdges(px, w, h, nc, paper) {
  const limit = (0.2126 * paper[0] + 0.7152 * paper[1] + 0.0722 * paper[2]) * 255, isDark = (k) => { const i = k * nc; return 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2] < limit * 0.35; };
  const deepX = Math.round(w * 0.18), deepY = Math.round(h * 0.18), out = Math.max(2, Math.round(Math.max(w, h) / 500));
  const sides = [[h, (a, d) => a * w + d, deepX], [h, (a, d) => a * w + w - 1 - d, deepX], [w, (a, d) => d * w + a, deepY], [w, (a, d) => (h - 1 - d) * w + a, deepY]];
  const black = sides.filter(([len, at]) => { let n = 0; for (let a = 0; a < len; a += 2) if (isDark(at(a, 1)) && isDark(at(a, 3))) n++; return n > (len / 2) * 0.6; });
  if (!black.length) return false;
  let light = 0, seen = 0;
  for (let y = deepY; y < h - deepY; y += 5) for (let x = deepX; x < w - deepX; x += 5, seen++) { const i = (y * w + x) * nc; if (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2] > limit * 0.75) light++; }
  if (light < seen * 0.5) return false;
  // first all of them are measured, then painted: two sides meet in a corner
  const runs = black.map(([len, at, deep]) => Array.from({ length: len }, (_, a) => { let d = 0, gap = 0; for (let k = 0; k < deep && gap <= 2; k++) if (isDark(at(a, k))) { d = k + 1; gap = 0; } else gap++; return d ? Math.min(deep + out, d + out) : 0; }));
  black.forEach(([len, at], s) => { for (let a = 0; a < len; a++) for (let d = 0; d < runs[s][a]; d++) { const i = at(a, d) * nc; for (let c = 0; c < 3; c++) px[i + c] = paper[c] * 255; } });
  return true;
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
 * stains, which are smooth or show ordinary text on evenly darker paper.
 */
function fadedPhotos(px, w, h, nc, fB, BW, BH, paperY) {
  const cand = new Uint8Array(BW * BH), texty = new Uint8Array(BW * BH), calm = new Uint8Array(BW * BH), mean = new Float32Array(BW * BH);
  const hist = new Uint32Array(256);
  for (let by = 0; by < BH; by++) for (let bx = 0; bx < BW; bx++) {
    const x1 = Math.min(w, (bx + 1) * fB), y1 = Math.min(h, (by + 1) * fB), j = by * BW + bx;
    hist.fill(0);
    let n = 0, sum = 0, grain = 0;
    for (let y = by * fB; y < y1; y += 2) for (let x = bx * fB; x < x1; x += 2) {
      const i = (y * w + x) * nc, Y = (px[i] * 54 + px[i + 1] * 183 + px[i + 2] * 19) >> 8;
      hist[Y]++; sum += Y; n++;
      if (x > 1 && y > 1 && x < w - 2 && y < h - 2) grain += Math.abs(4 * px[i + 1] - px[i + 1 - 2 * nc] - px[i + 1 + 2 * nc] - px[i + 1 - 2 * w * nc] - px[i + 1 + 2 * w * nc]) / 4;
    }
    calm[j] = grain < n * 1.6 ? 1 : 0;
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
    const border = c.x0 === 0 || c.y0 === 0 || c.x1 === BW - 1 || c.y1 === BH - 1;
    let text = 0, s = 0, s2 = 0, smoothN = 0;
    for (const j of c.members) { text += texty[j]; smoothN += calm[j]; s += mean[j]; s2 += mean[j] * mean[j]; }
    const k = c.members.length, sd = Math.sqrt(Math.max(0, s2 / k - (s / k) ** 2));
    if (edge || text > k * 0.3 || sd < 0.025 || k < cw * ch * 0.6 || (border && smoothN > k * 0.6)) continue; // the last: a darkened corner of the paper
    for (const j of c.members) out[j] = 1;
  }
  return out;
}

/**
 * Photos of a plate page as a pixel mask, or null when no clear paper is left around them (covers, full-page
 * pictures). A sky can be as light as the paper, but it is printed: its halftone has a fine texture that
 * blank paper does not have. Photos are often slightly turned, so four straight sides are fitted to each.
 */
function platePhotos(px, w, h, nc, pm) {
  const lum = [];
  for (let j = 0; j < pm.W * pm.H; j++) lum.push(54 * pm.map[j * 3] + 183 * pm.map[j * 3 + 1] + 19 * pm.map[j * 3 + 2]);
  const paperY = lum.sort((p, q) => p - q)[Math.floor(lum.length * 0.9)];

  const g = Math.max(4, Math.round(Math.max(w, h) / 280)), W = Math.floor(w / g), H = Math.floor(h / g);
  const mean = new Float32Array(W * H), tex = new Float32Array(W * H);
  const Y = new Int32Array(w * h);
  for (let k = 0, i = 0; k < w * h; k++, i += nc) Y[k] = 54 * px[i] + 183 * px[i + 1] + 19 * px[i + 2];
  for (let by = 0; by < H; by++) for (let bx = 0; bx < W; bx++) {
    let sum = 0, t = 0;
    for (let y = by * g; y < by * g + g; y++) for (let x = bx * g; x < bx * g + g; x++) {
      const k = y * w + x;
      sum += Y[k];
      if (x > 1 && y > 1 && x < w - 2 && y < h - 2) t += Math.abs(4 * Y[k] - Y[k - 2] - Y[k + 2] - Y[k - 2 * w] - Y[k + 2 * w]);
    }
    mean[by * W + bx] = sum / (g * g); tex[by * W + bx] = t / (g * g * 1024);
  }
  const calm = Math.max(1.6, 2.5 * tex.slice().sort()[Math.floor(W * H * 0.1)]);
  const printed = new Uint8Array(W * H);
  for (let j = 0; j < W * H; j++) printed[j] = mean[j] < paperY * 0.84 || tex[j] > calm ? 1 : 0;
  // text is no photo: blocks with ink and with plenty of blank paper between the strokes
  const tB = Math.max(16, Math.round(Math.max(w, h) / 80)), tW = Math.ceil(w / tB), tH = Math.ceil(h / tB), texty = new Uint8Array(tW * tH);
  for (let by = 0; by < tH; by++) for (let bx = 0; bx < tW; bx++) {
    const hist = new Uint32Array(256); let n = 0;
    for (let y = by * tB; y < Math.min(h, (by + 1) * tB); y += 2) for (let x = bx * tB; x < Math.min(w, (bx + 1) * tB); x += 2) { hist[Y[y * w + x] >> 8]++; n++; }
    let acc = 0, bright = 255; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.08) { bright = v; break; } }
    let ink = 0, ground = 0; for (let v = 0; v < bright * 0.6; v++) ink += hist[v]; for (let v = Math.floor(bright * 0.88); v < 256; v++) ground += hist[v];
    texty[by * tW + bx] = bright * 256 > paperY * 0.85 && ink > n * 0.03 && ink < n * 0.5 && ground > n * 0.3 ? 1 : 0;
  }
  // (a line can fall between two blocks: blank paper next to text counts as text)
  const bare = new Uint8Array(tW * tH); for (let by = 0; by < tH; by++) for (let bx = 0; bx < tW; bx++) { let n = 0, light = 0; for (let y = by * tB; y < Math.min(h, (by + 1) * tB); y += 3) for (let x = bx * tB; x < Math.min(w, (bx + 1) * tB); x += 3) { n++; if (Y[y * w + x] > paperY * 0.8) light++; } bare[by * tW + bx] = light > n * 0.5 ? 1 : 0; }
  const near = I.morph(texty, tW, tH, 1, "max"), both = texty.map((v, j) => (v || (near[j] && bare[j]) ? 1 : 0));
  const isText = I.morph(I.morph(both, tW, tH, 1, "min"), tW, tH, 1, "max"); // lines of text, not the edge of a photo
  for (let j = 0; j < W * H; j++) if (isText[Math.min(tH - 1, Math.floor((((j / W) | 0) + 0.5) * g / tB)) * tW + Math.min(tW - 1, Math.floor(((j % W) + 0.5) * g / tB))]) printed[j] = 0;
  const joined = I.morph(I.morph(printed, W, H, 2, "max"), W, H, 2, "min");
  // captions, stamps, scratches and the dark edge of the scan are thin: without them the photos come apart
  const tight = I.morph(I.morph(printed, W, H, 1, "max"), W, H, 1, "min");
  const solid = I.morph(I.morph(tight, W, H, 3, "min"), W, H, 3, "max");
  const sum = new Int32Array((W + 1) * (H + 1)); // printed cells above and left of a point
  for (let y = 0; y < H; y++) for (let x = 0, row = 0; x < W; x++) { row += joined[y * W + x]; sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1] + row; }
  const fill = (q) => (sum[(q.y1 + 1) * (W + 1) + q.x1 + 1] - sum[q.y0 * (W + 1) + q.x1 + 1] - sum[(q.y1 + 1) * (W + 1) + q.x0] + sum[q.y0 * (W + 1) + q.x0]) / ((q.x1 - q.x0 + 1) * (q.y1 - q.y0 + 1));
  // share of printed cells in four rows (or columns) of a rectangle; the scan often has a dark border
  const cover = (v, step, from, to, vertical) => {
    let n = 0, all = 0;
    const a = Math.max(from, 4), b = Math.min(to, (vertical ? H : W) - 5), last = vertical ? W : H;
    for (let s = 0; s < 4; s++) for (let k = a, u = v + s * step; k <= b && u >= 0 && u < last; k++, all++) n += printed[vertical ? k * W + u : u * W + k];
    return all ? n / all : 0;
  };
  const lane = (q) => { // where blank paper runs right through it
    for (const vertical of [false, true]) {
      const [a, b, from, to] = vertical ? [q.x0, q.x1, q.y0, q.y1] : [q.y0, q.y1, q.x0, q.x1];
      for (let v = a + 4; v <= b - 7; v++) if (cover(v, 1, from, to, vertical) < 0.02) return { vertical, v };
    }
    return null;
  };
  const parts = components(solid, W, H);
  // photos joined by the dark border of the scan
  for (let i = 0; i < parts.length; i++) {
    const cut = parts[i].members.length > 60 && lane(parts[i]);
    if (!cut) continue;
    const half = [[], []];
    for (const j of parts[i].members) half[(cut.vertical ? j % W : (j / W) | 0) < cut.v + 2 ? 0 : 1].push(j);
    const boxed = half.filter((m) => m.length).map((members) => {
      const q = { members, x0: W, y0: H, x1: 0, y1: 0 };
      for (const j of members) { const x = j % W, y = (j / W) | 0; q.x0 = Math.min(q.x0, x); q.x1 = Math.max(q.x1, x); q.y0 = Math.min(q.y0, y); q.y1 = Math.max(q.y1, y); }
      return q;
    });
    if (boxed.length < 2) continue;
    parts.splice(i--, 1, ...boxed);
  }
  // white areas can cut a photo into pieces: neighbours that fill a common rectangle belong together
  for (let again = true; again;) {
    again = false;
    for (let i = 0; i < parts.length && !again; i++) for (let k = i + 1; k < parts.length; k++) {
      const p = parts[i], q = parts[k];
      if (Math.max(p.x0, q.x0) - Math.min(p.x1, q.x1) > 8 || Math.max(p.y0, q.y0) - Math.min(p.y1, q.y1) > 8) continue;
      const u = { x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0), x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1) };
      if (fill(u) < 0.72 || lane(u)) continue;
      for (const j of q.members) p.members.push(j);
      Object.assign(p, u);
      parts.splice(k, 1);
      again = true;
      break;
    }
  }

  const out = new Uint8Array(w * h);
  let area = 0;
  for (const c of parts) {
    const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1;
    if (cw < W * 0.08 || ch < H * 0.06 || c.members.length < W * H * 0.008 || c.members.length < cw * ch * 0.2) continue;
    // No straight edge there: a pale sky or a white wall. Its few printed dots, or the frame line, lead to
    // the real edge; the paper outside has none.
    let weak = 0;
    const edge = (vertical, far) => {
      const line = side(c, W, vertical, far);
      if (line) return line;
      weak++;
      const [from, to, last] = vertical ? [c.y0, c.y1, W - 1] : [c.x0, c.x1, H - 1], step = far ? 1 : -1;
      let v = vertical ? (far ? c.x1 : c.x0) : far ? c.y1 : c.y0;
      // a stamp on the paper that touches the photo: the edge is where the print suddenly fills the whole width
      const row = (u) => { let n = 0; for (let k = from; k <= to; k++) n += printed[vertical ? k * W + u : u * W + k]; return n / (to - from + 1); };
      for (let s = 2, u = v - 2 * step; s < (vertical ? cw : ch) * 0.25; s++, u -= step) if (row(u) >= 0.7 && row(u + step) < 0.4 && row(u + 2 * step) < 0.4) return () => u;
      while (v + step >= 0 && v + step <= last && cover(v + step, step, from, to, vertical) >= 0.02) v += step;
      return () => v;
    };
    const top = edge(false, false), bottom = edge(false, true), left = edge(true, false), right = edge(true, true);
    if (weak > 1 && cw * ch < W * H * 0.06 && c.members.length < cw * ch * 0.65) continue; // a library stamp
    const along = (line, a, b, least) => Math[least ? "min" : "max"](line(a), line(b));
    const x0 = Math.max(0, Math.floor((along(left, c.y0, c.y1, true) - 1) * g)), x1 = Math.min(w, Math.ceil((along(right, c.y0, c.y1) + 3) * g));
    const y0 = Math.max(0, Math.floor((along(top, c.x0, c.x1, true) - 1) * g)), y1 = Math.min(h, Math.ceil((along(bottom, c.x0, c.x1) + 3) * g));
    // the grid leaves out the last pixels of the page
    const X = (x) => (x + g >= W * g ? W - 0.5 : x / g), V = (y) => (y + g >= H * g ? H - 0.5 : y / g);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const u = X(x), v = V(y);
      if (v < top(u) || v > bottom(u) + 1 || u < left(v) || u > right(v) + 1 || out[y * w + x]) continue;
      out[y * w + x] = 1; area++;
    }
  }
  return area > 0 && area < w * h * 0.97 ? out : null;
}

/**
 * One side of a photo as a line (in grid cells): the slope and position on which most of the outermost cells lie.
 * What sticks out, such as a stamp across the edge, or is missing, such as a white sky, has no influence.
 * Returns null when there is no such line.
 */
function side(c, W, vertical, far) {
  const edge = new Map();
  for (const j of c.members) {
    const x = j % W, y = (j / W) | 0, k = vertical ? y : x, v = vertical ? x : y, e = edge.get(k);
    if (e === undefined || (far ? v > e : v < e)) edge.set(k, v);
  }
  const pts = [...edge];
  let best = -1, slope = 0, pos = 0;
  for (let s = -12; s <= 12; s++) {
    const m = s / 200, count = new Map();
    for (const [k, v] of pts) { const p = Math.round(v - m * k); count.set(p, (count.get(p) ?? 0) + 1); }
    for (const [p, n] of count) {
      const near = n + (count.get(p - 1) ?? 0) * 0.6 + (count.get(p + 1) ?? 0) * 0.6 - Math.abs(s) * 0.002 * pts.length;
      if (near > best) { best = near; slope = m; pos = p; }
    }
  }
  return best < pts.length * 0.5 ? null : (k) => pos + slope * k;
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
