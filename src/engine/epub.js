// EPUB -> dark EPUB: colours in the style sheets and pages are recoloured; the text still reflows.

import { createMapper, hexToRgb, rgbToHex, rgbToOklab } from "./color.js";
import { recolorMedia } from "./media.js";
import { ConversionError } from "./errors.js";

// every CSS colour name, and the system colours that stand for "paper" and "ink"
const NAMED = Object.fromEntries("aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32".split(",").map((p) => p.split(":")));
Object.assign(NAMED, { window: "ffffff", canvas: "ffffff", field: "ffffff", windowtext: "000000", canvastext: "000000", fieldtext: "000000", text: "000000" });
delete NAMED.text; // too common a word outside colours
const hslToRgb = (h, s, l) => { const a = s * Math.min(l, 1 - l), f = (n) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); }; return [f(0), f(8), f(4)]; };
const COLOR = new RegExp(`#[0-9a-f]{8}\\b|#[0-9a-f]{6}\\b|#[0-9a-f]{3,4}\\b|(?:rgb|hsl)a?\\([^)]*\\)|\\b(?:${Object.keys(NAMED).join("|")})\\b(?![-\\w(])`, "gi");

/** Recolouring of web pages and style sheets for a theme: { css(text), page(html), base (default rules) }. */
export function htmlRecolorer(theme) {
  const mapper = createMapper(theme);
  const bg = rgbToHex(mapper.bg), text = rgbToHex(mapper.text), link = rgbToHex(mapper.link ?? mapper.mapText(hexToRgb("#0563C1")));

  const parse = (s) => {
    s = s.toLowerCase();
    let a = 1, rgb;
    if (s[0] === "#") { const h = s.length <= 5 ? s.slice(1).replace(/./g, "$&$&") : s.slice(1); rgb = hexToRgb("#" + h.slice(0, 6)); if (h.length === 8) a = parseInt(h.slice(6), 16) / 255; }
    else if (s.startsWith("rgb")) { const v = s.slice(s.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean); const f = (x) => (x.endsWith("%") ? parseFloat(x) / 100 : parseFloat(x) / 255); rgb = v.slice(0, 3).map(f); if (v[3]) a = v[3].endsWith("%") ? parseFloat(v[3]) / 100 : parseFloat(v[3]); }
    else if (s.startsWith("hsl")) {
      const v = s.slice(s.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean), unit = /(deg|rad|grad|turn)$/.exec(v[0] ?? "")?.[1];
      const h = parseFloat(v[0]) * (unit === "rad" ? 180 / Math.PI : unit === "grad" ? 0.9 : unit === "turn" ? 360 : 1);
      rgb = hslToRgb(((h % 360) + 360) % 360, Math.min(1, Math.max(0, parseFloat(v[1]) / 100)), Math.min(1, Math.max(0, parseFloat(v[2]) / 100)));
      if (v[3]) a = v[3].endsWith("%") ? parseFloat(v[3]) / 100 : parseFloat(v[3]);
    }
    else rgb = hexToRgb("#" + NAMED[s]);
    return rgb.length === 3 && rgb.every(Number.isFinite) && Number.isFinite(a) ? { rgb, a } : null;
  };
  const write = (rgb, a) => (a >= 1 ? rgbToHex(rgb) : `rgba(${rgb.map((v) => Math.round(v * 255)).join(",")},${+a.toFixed(3)})`);
  const recolor = (value, map) => value.replace(COLOR, (c) => { const p = parse(c); return p ? write(map(p.rgb), p.a) : c; });
  const asText = (rgb) => (rgbToOklab(rgb)[0] > 0.8 ? rgb : mapper.mapText(rgb));
  /** Declarations of a style sheet or style attribute. url(...) parts are left alone. */
  const css = (src) => src.replace(/(^|[;{\s"'])([-a-z]+)(\s*:\s*)((?:url\([^)]*\)|[^;{}"])*)/gi, (m, pre, prop, sep, value) => {
    const p = prop.toLowerCase();
    const map = p === "color" || p === "-webkit-text-fill-color" ? asText : /^background(-color|-image)?$/.test(p) ? mapper.mapSurface
      : /^(border|outline|column-rule|text-decoration)|^(fill|stroke|caret-color)$/.test(p) ? mapper.mapPaint : null;
    if (!map) return m;
    return pre + prop + sep + value.split(/(url\([^)]*\))/i).map((v) => (/^url\(/i.test(v) ? v : recolor(v, map))).join("");
  });

  const base = `<style type="text/css">html,body{background-color:${bg} !important}body{color:${text}}a:link,a:visited{color:${link}}</style>`;
  const page = (s) => {
    s = s.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, a, body, z) => a + css(body) + z)
      .replace(/(\sstyle\s*=\s*)("[^"]*"|'[^']*')/gi, (_, a, v) => a + v[0] + css(v.slice(1, -1)) + v[0])
      .replace(/(<font\b[^>]*?\scolor\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, asText))
      .replace(/(\sbgcolor\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, mapper.mapSurface))
      // old HTML: <body text link vlink alink>, <table bordercolor>, <hr color>
      .replace(/(<body\b)([^>]*)/gi, (_, a, attrs) => a + attrs.replace(/(\s(?:text|a?link|vlink)\s*=\s*["'])([^"']*)/gi, (_m, p, v) => p + recolor(v, asText)))
      .replace(/(\sbordercolor\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, mapper.mapPaint))
      .replace(/(<hr\b[^>]*?\scolor\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, mapper.mapPaint))
      .replace(/(\s(?:fill|stroke|stop-color)\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, mapper.mapPaint));
    // first in the head: the book's own (recoloured) rules win over these defaults
    if (/<head\b[^>]*\/>/i.test(s)) s = s.replace(/<head\b([^>]*)\/>/i, (_, a) => `<head${a}>${base}</head>`);
    else if (/<head\b[^>]*>/i.test(s)) s = s.replace(/<head\b[^>]*>/i, (m) => m + base);
    else if (/<html\b[^>]*>/i.test(s)) s = s.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${base}</head>`);
    else s = base + s;
    return s;
  };
  return { mapper, css, page, base };
}

export function convertEpub(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  if (files["META-INF/rights.xml"] || files["META-INF/license.lcpl"]) throw new ConversionError("unsupported", "This e-book is protected with DRM and cannot be converted.");
  const { mapper, css, page } = htmlRecolorer(theme), dec = new TextDecoder(), enc = new TextEncoder();
  const names = Object.keys(files), pages = names.filter((n) => /\.(x?html?|xml)$/i.test(n) && !/^META-INF\//.test(n));
  let count = 0;
  pages.forEach((n, i) => {
    onProgress({ page: i + 1, total: pages.length, stage: "Recolouring chapters" });
    const s = dec.decode(files[n]);
    if (!/<html\b/i.test(s)) return;
    count++;
    files[n] = enc.encode(page(s));
  });
  if (!count) throw new ConversionError("corrupt", "No readable chapters were found in this e-book.");
  for (const n of names) if (/\.css$/i.test(n)) files[n] = enc.encode(css(dec.decode(files[n])));
  recolorMedia(mupdf, files, /./, { mapper, imageMode, photoDim });
  // the format requires "mimetype" to be the first entry, uncompressed
  const { mimetype, ...rest } = files;
  return { bytes: fflate.zipSync({ mimetype: [mimetype ?? enc.encode("application/epub+zip"), { level: 0 }], ...rest }, { level: 6 }), warnings: [] };
}
