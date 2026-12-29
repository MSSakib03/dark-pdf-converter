// PDF content-stream lexer. Operates on a binary-safe "latin1" string.
// Produces a flat list of instructions: { op, operands: [{type, raw, value}] }.
// Operand `raw` is preserved byte-for-byte so untouched instructions serialize identically.

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

export function bytesToLatin1(u8) {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return s;
}
export function latin1ToBytes(s) {
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 0xff;
  return u8;
}

/** "/Fm#201" -> "Fm 1": names may escape any byte as #xx (PDF 1.2+). */
const decodeName = (s) => (s.includes("#") ? s.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : s);

export function tokenize(src) {
  const n = src.length;
  let i = 0;
  const code = (k) => src.charCodeAt(k);

  function skipWs() {
    while (i < n) {
      const c = code(i);
      if (WS.has(c)) i++;
      else if (c === 0x25) { while (i < n && code(i) !== 0x0a && code(i) !== 0x0d) i++; }
      else break;
    }
  }
  function readRegular() {
    const s = i;
    while (i < n && !WS.has(code(i)) && !DELIM.has(code(i))) i++;
    return src.slice(s, i);
  }
  function readLiteralString() {
    const s = i; i++; let depth = 1;
    while (i < n && depth > 0) {
      const c = code(i);
      if (c === 0x5c) i += 2;
      else { if (c === 0x28) depth++; else if (c === 0x29) depth--; i++; }
    }
    return src.slice(s, i);
  }
  function readHexString() { const s = i; while (i < n && code(i) !== 0x3e) i++; i++; return src.slice(s, i); }

  /** Reads one operand object (or returns null if next token is an operator keyword). */
  function readObject() {
    skipWs();
    if (i >= n) return undefined;
    const c = code(i);
    const start = i;
    if (c === 0x2f) { i++; readRegular(); const raw = src.slice(start, i); return { type: "name", raw, value: decodeName(raw.slice(1)) }; }
    if (c === 0x28) { const raw = readLiteralString(); return { type: "string", raw }; }
    if (c === 0x3c && code(i + 1) === 0x3c) { // dictionary
      i += 2; const items = [];
      for (;;) {
        skipWs();
        if (i >= n) break; // unterminated dictionary (damaged stream)
        if (code(i) === 0x3e && code(i + 1) === 0x3e) { i += 2; break; }
        const o = readObject();
        if (o === undefined) break;
        if (o === null) { if (!readRegular()) i++; continue; }
        items.push(o);
      }
      return { type: "dict", raw: src.slice(start, i), items };
    }
    if (c === 0x3c) { const raw = readHexString(); return { type: "string", raw }; }
    if (c === 0x5b) { // array
      i++; const items = [];
      for (;;) { skipWs(); if (i >= n) break; if (code(i) === 0x5d) { i++; break; } const o = readObject(); if (o === undefined) break; if (o === null) { readRegular(); continue; } items.push(o); }
      return { type: "array", raw: src.slice(start, i), items };
    }
    if (c === 0x29 || c === 0x3e || c === 0x5d || c === 0x7b || c === 0x7d) { i++; return { type: "junk", raw: src.slice(start, i) }; }
    const word = readRegular();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return { type: "number", raw: word, value: parseFloat(word) };
    // malformed numbers of real-world producers ("--5", "12-34", "-", "1e-5"): no operator starts like
    // this, and read as one it would swallow the operands collected so far
    if (/^[+\-.\d]/.test(word)) return { type: "number", raw: word, value: parseFloat(word.replace(/^[+-]+(?=[+-])/, "")) || 0 };
    if (word === "true" || word === "false") return { type: "bool", raw: word, value: word === "true" };
    if (word === "null") return { type: "null", raw: word };
    i = start; return null; // operator
  }

  const out = [];
  let operands = [];
  for (;;) {
    const o = readObject();
    if (o === undefined) break;
    if (o !== null) { operands.push(o); continue; }
    const op = readRegular();
    if (!op) { i++; continue; }
    if (op === "BI") {
      // inline image: dictionary pairs until ID, then binary data until EI
      const dictStart = i;
      for (;;) { skipWs(); const save = i; const w = readRegular(); if (w === "ID") break; i = save; const x = readObject(); if (x === undefined) break; if (x === null) readRegular(); }
      const dictRaw = src.slice(dictStart, i - 2);
      // one whitespace byte after ID (CR LF counts as one end-of-line marker)
      i += code(i) === 0x0d && code(i + 1) === 0x0a ? 2 : 1;
      const dataStart = i;
      const j = inlineEnd(src, dictRaw, dataStart);
      out.push({ op: "BI", operands: [], inline: { dictRaw, data: src.slice(dataStart, j) } });
      i = Math.min(n, j + 2);
      operands = [];
      continue;
    }
    out.push({ op, operands });
    operands = [];
  }
  return out;
}

