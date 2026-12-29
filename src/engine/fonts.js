// Widths of drawn text, so the position of every string on a line is known (a string that follows
// another one without a positioning operator starts where the previous one ended).

/** Bytes of a string token as written in a content stream: "(a\)b)" or "<6162>". */
export function stringBytes(raw) {
  const out = [];
  if (raw[0] === "<") {
    const h = raw.replace(/[^0-9A-Fa-f]/g, "");
    for (let i = 0; i < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2).padEnd(2, "0"), 16));
    return out;
  }
  const ESC = { n: 10, r: 13, t: 9, b: 8, f: 12 };
  for (let i = 1; i < raw.length - 1; i++) {
    const c = raw[i];
    if (c !== "\\") { out.push(raw.charCodeAt(i) & 0xff); continue; }
    const e = raw[++i];
    if (e >= "0" && e <= "7") { const m = /^[0-7]{1,3}/.exec(raw.slice(i, i + 3))[0]; out.push(parseInt(m, 8) & 0xff); i += m.length - 1; }
    else if (e === "\r") { if (raw[i + 1] === "\n") i++; }
    else if (e !== "\n") out.push(ESC[e] ?? raw.charCodeAt(i) & 0xff);
  }
  return out;
}

/**
 * @returns {{ bytes: 1|2, width: (code: number) => number, vertical?: boolean }} widths in text-space units per
 * font size. vertical: the letters run downwards, and the widths are the (negative) steps to the next one.
 */
export function fontMetrics(font, standardWidth) {
  const number = (o, d) => (o.isNumber() ? o.asNumber() : d);
  const sub = font.get("Subtype").isName() ? font.get("Subtype").asName() : "";
  if (sub === "Type0") {
    const df = font.get("DescendantFonts").get(0), dw = number(df.get("DW"), 1000), W = df.get("W"), widths = new Map();
    if (W.isArray()) for (let i = 0; i < W.length;) { // "c [w1 w2]" or "first last w"
      const c = number(W.get(i), 0), next = W.get(i + 1);
      if (next.isArray()) { for (let k = 0; k < next.length; k++) widths.set(c + k, number(next.get(k), dw)); i += 2; }
      else { const w = number(W.get(i + 2), dw), last = Math.min(number(next, c), c + 65535); if (last - c < 5000) for (let k = c; k <= last; k++) widths.set(k, w); i += 3; }
    }
    const enc = font.get("Encoding");
    if (enc.isName() ? /-V$/.test(enc.asName()) : enc.isStream() && number(enc.get("WMode"), 0) === 1) {
      const d2 = df.get("DW2"), step = d2.isArray() && d2.length > 1 ? number(d2.get(1), -1000) : -1000, W2 = df.get("W2"), steps = new Map();
      if (W2.isArray()) for (let i = 0; i < W2.length;) { // "c [w x y ...]" or "first last w x y"
        const c = number(W2.get(i), 0), next = W2.get(i + 1);
        if (next.isArray()) { for (let k = 0; 3 * k < next.length; k++) steps.set(c + k, number(next.get(3 * k), step)); i += 2; }
        else { const last = Math.min(number(next, c), c + 5000); for (let k = c; k <= last; k++) steps.set(k, number(W2.get(i + 2), step)); i += 5; }
      }
      return { bytes: 2, vertical: true, width: (code) => (steps.get(code) ?? step) / 1000 };
    }
    return { bytes: 2, width: (code) => (widths.get(code) ?? dw) / 1000 };
  }
  const first = number(font.get("FirstChar"), 0), arr = font.get("Widths");
  const unit = sub === "Type3" && font.get("FontMatrix").isArray() ? Math.abs(number(font.get("FontMatrix").get(0), 0.001)) : 0.001;
  if (arr.isArray() && arr.length) {
    const widths = Array.from({ length: arr.length }, (_, i) => number(arr.get(i), 0));
    const missing = font.get("FontDescriptor").isDictionary() ? number(font.get("FontDescriptor").get("MissingWidth"), 0) : 0;
    return { bytes: 1, width: (code) => (widths[code - first] ?? missing) * unit };
  }
  const name = font.get("BaseFont").isName() ? font.get("BaseFont").asName() : "";
  return { bytes: 1, width: (code) => standardWidth?.(name, code) ?? 0.5 };
}
