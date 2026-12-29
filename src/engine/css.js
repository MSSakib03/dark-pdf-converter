// Colours in style sheets and web pages.

import { contrast, createMapper, hexToRgb, oklchToRgb, rgbToHex, rgbToOklab } from "./color.js";

// every CSS colour name, and the system colours that stand for "paper" and "ink"
const NAMED = Object.fromEntries("aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32".split(",").map((p) => p.split(":")));
Object.assign(NAMED, { window: "ffffff", canvas: "ffffff", field: "ffffff", windowtext: "000000", canvastext: "000000", fieldtext: "000000", text: "000000" });
delete NAMED.text; // too common a word outside colours
const hslToRgb = (h, s, l) => { const a = s * Math.min(l, 1 - l), f = (n) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); }; return [f(0), f(8), f(4)]; };
const COLOR = new RegExp(`#[0-9a-f]{8}\\b|#[0-9a-f]{6}\\b|#[0-9a-f]{3,4}\\b|\\b(?:rgb|hsl)a?\\((?:[^()]|\\([^()]*\\))*\\)|\\b(?:hwb|lab|lch|oklab|oklch)\\((?:[^()]|\\([^()]*\\))*\\)|\\b(?:${Object.keys(NAMED).join("|")})\\b(?![-\\w(])`, "gi");

/** CIE Lab (D50) -> sRGB. */
function labToRgb(L, a, b) {
  const fy = (L + 16) / 116, g = (t) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29)), X = 0.9642 * g(fy + a / 500), Y = g(fy), Z = 0.8249 * g(fy - b / 200);
  return [3.1339 * X - 1.6169 * Y - 0.4906 * Z, -0.9788 * X + 1.9161 * Y + 0.0335 * Z, 0.0719 * X - 0.229 * Y + 1.4052 * Z].map((v) => { v = Math.min(1, Math.max(0, v)); return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055; });
}

/** A CSS colour -> { rgb, a, alpha (its opacity, when that is a variable) }, or null (also when another part is a variable). */
export function cssColor(c) {
  c = c.toLowerCase();
  if (NAMED[c]) return { rgb: hexToRgb("#" + NAMED[c]), a: 1 };
  if (c[0] === "#") {
    const h = c.length <= 5 ? c.slice(1).replace(/./g, "$&$&") : c.slice(1);
    return /^[0-9a-f]{6,8}$/.test(h) ? { rgb: hexToRgb("#" + h.slice(0, 6)), a: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 } : null;
  }
  const faded = /^([^,/]*(?:,[^,/]*){2}|[^,/]*)\s*[,/]\s*(var\([^()]*\))\s*\)$/.exec(c);
  if (faded) { const q = cssColor(faded[1] + ")"); return q && { ...q, alpha: faded[2] }; }
  const fn = /^([a-z]+)\(([^()]*)\)$/.exec(c), v = fn?.[2].match(/none|[\d.+-]+(?:e-?\d+)?(?:%|deg|turn|rad|grad)?/g);
  if (!v || v.length < 3) return null;
  const unit = (x, full) => (x === "none" ? 0 : x.endsWith("%") ? (parseFloat(x) / 100) * full : parseFloat(x)), clamp = (x) => Math.min(1, Math.max(0, x));
  const turn = (x) => (x === "none" ? 0 : parseFloat(x) * (x.endsWith("turn") ? 360 : x.endsWith("grad") ? 0.9 : x.endsWith("rad") ? 180 / Math.PI : 1)), hue = (x) => ((turn(x) % 360) + 360) % 360, rad = (x) => (turn(x) * Math.PI) / 180;
  const a = v[3] === undefined ? 1 : clamp(unit(v[3], 1));
  let rgb;
  switch (fn[1]) {
    case "rgb": case "rgba": rgb = v.slice(0, 3).map((x) => clamp(unit(x, 255) / 255)); break;
    case "hsl": case "hsla": rgb = hslToRgb(hue(v[0]), clamp(unit(v[1], 100) / 100), clamp(unit(v[2], 100) / 100)); break;
    case "hwb": { const w = clamp(unit(v[1], 100) / 100), b = clamp(unit(v[2], 100) / 100), q = w + b > 1 ? w + b : 1; rgb = hslToRgb(hue(v[0]), 1, 0.5).map((x) => x * (1 - (w + b) / q) + w / q); break; }
    case "lab": rgb = labToRgb(unit(v[0], 100), unit(v[1], 125), unit(v[2], 125)); break;
    case "lch": { const C = unit(v[1], 150); rgb = labToRgb(unit(v[0], 100), C * Math.cos(rad(v[2])), C * Math.sin(rad(v[2]))); break; }
    case "oklch": rgb = oklchToRgb(unit(v[0], 1), unit(v[1], 0.4), rad(v[2])); break;
    case "oklab": { const p = unit(v[1], 0.4), q = unit(v[2], 0.4); rgb = oklchToRgb(unit(v[0], 1), Math.hypot(p, q), Math.atan2(q, p)); break; }
    default: return null;
  }
  return { rgb, a };
}

