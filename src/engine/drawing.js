// DrawingML colours (shapes, tables, charts, SmartArt) of PowerPoint and Excel files.
//
// Every colour, theme colours with their tints and shades included, is resolved to the colour the
// author saw, mapped by its role and written as an explicit colour. Shapes, table cells and slides that
// are dark by design keep their colours.

import { contrast, hexToRgb, rgbToHex, rgbToOklab } from "./color.js";

const PRESET = { black: "000000", white: "FFFFFF", red: "FF0000", green: "008000", blue: "0000FF", yellow: "FFFF00", gray: "808080", grey: "808080", orange: "FFA500", purple: "800080", ltGray: "D3D3D3", dkGray: "A9A9A9", dkBlue: "00008B", dkRed: "8B0000", cyan: "00FFFF", magenta: "FF00FF" };
export const DEFAULT_THEME = { dk1: "000000", lt1: "FFFFFF", dk2: "44546A", lt2: "E7E6E6", accent1: "4472C4", accent2: "ED7D31", accent3: "A5A5A5", accent4: "FFC000", accent5: "5B9BD5", accent6: "70AD47", hlink: "0563C1", folHlink: "954F72" };
export const lightness = (hex) => rgbToOklab(hexToRgb("#" + hex))[0];
const toHex = (rgb) => rgbToHex(rgb).slice(1);

/** Theme colours by slot name. */
export function parseTheme(xml) {
  const t = { ...DEFAULT_THEME };
  for (const m of (xml ?? "").matchAll(/<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>\s*<a:(?:srgbClr val|sysClr val="[^"]*" lastClr)="([0-9A-Fa-f]{6})"/g)) t[m[1]] = m[2];
  return t;
}

function rgbToHsl([r, g, b]) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, d / (1 - Math.abs(2 * l - 1)), l];
}
function hslToRgb([h, s, l]) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h * 6) % 2) - 1)), m = l - c / 2;
  return [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h * 6) % 6].map((v) => Math.min(1, Math.max(0, v + m)));
}
/** Excel/DrawingML tint: positive towards white, negative towards black (HSL lightness). */
export function tinted(hex, tint) {
  const [h, s, l] = rgbToHsl(hexToRgb("#" + hex));
  return toHex(hslToRgb([h, s, tint < 0 ? l * (1 + tint) : l + (1 - l) * tint]));
}
function applyModifiers(hex, inner) {
  let rgb = hexToRgb("#" + hex);
  for (const [, name, v] of inner.matchAll(/<a:(lumMod|lumOff|shade|tint)\s+val="(-?\d+)"/g)) {
    const f = Number(v) / 100000;
    if (name === "shade") rgb = rgb.map((c) => c * f);
    else if (name === "tint") rgb = rgb.map((c) => c * f + 1 - f);
    else { const [h, s, l] = rgbToHsl(rgb); rgb = hslToRgb([h, s, Math.min(1, Math.max(0, name === "lumMod" ? l * f : l + f))]); }
  }
  return toHex(rgb);
}

const COLOR = /<a:(srgbClr|schemeClr|sysClr|prstClr)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:\1>)/g;
const DONE = "done-";