/**
 * Where the data of an inline image ends (at its EI). Unfiltered data has a known length. Otherwise EI has to be
 * followed by white space and by plain text; before it there is white space, too, which some programs leave out.
 */
function inlineEnd(src, dict, start) {
  const n = src.length, get = (a, b) => new RegExp(`/(?:${a}|${b})\\s*(/?[\\w.]+)`).exec(dict)?.[1];
  const ends = (j) => src.startsWith("EI", j) && (j + 2 >= n || WS.has(src.charCodeAt(j + 2)));
  if (!/\/(?:F|Filter)\b/.test(dict)) {
    const w = Number(get("W", "Width")), h = Number(get("H", "Height")), mask = get("IM", "ImageMask") === "true", bpc = mask ? 1 : Number(get("BPC", "BitsPerComponent")), cs = get("CS", "ColorSpace");
    const comps = mask || /^\/(?:G|DeviceGray|CalGray)$/.test(cs) || /\/(?:CS|ColorSpace)\s*\[\s*\/(?:I|Indexed)\b/.test(dict) ? 1 : /^\/(?:RGB|DeviceRGB)$/.test(cs) ? 3 : /^\/(?:CMYK|DeviceCMYK)$/.test(cs) ? 4 : 0;
    if (w > 0 && h > 0 && bpc > 0 && comps) {
      let j = start + Math.ceil((w * comps * bpc) / 8) * h;
      while (j < n && WS.has(src.charCodeAt(j)) && !ends(j)) j++;
      if (ends(j)) return j;
    }
  }
  let loose = -1; // the first EI that follows the data directly, with an operator after it
  for (let j = start; ; j += 2) {
    j = src.indexOf("EI", j);
    if (j < 0) return loose < 0 ? n : loose;
    if (!ends(j) || /[^\t\n\f\r\x20-\x7e]/.test(src.slice(j + 2, j + 12))) continue; // "EI" can also occur inside the data
    const before = src.charCodeAt(j - 1);
    if (WS.has(before) || before === 0x3e) return loose < 0 ? j : loose;
    if (loose < 0 && /^\s+(?:$|(?:[-+.\d]+\s+|\/[!-~]+\s+)*(?:q|Q|cm|BT|ET|Do|EMC|BMC|BDC|BI|gs|g|rg|k|G|RG|K|cs|CS|re|m|w|W|n|sh)(?:\s|$))/.test(src.slice(j + 2, j + 200))) loose = j;
  }
}

const fmt = (v) => {
  if (Math.abs(v) < 1e-6) return "0";
  const s = v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
};
export const num = (v) => ({ type: "number", raw: fmt(v), value: v });

export function serialize(instrs) {
  const parts = [];
  for (const ins of instrs) {
    if (ins.op === "BI") { parts.push("BI " + ins.inline.dictRaw.trim() + " ID " + ins.inline.data + " EI"); continue; }
    if (ins.operands.length) parts.push(ins.operands.map((o) => o.raw).join(" ") + " " + ins.op);
    else parts.push(ins.op);
  }
  return parts.join("\n");
}
