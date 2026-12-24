// EPUB -> dark EPUB: colours in the style sheets and pages are recoloured; the text still reflows.

import { createMapper, hexToRgb, rgbToHex, rgbToOklab } from "./color.js";
import { recolorMedia } from "./media.js";
import { ConversionError } from "./errors.js";

const NAMED = { black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff", yellow: "ffff00", gray: "808080", grey: "808080", silver: "c0c0c0", maroon: "800000", navy: "000080", purple: "800080", teal: "008080", olive: "808000", orange: "ffa500", brown: "a52a2a", pink: "ffc0cb", gold: "ffd700", darkgray: "a9a9a9", darkgrey: "a9a9a9", lightgray: "d3d3d3", lightgrey: "d3d3d3", whitesmoke: "f5f5f5", dimgray: "696969", darkblue: "00008b", darkred: "8b0000", darkgreen: "006400", beige: "f5f5dc", ivory: "fffff0" };
const COLOR = new RegExp(`#[0-9a-f]{8}\\b|#[0-9a-f]{6}\\b|#[0-9a-f]{3,4}\\b|rgba?\\([^)]*\\)|\\b(?:${Object.keys(NAMED).join("|")})\\b(?![-\\w(])`, "gi");

export function convertEpub(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  if (files["META-INF/rights.xml"] || files["META-INF/license.lcpl"]) throw new ConversionError("unsupported", "This e-book is protected with DRM and cannot be converted.");
  const mapper = createMapper(theme), dec = new TextDecoder(), enc = new TextEncoder();
  const bg = rgbToHex(mapper.bg), text = rgbToHex(mapper.text), link = rgbToHex(mapper.link ?? mapper.mapText(hexToRgb("#0563C1")));

  const parse = (s) => {
    s = s.toLowerCase();
    let a = 1, rgb;
    if (s[0] === "#") { const h = s.length <= 5 ? s.slice(1).replace(/./g, "$&$&") : s.slice(1); rgb = hexToRgb("#" + h.slice(0, 6)); if (h.length === 8) a = parseInt(h.slice(6), 16) / 255; }
    else if (s.startsWith("rgb")) { const v = s.slice(s.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean); const f = (x) => (x.endsWith("%") ? parseFloat(x) / 100 : parseFloat(x) / 255); rgb = v.slice(0, 3).map(f); if (v[3]) a = v[3].endsWith("%") ? parseFloat(v[3]) / 100 : parseFloat(v[3]); }
    else rgb = hexToRgb("#" + NAMED[s]);
    return rgb.length === 3 && rgb.every(Number.isFinite) ? { rgb, a } : null;
  };
  const write = (rgb, a) => (a >= 1 ? rgbToHex(rgb) : `rgba(${rgb.map((v) => Math.round(v * 255)).join(",")},${+a.toFixed(3)})`);
  const recolor = (value, map) => value.replace(COLOR, (c) => { const p = parse(c); return p ? write(map(p.rgb), p.a) : c; });
  const asText = (rgb) => (rgbToOklab(rgb)[0] > 0.8 ? rgb : mapper.mapText(rgb));
  /** Declarations of a style sheet or style attribute. url(...) parts are left alone. */
  const css = (src) => src.replace(/(^|[;{\s"'])([-a-z]+)(\s*:\s*)((?:url\([^)]*\)|[^;{}"])*)/gi, (m, pre, prop, sep, value) => {
    const p = prop.toLowerCase();
    const map = p === "color" || p === "-webkit-text-fill-color" ? asText : /^background(-color|-image)?$/.test(p) ? mapper.mapSurface
      : /^(border|outline|column-rule|text-decoration)|^(fill|stroke|box-shadow|text-shadow)$/.test(p) ? mapper.mapPaint : null;
    if (!map) return m;
    return pre + prop + sep + value.split(/(url\([^)]*\))/i).map((v) => (/^url\(/i.test(v) ? v : recolor(v, map))).join("");
  });

  const names = Object.keys(files), pages = names.filter((n) => /\.(x?html?|xml)$/i.test(n) && !/^META-INF\//.test(n));
  const base = `<style type="text/css">html,body{background-color:${bg} !important}body{color:${text}}a:link,a:visited{color:${link}}</style>`;
  let count = 0;
  pages.forEach((n, i) => {
    onProgress({ page: i + 1, total: pages.length, stage: "Recolouring chapters" });
    let s = dec.decode(files[n]);
    if (!/<html\b/i.test(s)) return;
    count++;
    s = s.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, a, body, z) => a + css(body) + z)
      .replace(/(\sstyle\s*=\s*)("[^"]*"|'[^']*')/gi, (_, a, v) => a + v[0] + css(v.slice(1, -1)) + v[0])
      .replace(/(<font\b[^>]*?\scolor\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, asText))
      .replace(/(\sbgcolor\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, mapper.mapSurface))
      .replace(/(\s(?:fill|stroke|stop-color)\s*=\s*["'])([^"']*)/gi, (_, a, v) => a + recolor(v, mapper.mapPaint));
    // first in the head: the book's own (recoloured) rules win over these defaults
    if (/<head\b[^>]*\/>/i.test(s)) s = s.replace(/<head\b([^>]*)\/>/i, (_, a) => `<head${a}>${base}</head>`);
    else if (/<head\b[^>]*>/i.test(s)) s = s.replace(/<head\b[^>]*>/i, (m) => m + base);
    else s = s.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${base}</head>`);
    files[n] = enc.encode(s);
  });
  if (!count) throw new ConversionError("corrupt", "No readable chapters were found in this e-book.");
  for (const n of names) if (/\.css$/i.test(n)) files[n] = enc.encode(css(dec.decode(files[n])));
  recolorMedia(mupdf, files, /./, { mapper, imageMode, photoDim });
  // the format requires "mimetype" to be the first entry, uncompressed
  const { mimetype, ...rest } = files;
  return { bytes: fflate.zipSync({ mimetype: [mimetype ?? enc.encode("application/epub+zip"), { level: 0 }], ...rest }, { level: 6 }), warnings: [] };
}
