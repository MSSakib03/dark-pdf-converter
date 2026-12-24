// PDF functions (types 0, 2, 3 and 4) evaluated in JS. Used for the tint transforms of Separation and
// DeviceN colour spaces, so a spot colour is mapped from its real colour instead of a grey guess.

import { bytesToLatin1 } from "./tokenizer.js";

const clamp = (x, a, b) => Math.min(Math.max(x, Math.min(a, b)), Math.max(a, b));
const numbers = (o) => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i).asNumber()) : null);
const lerp = (x, x0, x1, y0, y1) => (x1 === x0 ? y0 : y0 + ((x - x0) * (y1 - y0)) / (x1 - x0));

/** @returns {((x: number[]) => number[]) | null} null when the function is missing or not supported */
export function makeFunction(f, depth = 0) {
  if (!f || f.isNull() || depth > 8) return null;
  if (f.isArray()) { // one 1-output function per component
    const fs = Array.from({ length: f.length }, (_, i) => makeFunction(f.get(i), depth + 1));
    return fs.length && fs.every(Boolean) ? (x) => fs.map((g) => g(x)[0]) : null;
  }
  if (!f.isDictionary()) return null;
  const domain = numbers(f.get("Domain")) ?? [0, 1], range = numbers(f.get("Range"));
  const type = f.get("FunctionType").asNumber();
  const body = type === 0 ? sampled(f, domain, range) : type === 2 ? exponential(f) : type === 3 ? stitching(f, domain, depth) : type === 4 ? calculator(f) : null;
  if (!body) return null;
  return (x) => {
    const y = body(x.map((v, i) => (2 * i + 1 < domain.length ? clamp(v, domain[2 * i], domain[2 * i + 1]) : v)));
    return range ? y.map((v, i) => (2 * i + 1 < range.length ? clamp(v, range[2 * i], range[2 * i + 1]) : v)) : y;
  };
}

function exponential(f) {
  const c0 = numbers(f.get("C0")) ?? [0], c1 = numbers(f.get("C1")) ?? [1], n = f.get("N").asNumber();
  return ([x]) => { const t = n === 1 ? x : x ** n; return c0.map((v, i) => v + t * (c1[i] - v)); };
}

function stitching(f, [d0, d1], depth) {
  const list = f.get("Functions");
  if (!list.isArray() || !list.length) return null;
  const fs = Array.from({ length: list.length }, (_, i) => makeFunction(list.get(i), depth + 1));
  const bounds = numbers(f.get("Bounds")) ?? [], enc = numbers(f.get("Encode")) ?? [];
  if (!fs.every(Boolean)) return null;
  return ([x]) => {
    let k = 0;
    while (k < bounds.length && k < fs.length - 1 && x >= bounds[k]) k++;
    return fs[k]([lerp(x, k ? bounds[k - 1] : d0, k < bounds.length ? bounds[k] : d1, enc[2 * k] ?? 0, enc[2 * k + 1] ?? 1)]);
  };
}

function sampled(f, domain, range) {
  const size = numbers(f.get("Size")), bits = f.get("BitsPerSample").asNumber();
  if (!f.isStream() || !size || !range || !bits || size.length > 4 || size.some((s) => s < 1)) return null;
  const buf = f.readStream(), data = buf.asUint8Array().slice();
  buf.destroy();
  const m = size.length, n = range.length / 2, max = 2 ** bits - 1;
  const enc = numbers(f.get("Encode")) ?? size.flatMap((s) => [0, s - 1]);
  const dec = numbers(f.get("Decode")) ?? range;
  const sample = (index) => {
    let v = 0;
    for (let b = index * bits, left = bits; left > 0;) { // most significant bit first
      const take = Math.min(left, 8 - (b & 7));
      v = v * 2 ** take + (((data[b >> 3] ?? 0) >> (8 - (b & 7) - take)) & (2 ** take - 1));
      b += take; left -= take;
    }
    return v;
  };
  return (x) => {
    const e = size.map((s, i) => clamp(lerp(x[i] ?? 0, domain[2 * i], domain[2 * i + 1], enc[2 * i], enc[2 * i + 1]), 0, s - 1));
    const out = new Array(n).fill(0);
    for (let corner = 0; corner < 1 << m; corner++) { // multilinear interpolation
      let w = 1, idx = 0, step = 1;
      for (let i = 0; i < m; i++) {
        const lo = Math.min(Math.floor(e[i]), Math.max(0, size[i] - 2)), t = e[i] - lo, up = (corner >> i) & 1;
        w *= up ? t : 1 - t;
        idx += Math.min(size[i] - 1, lo + up) * step;
        step *= size[i];
      }
      if (w > 0) for (let j = 0; j < n; j++) out[j] += w * sample(idx * n + j);
    }
    return out.map((v, j) => lerp(v, 0, max, dec[2 * j], dec[2 * j + 1]));
  };
}