/**
 * Text of a file in the encoding it is in: a byte order mark, then what the file says about itself (HTML, XML, CSS),
 * then UTF-8, and Windows-1252 for what is not valid UTF-8, as browsers do.
 */
export function decodeText(bytes, markup = false) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  const head = bytes.subarray(0, 1024);
  let odd = 0, even = 0; // UTF-16 without a mark: every second byte of Latin text is zero
  head.forEach((b, i) => { if (!b) { if (i & 1) odd++; else even++; } });
  if (odd > head.length * 0.3) return new TextDecoder("utf-16le").decode(bytes);
  if (even > head.length * 0.3) return new TextDecoder("utf-16be").decode(bytes);
  const declared = markup ? /<\?xml\b[^>]*\bencoding\s*=\s*["']([\w.:-]+)|<meta\b[^>]*\bcharset\s*=\s*["']?([\w.:-]+)|^@charset "([\w.:-]+)"/i.exec(new TextDecoder("latin1").decode(head)) : null;
  // a page that could be read as ASCII up to here is not UTF-16, whatever it says
  const label = (declared?.[1] ?? declared?.[2] ?? declared?.[3] ?? "").replace(/^utf-16.*/i, "utf-8");
  if (label) try { return new TextDecoder(label).decode(bytes).replace(/^\uFEFF/, ""); } catch { /* unknown name */ }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, ""); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}
/** The text is written as UTF-8: what it says about its encoding follows. */
const sayUtf8 = (s) => sayUtf8Head(s.slice(0, 20000)) + s.slice(20000);
const sayUtf8Head = (s) => s.replace(/^(\s*<\?xml\b[^>]*\bencoding\s*=\s*["'])[^"']*/i, "$1utf-8").replace(/(<meta\b[^>]*\bcharset\s*=\s*["']?)[\w.:-]+/gi, "$1utf-8").replace(/^@charset "[^"]*"/i, '@charset "utf-8"');

const VOID = new Set("area,base,br,col,embed,hr,img,input,link,meta,param,source,track,wbr".split(","));
const TAG = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?\]\]>|<(script|style|textarea|title)\b(?:"[^"]*"|'[^']*'|[^>"'])*(?:\/>|>[\s\S]*?(?:<\/\1\s*>|$))|<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;

// Elements whose end tag may be left out: what an opening tag closes, up to the element around.
const CLOSES = { td: ["td", "th"], tr: ["tr", "td", "th"], tbody: ["thead", "tbody", "tfoot", "tr", "td", "th"], li: ["li"], dt: ["dt", "dd"], option: ["option"] };
Object.assign(CLOSES, { th: CLOSES.td, thead: CLOSES.tbody, tfoot: CLOSES.tbody, dd: CLOSES.dt });
for (const t of "p,div,table,ul,ol,dl,h1,h2,h3,h4,h5,h6,pre,blockquote,hr,form,section,article,header,footer,nav,aside,main,address,fieldset,figure,details".split(",")) CLOSES[t] = ["p"];
const BOUNDARY = { td: ["table"], th: ["table"], tr: ["table"], tbody: ["table"], thead: ["table"], tfoot: ["table"], li: ["ul", "ol", "menu"], dt: ["dl"], dd: ["dl"], option: ["select"] }, AROUND_P = ["td", "th", "table", "button", "caption", "object", "div", "li", "body", "blockquote", "section", "article"];