/** @param env { mapper, theme (parseTheme), clrMap ({bg1: "lt1", ...}) } */
export function drawingRecolorer({ mapper, theme, clrMap = {} }) {
  const original = (kind, attrs, inner = "") => {
    const val = /\bval="([^"]*)"/.exec(attrs)?.[1] ?? "";
    let hex = null;
    if (kind === "srgbClr") hex = /^[0-9A-Fa-f]{6}$/.test(val) ? val : null;
    else if (kind === "sysClr") hex = /lastClr="([0-9A-Fa-f]{6})"/.exec(attrs)?.[1] ?? (val === "window" ? "FFFFFF" : val === "windowText" ? "000000" : null);
    else if (kind === "prstClr") hex = PRESET[val] ?? null;
    else hex = theme[clrMap[val] ?? { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" }[val] ?? val] ?? null; // phClr: null
    return hex && applyModifiers(hex, inner);
  };
  const firstColor = (xml) => { for (const m of xml.matchAll(COLOR)) { const c = original(m[1], m[2], m[3]); if (c) return c; } return null; };
  /** Rewrite the colours of a fragment that were not handled yet. */
  const paint = (xml, map) => xml.replace(COLOR, (m, kind, attrs, inner = "") => {
    const hex = original(kind, attrs, inner);
    if (!hex) return m;
    const alpha = (inner.match(/<a:alpha\b[^>]*\/>/g) ?? []).join("");
    return `<a:srgbClr val="${DONE}${map(hex)}"${alpha ? `>${alpha}</a:srgbClr>` : "/>"}`;
  });
  const asIs = (hex) => hex;
  const asPaint = (hex) => toHex(mapper.mapPaint(hexToRgb("#" + hex)));
  // light text was chosen for something dark below it, which stays dark
  const asText = (back) => (hex) => (lightness(hex) > 0.8 && !(back && contrast(hexToRgb("#" + hex), hexToRgb("#" + back)) < 3) ? hex : toHex(mapper.mapText(hexToRgb("#" + hex), back ? hexToRgb("#" + back) : null)));
  const TEXT = /<a:(rPr|defRPr|endParaRPr)\b[^>]*?(?:\/>|>[\s\S]*?<\/a:\1>)/g;

  /** Text of a block on a fill (hex as written, or null for the page). */
  function text(xml, back) {
    xml = xml.replace(TEXT, (m) => (m.endsWith("/>") ? m : paint(m, asText(back))));
    if (!back || contrast(mapper.text, hexToRgb("#" + back)) >= 4.5) return xml;
    // the default text colour (light) is not readable on this fill: give uncoloured runs a readable one
    const fill = `<a:solidFill><a:srgbClr val="${DONE}${toHex(mapper.ensureContrast(mapper.text, hexToRgb("#" + back)))}"/></a:solidFill>`;
    return xml.replace(/<a:(r|fld)\b([^>]*)>([\s\S]*?)<\/a:\1>/g, (m, tag, attrs, body) => {
      const rpr = /<a:rPr\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:rPr>)/.exec(body);
      if (rpr && /<a:(solidFill|gradFill|noFill)\b/.test((rpr[2] ?? "").replace(/<a:ln\b[\s\S]*?<\/a:ln>/, ""))) return m;
      const ln = /^\s*<a:ln\b(?:[^>]*\/>|[\s\S]*?<\/a:ln>)/.exec(rpr?.[2] ?? "")?.[0] ?? "";
      const el = `<a:rPr${rpr?.[1] ?? ""}>${ln}${fill}${(rpr?.[2] ?? "").slice(ln.length)}</a:rPr>`;
      return `<a:${tag}${attrs}>${rpr ? body.replace(rpr[0], () => el) : el + body}</a:${tag}>`;
    });
  }

  /** A shape or table cell: fillXml is the part that holds its fill. */
  function container(xml, fillXml, styleXml = "") {
    const plain = fillXml.replace(/<a:ln\w*\b[\s\S]*?<\/a:ln\w*>/g, ""), own = /<a:solidFill>([\s\S]*?)<\/a:solidFill>/.exec(plain);
    const grad = own ? null : /<a:gradFill\b[^>]*>([\s\S]*?)<\/a:gradFill>/.exec(plain);
    const styled = !own && !/<a:(noFill|gradFill|blipFill|pattFill)\b/.test(fillXml) ? /<a:fillRef\s+idx="[1-9]\d*"[^>]*>([\s\S]*?)<\/a:fillRef>/.exec(styleXml) : null;
    // a gradient counts as the mean of its colours
    const stops = grad ? [...grad[1].matchAll(COLOR)].map((m) => original(m[1], m[2], m[3])).filter(Boolean) : [];
    const mean = (list) => toHex([0, 1, 2].map((i) => list.reduce((s, c) => s + hexToRgb("#" + c)[i], 0) / list.length));
    const fill = own ? firstColor(own[1]) : styled ? firstColor(styled[1]) : stops.length ? mean(stops) : null;
    if (!fill) return text(xml, null);
    const fontRef = /<a:fontRef\b[^>]*>([\s\S]*?)<\/a:fontRef>/.exec(styleXml), fontColor = fontRef ? firstColor(fontRef[1]) : null;
    const light = (fontColor && lightness(fontColor) > 0.8) || [...xml.matchAll(TEXT)].some((m) => { const c = firstColor(m[0]); return c && lightness(c) > 0.8; });
    // a dark or strong fill with light text was designed that way
    if (light && lightness(fill) < 0.75) return paint(xml, asIs);
    return text(xml, stops.length ? mean(stops.map(asPaint)) : asPaint(fill));
  }

  return {
    /** The hex of the first colour in a fragment, as the author saw it. */
    firstColor,
    /** Make every colour explicit without changing it. */
    freeze: (xml) => paint(xml, asIs).replaceAll(DONE, ""),
    recolor(xml) {
      xml = xml.replace(/<(p|xdr|dsp|wps|cdr):(sp|cxnSp)\b[\s\S]*?<\/\1:\2>/g, (b, ns) => container(b, new RegExp(`<${ns}:spPr\\b[\\s\\S]*?</${ns}:spPr>`).exec(b)?.[0] ?? "", new RegExp(`<${ns}:style>[\\s\\S]*?</${ns}:style>`).exec(b)?.[0] ?? ""));
      xml = xml.replace(/<a:tc\b[\s\S]*?<\/a:tc>/g, (b) => container(b, (/<a:tcPr\b[\s\S]*?<\/a:tcPr>/.exec(b)?.[0] ?? "").replace(/<a:ln[LRTB]\b[\s\S]*?<\/a:ln[LRTB]>/g, "")));
      // table styles: text colours of each part
      xml = xml.replace(/<a:tcTxStyle\b[\s\S]*?<\/a:tcTxStyle>/g, (b) => paint(b, asText(null)));
      xml = text(xml, null);
      return paint(xml, asPaint).replaceAll(DONE, "");
    },
    /** The theme part itself: for everything that uses theme colours without naming them. */
    theme: (xml) => xml.replace(/<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>[\s\S]*?<\/a:\1>/g, (m, slot) => {
      const c = "#" + theme[slot];
      const rgb = slot === "hlink" && mapper.link ? mapper.link : /^dk|link/i.test(slot) ? mapper.mapText(hexToRgb(c)) : mapper.mapPaint(hexToRgb(c));
      return `<a:${slot}><a:srgbClr val="${toHex(rgb)}"/></a:${slot}>`;
    }),
  };
}