const deg = 180 / Math.PI;
const binary = {
  add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b, div: (a, b) => (b ? a / b : 0), idiv: (a, b) => (b ? Math.trunc(a / b) : 0), mod: (a, b) => (b ? a % b : 0),
  exp: (a, b) => a ** b, atan: (a, b) => (Math.atan2(a, b) * deg + 360) % 360,
  eq: (a, b) => a === b, ne: (a, b) => a !== b, gt: (a, b) => a > b, ge: (a, b) => a >= b, lt: (a, b) => a < b, le: (a, b) => a <= b,
  and: (a, b) => (typeof a === "boolean" ? a && b : a & b), or: (a, b) => (typeof a === "boolean" ? a || b : a | b), xor: (a, b) => (typeof a === "boolean" ? a !== b : a ^ b),
  bitshift: (a, b) => (b >= 0 ? a << b : a >> -b),
};
const unary = {
  neg: (a) => -a, abs: Math.abs, ceiling: Math.ceil, floor: Math.floor, round: Math.round, truncate: Math.trunc, sqrt: (a) => Math.sqrt(Math.max(0, a)),
  sin: (a) => Math.sin(a / deg), cos: (a) => Math.cos(a / deg), ln: Math.log, log: Math.log10, cvi: Math.trunc, cvr: (a) => a, not: (a) => (typeof a === "boolean" ? !a : ~a),
};
const STACK_OPS = new Set(["pop", "exch", "dup", "copy", "index", "roll", "if", "ifelse", "true", "false"]);

function calculator(f) {
  if (!f.isStream()) return null;
  const buf = f.readStream(), src = bytesToLatin1(buf.asUint8Array());
  buf.destroy();
  const words = src.replace(/%[^\r\n]*/g, " ").match(/[{}]|[^\s{}]+/g) ?? [];
  let i = 0;
  const block = () => {
    const out = [];
    while (i < words.length) {
      const w = words[i++];
      if (w === "}") return out;
      if (w === "{") out.push(block());
      else if (/^[+-]?[\d.]/.test(w)) out.push(parseFloat(w));
      else if (binary[w] || unary[w] || STACK_OPS.has(w)) out.push(w);
      else throw new Error("unknown operator " + w);
    }
    return out;
  };
  let prog;
  try { if (words[i++] !== "{") return null; prog = block(); } catch { return null; }
  const run = (code, s) => {
    for (const c of code) {
      if (typeof c !== "string") s.push(c); // number or { block }
      else if (binary[c]) { const b = s.pop(), a = s.pop(); s.push(binary[c](a, b)); }
      else if (unary[c]) s.push(unary[c](s.pop()));
      else if (c === "true" || c === "false") s.push(c === "true");
      else if (c === "pop") s.pop();
      else if (c === "dup") s.push(s[s.length - 1]);
      else if (c === "exch") { const b = s.pop(), a = s.pop(); s.push(b, a); }
      else if (c === "copy") { const n = s.pop(); if (n > 0) s.push(...s.slice(-n)); }
      else if (c === "index") { const n = s.pop(); s.push(s[s.length - 1 - n]); }
      else if (c === "roll") { const j = s.pop(), n = s.pop(); if (n > 0) { const top = s.splice(-n), k = ((j % n) + n) % n; s.push(...top.slice(n - k), ...top.slice(0, n - k)); } }
      else if (c === "if") { const a = s.pop(); if (s.pop()) run(a, s); }
      else { const b = s.pop(), a = s.pop(); run(s.pop() ? a : b, s); }
    }
    return s;
  };
  return (x) => run(prog, [...x]).map(Number);
}