/** Recolouring of web pages and style sheets (also used for text files, see text.js). */
export function htmlRecolorer(theme) {
  const mapper = createMapper(theme), bg = rgbToHex(mapper.bg), text = rgbToHex(mapper.text), link = theme.link ?? "#6CA9F5";
  const recolor = (value, map) => value.replace(COLOR, (m) => { const c = cssColor(m); if (!c) return m; const o = map(c.rgb); return c.a < 1 || c.alpha ? `rgba(${o.map((v) => Math.round(v * 255)).join(",")},${c.alpha ?? +c.a.toFixed(3)})` : rgbToHex(o); });
  const asText = (rgb) => (rgbToOklab(rgb)[0] > 0.8 ? rgb : mapper.mapText(rgb));
  /** Text on a box whose new colour is known. */
  const inkOn = (rgb, back) => { const m = rgbToOklab(rgb)[0] > 0.8 ? rgb : mapper.mapText(rgb, back); return contrast(m, back) >= 4.5 ? m : contrast(rgb, back) >= 4.5 ? rgb : mapper.ensureContrast(m, back); };

  /** Text without a colour on a box: { rgb: old, now }. */
  const boxInk = (back) => ({ rgb: [0, 0, 0], now: contrast(mapper.text, back) < 4.5 ? inkOn([0, 0, 0], back) : mapper.text });

  /** Values of the variables of a page, as far as they are plain: to know what stands on what. */
  const vars = new Map(), many = new Set(), tinted = new Set(); // many: those with more than one value, tinted: those that are a colour somewhere
  const isColour = (v) => { COLOR.lastIndex = 0; const yes = !!cssColor(v) || TRIPLE.test(v) || v.startsWith("var(") || COLOR.test(v); COLOR.lastIndex = 0; return yes; };
  const collect = (src) => {
    for (const m of src.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) {
      const v = m[2].trim();
      if (!tinted.has(m[1]) && isColour(v)) tinted.add(m[1]);
      if (!vars.has(m[1])) { vars.set(m[1], v); values.clear(); } else if (vars.get(m[1]) !== v) many.add(m[1]);
    }
  };
  /** Whether a value is the same everywhere on the page. */
  const sure = (value, depth = 0) => depth < 8 && [...value.matchAll(/var\(\s*(--[\w-]+)/g)].every((m) => vars.has(m[1]) && !many.has(m[1]) && sure(vars.get(m[1]), depth + 1));
  const values = new Map(); // of the variables, worked out once; undefined while one is being worked out
  const known = (value, depth = 0) => (depth > 8 ? value : value.replace(/var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/g, (m, name, other) => { 
    if (!values.has(name) && vars.has(name)) { values.set(name, undefined); values.set(name, known(vars.get(name).trim(), depth + 1)); }
    const v = values.get(name) ?? (vars.has(name) ? undefined : other);
    return v === undefined ? m : vars.has(name) ? v : known(v.trim(), depth + 1);
  }));
  /** The new colour of a box, null when it has none, is see-through or is a picture. */
  const boxColor = (value) => {
    const c = (known(value).replace(/url\([^)]*\)/gi, "").match(COLOR) ?? []).map(cssColor).filter((x) => x && x.a >= 0.6);
    if (!c.length) return null;
    const list = c.map((x) => mapper.mapSurface(x.rgb)); // a gradient counts as the mean of its colours
    return /gradient\(/i.test(value) ? [0, 1, 2].map((i) => list.reduce((s, x) => s + x[i], 0) / list.length) : list[list.length - 1];
  };

  // When some bright box got dark text, a dark box inside it needs light text of its own (see page()).
  let darkText = false, lightToo = false;

  // Rules of the style sheets, for the text of an element on a bright box that another rule gives: that needs a colour
  // of its own (see tags()). shared: rules of the sheets of an e-book, by file name.
  const shared = [];
  let rules = [], byKey = new Map(), found = new Map();
  const SIMPLE = /^([a-z][\w-]*|\*)?((?:[.#][\w-]+)*)$/i;
  /** "td.a > p" -> { parts: [{tag, id, classes, child}], maybe, weight }, null when it does not count (":hover"). maybe: only some of the elements. */
  const selector = (q) => {
    q = q.trim().replace(/:(?:link|any-link)\b/gi, "");
    if (!q || q.length > 200 || /::|:(?!nth-|first-|last-|only-|not\(|is\(|where\(|root|empty|has\()/i.test(q)) return null;
    let maybe = false, child = false, weight = 0;
    const parts = [], plain = q.replace(/:[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?|\[[^\]]*\]/g, () => { maybe = true; return ""; });
    for (const token of plain.replace(/\s*([>+~])\s*/g, " $1 ").trim().split(/\s+/)) {
      if (token === ">") { child = true; continue; }
      if (token === "+" || token === "~") { maybe = true; parts.pop(); continue; } // the element before counts for nothing here
      const m = SIMPLE.exec(token || "*");
      if (!m) return null;
      const names = m[2].match(/[.#][\w-]+/g) ?? [], id = names.find((n) => n[0] === "#")?.slice(1) ?? null, classes = names.filter((n) => n[0] === ".").map((n) => n.slice(1)), tag = m[1] && m[1] !== "*" ? m[1].toLowerCase() : null;
      weight += (id ? 10000 : 0) + classes.length * 100 + (tag ? 1 : 0);
      parts.push({ tag, id, classes, child }); child = false;
    }
    return parts.length ? { parts, maybe, weight } : null;
  };
  function readRules(src, out, maybe = false) {
    src = src.replace(/<!--|-->/g, "");
    let i = 0;
    while (i < src.length) {
      const open = src.indexOf("{", i);
      if (open < 0) return;
      let depth = 1, k = open + 1;
      for (; k < src.length && depth; k++) { const c = src[k]; if (c === "{") depth++; else if (c === "}") depth--; else if (c === '"' || c === "'") { const e = src.indexOf(c, k + 1); if (e > 0 && !src.slice(k, e).includes("\n")) k = e; } }
      const prelude = src.slice(i, open).replace(/^[\s\S]*;/, "").trim(), body = src.slice(open + 1, k - 1);
      i = k;
      if (prelude[0] === "@") { if (/^@(?:media|supports|layer|container)\b/i.test(prelude) && !/\bprint\b|prefers-color-scheme:\s*dark/i.test(prelude)) readRules(body, out, maybe || !/^@layer|^@media\s+(?:all|screen)$/i.test(prelude)); continue; }
      const last = (name) => [...body.matchAll(new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;{}]+)`, "gi"))].at(-1)?.[1].trim();
      const color = last("color"), box = last("background(?:-color)?");
      if (color === undefined && box === undefined) continue;
      const strong = /!\s*important/i, value = (v) => v?.replace(strong, "").trim();
      const rule = { color: value(color), box: value(box), strongText: strong.test(color ?? ""), strongBox: strong.test(box ?? "") };
      for (const q of prelude.split(",")) { const sel = selector(q); if (sel) out.push({ ...sel, maybe: sel.maybe || maybe, rule }); }
    }
  }
  const useRules = (list) => {
    rules = list; byKey = new Map(); found = new Map();
    rules.forEach((r, order) => { const l = r.parts.at(-1), key = l.id ? "#" + l.id : l.classes.length ? "." + l.classes[0] : l.tag ?? "*"; r.order = order; if (!byKey.has(key)) byKey.set(key, []); byKey.get(key).push(r); });
  };
  const fits = (part, el) => (!part.tag || part.tag === el.tag) && (!part.id || part.id === el.id) && part.classes.every((c) => el.classes.includes(c));
  const under = (parts, k, open, n) => { // parts[k] is fitted; the ones before it have to be around, from open[n - 1] up
    if (!k) return true;
    for (let i = n - 1; i >= 0; i--) { if (fits(parts[k - 1], open[i]) && under(parts, k - 1, open, i)) return true; if (parts[k].child) return false; }
    return false;
  };
  /** The rules that give an element its text colour and its box: { text, box, unsure (the box depends on more) }. */
  function look(el, open) {
    const key = `${el.tag}#${el.id}.${el.classes.join(".")}`;
    if (!found.has(key)) found.set(key, ["#" + el.id, ...el.classes.map((c) => "." + c), el.tag, "*"].flatMap((k) => byKey.get(k) ?? []).filter((r) => fits(r.parts.at(-1), el)));
    let text = null, box = null, unsure = false;
    const over = (a, b, strong) => !b || (a.rule[strong] !== b.rule[strong] ? a.rule[strong] : a.weight !== b.weight ? a.weight > b.weight : a.order >= b.order);
    for (const r of found.get(key)) {
      if (!under(r.parts, r.parts.length - 1, open, open.length)) continue;
      if (r.maybe) { if (r.rule.box !== undefined) unsure = true; continue; }
      if (r.rule.color !== undefined && over(r, text, "strongText")) text = r;
      if (r.rule.box !== undefined && over(r, box, "strongBox")) box = r;
    }
    return { text, box, unsure };
  }
  // A variable may be used for text and for boxes, which need different colours: each one with a colour gets two
  // more versions, and a property takes the one for its role. "255, 0, 0" is for rgb(var(--x)).
  const ROLE = { text: "-dkt", box: "-dks", paint: "" };
  const TRIPLE = /^\d+(?:\s*,\s*|\s+)\d+(?:\s*,\s*|\s+)\d+$/;
  /** Parts of a value that are no colours: url(...), and quoted text. */
  const HELD = /(url\((?:"[^"]*"|'[^']*'|[^)"'])*\)|"[^"]*"|'[^']*')/i;
  const mapValue = (value, map, role) => value.split(HELD).map((v, i) => (i % 2 ? v : varCalls(recolor(v, map), role))).join("");
  /** "var(--x)" -> the version of the variable for this role, with the plain one as a fallback. */
  function varCalls(value, role) {
    if (!ROLE[role] || !value.includes("var(")) return value;
    let out = "", i = 0;
    for (;;) {
      const at = value.indexOf("var(", i);
      if (at < 0) return out + value.slice(i);
      let depth = 1, k = at + 4;
      while (k < value.length && depth) { if (value[k] === "(") depth++; else if (value[k] === ")") depth--; k++; }
      const call = value.slice(at, k), name = /^var\(\s*(--[\w-]+)/.exec(call)?.[1], v = name && known(`var(${name})`), rest = name ? call.slice(call.indexOf(name) + name.length, -1) : "";
      const colour = name && (tinted.has(name) || isColour(v));
      out += value.slice(i, at) + (colour ? `var(${name}${ROLE[role]},var(${name}${varCalls(rest, role)}))` : call);
      i = k;
    }
  }

  /**
   * The declarations of one block or style attribute, as a list of strings. over: the new colour of the box around,
   * where it is known. root: the page itself, whose background is the one of the theme.
   */
  function declarations(list, over = null, root = false) {
    const parsed = list.map((d) => /^((?:\s|\u0002\d+\u0002)*)(-{0,2}[a-z_][\w-]*|--[\w-]+)(\s*:\s*)([\s\S]*)$/i.exec(d));
    let back = null, ink = false;
    for (const m of parsed) {
      const p = m?.[2].toLowerCase();
      if (p === "color") ink = true;
      else if (/^background(-color|-image)?$/.test(p ?? "")) back = boxColor(m[4]) ?? (p === "background" ? null : back);
    }
    if (root) back = null;
    /** Two variables for one thing ("--btn-color", "--btn-bg"): the text goes by the box. */
    const partner = (p) => { const stem = /^(--[\w-]*?)-?(?:color|text|fg)$/.exec(p)?.[1]; const b = stem && parsed.find((m) => m && new RegExp(`^${stem}-?(?:bg|background)(?:-color)?$`).test(m[2].toLowerCase())); return b ? boxColor(b[4]) : null; };
    const on = back ?? over, color = on ? (rgb) => inkOn(rgb, on) : root ? (rgb) => inkOn(rgb, mapper.bg) : asText;
    const out = parsed.map((m, k) => {
      if (!m) return list[k];
      const [, pre, prop, sep, value] = m, p = prop.toLowerCase();
      if (p.startsWith("--")) {
        const has = (COLOR.lastIndex = 0, COLOR.test(value)); COLOR.lastIndex = 0;
        if (TRIPLE.test(value.trim())) {
          const rgb = value.match(/\d+/g).map((v) => Math.min(255, Number(v)) / 255), join = value.includes(",") ? ", " : " ", as = (map) => map(rgb).map((v) => Math.round(v * 255)).join(join);
          return `${pre}${prop}${sep}${as(mapper.mapPaint)};${prop}-dkt:${as(asText)};${prop}-dks:${as(mapper.mapSurface)}`;
        }
        if (!has && !/var\(/.test(value)) return tinted.has(prop) ? `${list[k]};${prop}-dkt:${value};${prop}-dks:${value}` : list[k]; // "transparent"
        const pair = partner(p);
        return `${pre}${prop}${sep}${mapValue(value, mapper.mapPaint, "paint")};${prop}-dkt:${mapValue(value, pair ? (rgb) => inkOn(rgb, pair) : asText, "text")};${prop}-dks:${mapValue(value, mapper.mapSurface, "box")}`;
      }
      const role = p === "color" || p === "-webkit-text-fill-color" ? "text" : /^background(-color|-image)?$/.test(p) ? "box" : /^(border|outline|column-rule|text-decoration)|^(fill|stroke|caret-color|stop-color)$/.test(p) ? "paint" : null;
      return role ? pre + prop + sep + mapValue(value, role === "text" ? color : role === "box" ? mapper.mapSurface : mapper.mapPaint, role) : list[k];
    });
    // a bright box without a text colour: the light default text would not be readable on it
    const bright = back && contrast(mapper.text, back) < 4.5;
    if (back && !ink && (bright || lightToo)) {
      darkText ||= bright;
      let at = out.length - 1;
      while (at > 0 && !parsed[at]) at--;
      out[at] = `${out[at].trimEnd()};color:${rgbToHex(boxInk(back).now)}`;
    }
    return { out, back };
  }
  /** Style sheet, block by block, or the text of a style attribute (over: see declarations). Comments and strings are no code. */
  function css(src, over = null) {
    const notes = [];
    src = src.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, (m) => `\u0002${notes.push(m) - 1}\u0002`);
    let i = 0;
    const block = (selector) => {
      const items = []; // text of a declaration, or a nested rule that is done
      let start = i, paren = 0;
      const cut = (end) => { items.push({ text: src.slice(start, end) }); };
      for (; i < src.length; i++) {
        const c = src[i];
        if (c === '"' || c === "'") { for (i++; i < src.length && src[i] !== c && src[i] !== "\n"; i++) if (src[i] === "\\") i++; }
        else if (c === "(") paren++;
        else if (c === ")") paren = Math.max(0, paren - 1);
        else if (c === ";" && !paren) { cut(i); start = i + 1; }
        else if (c === "{") {
          const prelude = src.slice(start, i);
          i++; paren = 0;
          items.push({ done: prelude + "{" + block(prelude) + (src[i] === "}" ? "}" : "") });
          start = i + 1;
        } else if (c === "}" && selector !== null) break;
      }
      cut(Math.min(i, src.length));
      const root = selector !== null && selector.split(",").some((q) => /^\s*(?:html|body|:root)\s*$/i.test(q)), plain = items.filter((x) => x.done === undefined), { out } = declarations(plain.map((x) => x.text), over, root);
      plain.forEach((x, k) => { x.text = out[k]; });
      return items.map((x, k) => (x.done !== undefined ? x.done : x.text + (k < items.length - 1 ? ";" : ""))).join("");
    };
    return block(null).replace(/\u0002(\d+)\u0002/g, (_, k) => notes[Number(k)]);
  }

  // rules of the page itself come later and win over these
  const base = `<style type="text/css">html,body{background-color:${bg} !important}body{color:${text}}a{color:${link}}svg:not([fill]){fill:${text}}</style>`;
  const VALUE = "\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s\"'>]+)";
  /** Old colour attributes also take "FFFFFF" without the #. */
  const legacy = (v) => (/^\s*[0-9a-f]{6}\s*$/i.test(v) ? "#" + v.trim() : v);
  /** The tags of a page or an SVG picture. The text between them is left alone. */
  function tags(s) {
    let masks = 0; // inside an SVG mask light and dark mean something else
    const open = []; // elements around, with the new colour of the nearest box
    return s.replace(TAG, (m, raw, end, name, attrs) => {
      if (raw) return raw.toLowerCase() === "style" ? m.replace(/^(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)?$/i, (_, a, body, z = "") => a + css(body) + z) : m;
      if (!name) return m;
      const tag = name.toLowerCase();
      if (tag === "mask" && !/\/\s*$/.test(attrs)) masks += end ? -1 : 1;
      if (masks > 0 && tag !== "mask") return m;
      if (end) { const k = open.findLastIndex((o) => o.tag === tag); if (k >= 0) open.length = k; return m; }
      if (CLOSES[tag]) {
        const stop = BOUNDARY[tag] ?? AROUND_P;
        let first = -1;
        for (let k = open.length - 1; k >= 0 && !stop.includes(open[k].tag); k--) if (CLOSES[tag].includes(open[k].tag)) first = k;
        if (first >= 0) open.length = first;
      }
      const get = (name) => { const v = new RegExp(`\\s${name}${VALUE}`, "i").exec(attrs)?.[1]; return v === undefined ? "" : v.replace(/^["']|["']$/g, "").trim(); };
      const up = open.at(-1), el = { tag, id: get("id"), classes: get("class").split(/\s+/).filter(Boolean) }, styles = rules.length ? look(el, open) : { text: null, box: null, unsure: false };
      // the box that a rule gives it, or the one around. When that is not known, neither is what its text needs
      const ruled = styles.box && sure(styles.box.rule.box) ? boxColor(styles.box.rule.box) : null, unknown = styles.unsure || (styles.box && !ruled && !/^(?:none|transparent|inherit|initial|unset|0)\b/i.test(styles.box.rule.box));
      const over = unknown ? null : ruled ?? up?.back ?? null;
      let back = null, ink = false, fresh = null; // fresh: the text colour it gets here, { rgb: old, now }
      const edit = (attribute, map) => { attrs = attrs.replace(new RegExp(`(\\s${attribute})${VALUE}`, "gi"), (_, a, v) => { const q = /^["']/.test(v) ? v[0] : '"'; return `${a}=${q}${map(/^["']/.test(v) ? v.slice(1, -1) : v)}${q}`; }); };
      const flat = tag === "body" || styles.box ? null : boxColor(legacy(get("bgcolor"))), below = flat ?? over, text = below ? (rgb) => inkOn(rgb, below) : asText;
      if (/\sstyle\s*=/i.test(attrs)) edit("style", (v) => {
        const code = v.replace(/&quot;/g, '"'), list = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i.exec(code);
        const own = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(code), c = own && cssColor(known(own[1].replace(/!\s*important/i, "").trim()));
        back = list && boxColor(list[1]); ink = !!own;
        if (own) fresh = c ? { rgb: c.rgb, now: back ?? below ? inkOn(c.rgb, back ?? below) : asText(c.rgb) } : { rgb: null, now: null };
        if (back && !own && (lightToo || contrast(mapper.text, back) < 4.5)) fresh = boxInk(back);
        return css(code, back ? null : below).replace(/"/g, "&quot;");
      });
      if (/\s(?:bg|border)?color\s*=/i.test(attrs)) {
        edit("bgcolor", (v) => { const c = legacy(v); back ??= flat; return recolor(c, mapper.mapSurface); });
        edit("bordercolor", (v) => recolor(legacy(v), mapper.mapPaint));
        if (tag === "font" || tag === "basefont") edit("color", (v) => { const c = cssColor(legacy(v).trim()); if (c) fresh ??= { rgb: c.rgb, now: text(c.rgb) }; return recolor(legacy(v), text); }); else if (tag === "hr") edit("color", (v) => recolor(legacy(v), mapper.mapPaint));
        // <td bgcolor="yellow">: the text on it, too
        const bright = back && contrast(mapper.text, back) < 4.5, own = new RegExp(`\\sstyle${VALUE}`, "i").exec(attrs)?.[1].replace(/^["']|["']$/g, "");
        if (back && !ink && tag !== "body" && (bright || lightToo) && !/(?:^|;)\s*color\s*:/i.test(own ?? "")) {
          darkText ||= bright;
          fresh ??= boxInk(back);
          const color = `color:${rgbToHex(boxInk(back).now)}`;
          if (own === undefined) attrs = ` style="${color}"${attrs}`; else edit("style", (v) => `${color};${v}`);
        }
      }
      if (tag === "body") { edit("(?:text|a?link|vlink)", (v) => recolor(legacy(v), asText)); back = null; }
      if (/\s(?:fill|stroke|stop-color)\s*=/i.test(attrs)) edit("(?:fill|stroke|stop-color)", (v) => (/^url/i.test(v.trim()) ? v : recolor(v, mapper.mapPaint)));
      if (VOID.has(tag) || /\/\s*$/.test(attrs)) return `<${name}${attrs}>`;
      const on = tag === "html" || tag === "body" ? null : back ?? over;
      let words = fresh ?? { rgb: up?.rgb ?? [0, 0, 0], now: up ? up.now : mapper.text };
      if (!fresh) {
        const c = styles.text && sure(styles.text.rule.color) ? cssColor(known(styles.text.rule.color)) : null, alone = styles.text?.rule.box !== undefined ? boxColor(styles.text.rule.box) : null;
        if (c) words = { rgb: c.rgb, now: alone ? inkOn(c.rgb, alone) : asText(c.rgb) };
        else if (styles.text && !/^inherit$/i.test(styles.text.rule.color)) words = { rgb: null, now: null };
        else if (tag === "a" && !styles.text) words = { rgb: [0, 0, 0.93], now: hexToRgb(link) };
        // text that is not readable on the box: a colour of its own
        if (on && words.now && contrast(words.now, on) < 4.5) {
          words.now = inkOn(words.rgb ?? [0, 0, 0], on);
          darkText ||= contrast(mapper.text, on) < 4.5;
          const color = `color:${rgbToHex(words.now)}${styles.text?.rule.strongText ? " !important" : ""}`;
          if (/\sstyle\s*=/i.test(attrs)) edit("style", (v) => (v.trim() ? `${v.replace(/;?\s*$/, "")};${color}` : color)); else attrs = ` style="${color}"${attrs}`;
        }
      }
      open.push({ ...el, back: on, ...words });
      return `<${name}${attrs}>`;
    });
  }
  const collectFrom = (s) => {
    const own = shared.filter((x) => x.always || s.includes(x.name)).flatMap((x) => x.rules);
    for (const m of s.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style/gi)) { const code = m[2].replace(/\/\*[\s\S]*?\*\//g, ""); collect(code); if (!/\bmedia\s*=\s*["']?print/i.test(m[1])) readRules(code, own); }
    useRules(own);
  };
  /** A style sheet of its own: name: its file name, always: used by another sheet. */
  const collectSheet = (s, name, always = false) => { const code = s.replace(/\/\*[\s\S]*?\*\//g, ""), list = []; collect(code); readRules(code, list); shared.push({ name, always, rules: list }); };
  /** Once more, when it turns out that a box got dark text: the dark boxes in it then need light text. */
  const twice = (s, run) => { const out = run(s); if (!darkText || lightToo) return out; lightToo = true; return run(s); };
  const page = (s) => {
    collectFrom(s);
    s = twice(sayUtf8(s), tags);
    // first in the head
    if (/<head\b[^>]*\/>/i.test(s)) return s.replace(/<head\b([^>]*)\/>/i, (_, a) => `<head${a}>${base}</head>`);
    for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /^\s*(?:<\?xml[^>]*>\s*)?<!doctype[^>]*>/i]) if (re.test(s)) return s.replace(re, (m) => (/^<html/i.test(m) ? `${m}<head>${base}</head>` : m + base));
    return base + s;
  };
  /** A picture made of shapes. Shapes without a colour are black. */
  const svg = (s) => { collectFrom(s); return tags(sayUtf8(s)).replace(/<svg\b(?![^>]*\sfill\s*=)/i, `$& fill="${text}"`); };
  return { mapper, css: (s) => twice(sayUtf8(s), css), page, svg, base, collect: collectSheet };
}
