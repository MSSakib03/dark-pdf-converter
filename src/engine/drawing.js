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

/**
 * New colours for the fills and the text of Office files, as six hex digits. A fill that is dark or strong by
 * design keeps its colour, and so does the text that was chosen for it.
 */
export function officeColors(mapper) {
  const rgb = (h) => hexToRgb("#" + h), kept = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 0.1);
  const surface = (h) => toHex(mapper.mapSurface(rgb(h)));
  /** @param own the text colour of the author, null: automatic (black). @param fill what the author put below it, null: the page. */
  const ink = (own, fill, now = fill && surface(fill)) => {
    const o = rgb(own ?? "000000"), b = now ? rgb(now) : mapper.bg, c = (x) => contrast(x, b);
    if (own && fill && kept(rgb(fill), b)) return own; // as designed
    const m = own && lightness(own) > 0.8 ? o : !own && c(mapper.text) >= 4.5 ? mapper.text : mapper.mapText(o, b);
    return toHex(c(m) >= 4.5 ? m : c(o) >= 4.5 ? o : mapper.ensureContrast(m, b));
  };
  const readable = (a, b) => contrast(rgb(a), b ? rgb(b) : mapper.bg) >= 4.5;
  return { surface, ink, readable, text: toHex(mapper.text), bg: toHex(mapper.bg), paint: (h) => toHex(mapper.mapPaint(rgb(h))) };
}

/** The first colour scheme of a theme part; what follows it (extra schemes) is only offered in menus. */
const scheme = (xml) => { const end = xml.indexOf("</a:clrScheme>"); return end < 0 ? xml : xml.slice(0, end); };

/** Theme colours by slot name. */
export function parseTheme(xml) {
  const t = { ...DEFAULT_THEME };
  for (const m of scheme(xml ?? "").matchAll(/<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>\s*<a:(?:srgbClr val|sysClr val="[^"]*" lastClr)="([0-9A-Fa-f]{6})"/g)) t[m[1]] = m[2];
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
  for (const [, name, v] of inner.matchAll(/<a:(lumMod|lumOff|satMod|satOff|hueMod|hueOff|shade|tint)\s+val="(-?\d+)"/g)) {
    const f = Number(v) / 100000;
    if (name === "shade") rgb = rgb.map((c) => c * f);
    else if (name === "tint") rgb = rgb.map((c) => c * f + 1 - f);
    else {
      let [h, s, l] = rgbToHsl(rgb);
      const part = (x) => Math.min(1, Math.max(0, name.endsWith("Mod") ? x * f : x + f));
      if (name[0] === "l") l = part(l); else if (name[0] === "s") s = part(s); else h = (((name === "hueMod" ? h * f : h + Number(v) / 21600000) % 1) + 1) % 1;
      rgb = hslToRgb([h, s, l]);
    }
  }
  return toHex(rgb);
}

const COLOR = /<a:(srgbClr|schemeClr|sysClr|prstClr)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:\1>)/g;
const DONE = "\u0003"; // marks a colour that is new already: a character that cannot occur in an XML file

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
  const asIs = (hex) => hex, { surface, ink, readable, paint: asPaint } = officeColors(mapper);
  const TEXT = /<a:(rPr|defRPr|endParaRPr)\b[^>]*?(?:\/>|>[\s\S]*?<\/a:\1>)/g;
  const FILL = /<a:(solidFill|gradFill|noFill|blipFill|pattFill|grpFill)\b/, LINE = /<a:ln\w*\b(?:[^>]*\/>|[\s\S]*?<\/a:ln\w*>)/g;
  const EFFECT = /<a:(effectLst|effectDag)\b(?:[^>]*\/>|[\s\S]*?<\/a:\1>)/g, EXTRA = /<a:extLst>[\s\S]*?<\/a:extLst>/g;
  /** The colour of letters, from their properties: without the one of their outline and their shadow. */
  const letters = (xml) => firstColor(xml.replace(LINE, "").replace(EFFECT, ""));
  const mean = (list) => toHex([0, 1, 2].map((i) => list.reduce((s, c) => s + hexToRgb("#" + c)[i], 0) / list.length));
  const colorsIn = (xml) => [...xml.matchAll(COLOR)].map((m) => original(m[1], m[2], m[3])).filter(Boolean);
  const solid = (hex) => `<a:solidFill><a:srgbClr val="${DONE}${hex}"/></a:solidFill>`;
  const PAGE = { fill: null, now: null };
  // text without a colour takes the one of the theme, which is changed as well (see theme()); a dark template swaps light and dark
  const slot = clrMap.tx1 ?? "dk1", swapped = !/^dk/.test(slot), usualNow = toHex(swapped ? mapper.mapPaint(hexToRgb("#" + theme[slot])) : mapper.text), usualOwn = () => original("schemeClr", 'val="tx1"');
  /** Text colour of a part of a table style: the colour itself; the one in <a:fontRef> only stands for the font. */
  const tableText = (b) => { const t = /<a:tcTxStyle\b[\s\S]*?<\/a:tcTxStyle>/.exec(b)?.[0]; return t ? firstColor(t.replace(/<a:fontRef\b[\s\S]*?<\/a:fontRef>/, "")) ?? firstColor(t) : null; };
  const mixed = (a, b, t) => toHex(hexToRgb("#" + a).map((v, i) => v + (hexToRgb("#" + b)[i] - v) * t));
  /** Opacity of the colours in a fragment, on average. */
  const opacityOf = (xml) => { const a = [...xml.matchAll(COLOR)].map((m) => Number(/<a:alpha\s+val="(\d+)"/.exec(m[3] ?? "")?.[1] ?? 100000) / 100000); return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 1; };
  /** Fill of a shape or cell: its colour as the author saw it (a gradient counts as the mean of its colours), or null. alpha: how opaque it is. */
  const fillOf = (fillXml, styleXml = "") => {
    const plain = fillXml.replace(EXTRA, "").replace(LINE, "").replace(EFFECT, ""), kind = FILL.exec(plain)?.[1], own = /^(solid|grad|patt)Fill$/.test(kind ?? "") ? new RegExp(`<a:(${kind})\\b[^>]*>([\\s\\S]*?)</a:${kind}>`).exec(plain) : null;
    if (own) { const c = colorsIn(own[2]); return c.length ? { fill: own[1] === "gradFill" ? mean(c) : own[1] === "pattFill" ? c.at(-1) : c[0], grad: own[1] === "gradFill" ? c : null, alpha: own[1] === "pattFill" ? 1 : opacityOf(own[2]) } : null; }
    if (kind) return null;
    const styled = /<a:fillRef\s+idx="[1-9]\d*"[^>]*>([\s\S]*?)<\/a:fillRef>/.exec(styleXml), c = styled && firstColor(styled[1]);
    return c ? { fill: c } : null;
  };

  /**
   * Text of a block on a fill. at: { fill (as the author saw it), now (its new colour) }, both null for the page.
   * plain: the colour of text that names none (null: black, or what the theme gives).
   */
  function text(xml, at, plain = null) {
    const now = at.now ?? null;
    if (swapped && now && !plain && !readable(usualNow, now)) plain = usualOwn();
    const run = (m) => { // one set of properties: its colours go by the marker behind the letters, if there is one
      const hl = /<a:highlight>([\s\S]*?)<\/a:highlight>/.exec(m), under = hl && firstColor(hl[1]), over = under ? { fill: under, now: at.same ? under : surface(under) } : at;
      let out = m;
      if (under) out = out.replace(hl[0], () => paint(hl[0], () => over.now));
      if (m.endsWith("/>") || !out.replace(hl?.[0] ?? "", "").replace(LINE, "").match(FILL)) {
        // no colour of its own: needed when the default one of the new theme is not readable here
        const want = under || (now && (plain || !readable(usualNow, now))) ? ink(plain, over.fill, over.now) : null;
        if (!want || (!plain && !under && readable(usualNow, over.now))) return paint(out, (c) => ink(c, over.fill, over.now));
        const open = /^<a:\w+\b[^>]*?(?=\/?>)/.exec(out)[0], tag = /^<a:(\w+)/.exec(out)[1], inner = out.endsWith("/>") ? "" : out.slice(open.length + 1, out.lastIndexOf("</"));
        const ln = /^\s*<a:ln\b(?:[^>]*\/>|[\s\S]*?<\/a:ln>)/.exec(inner)?.[0] ?? "";
        out = `${open}>${ln}${solid(want)}${inner.slice(ln.length)}</a:${tag}>`;
      }
      return paint(out, (c) => ink(c, over.fill, over.now));
    };
    // runs without properties get some first
    if (plain || (now && !readable(usualNow, now))) xml = xml.replace(/<a:(r|fld)\b[^>]*>(?!\s*<a:rPr\b)/g, (m) => m + "<a:rPr/>");
    return xml.replace(TEXT, run);
  }
  const lightText = (xml, plain) => (plain && lightness(plain) > 0.8) || [...xml.matchAll(TEXT)].some((m) => { const c = letters(m[0].replace(/<a:highlight>[\s\S]*?<\/a:highlight>/, "")); return c && lightness(c) > 0.8; });
  const fontColor = (styleXml) => { const f = /<a:fontRef\b[^>]*>([\s\S]*?)<\/a:fontRef>/.exec(styleXml); return f ? firstColor(f[1]) : null; };

  /** Text colour that the list style of a shape gives. */
  const listColor = (xml) => { const l = /<a:lstStyle>[\s\S]*?<\/a:lstStyle>/.exec(xml)?.[0], m = l && /<a:lvl1pPr\b[\s\S]*?<\/a:lvl1pPr>/.exec(l)?.[0]; return m ? letters(/<a:defRPr\b[\s\S]*?<\/a:defRPr>/.exec(m)?.[0] ?? "") : null; };
  /**
   * A shape or table cell: fillXml is the part that holds its fill, under what it stands on.
   * frozen: on a slide that stays as it is, nothing changes; the default colours of its text, which come from the
   * changed theme and master, are written out. (A function: the default colour of a shape, null: leave it.)
   * heir: the colour a placeholder takes over from its master, where that one was fitted to a background this text does
   * not stand on.
   */
  function container(xml, fillXml, styleXml = "", under = PAGE, frozen = null, forLight = false, heir = null) {
    const f = fillOf(fillXml, styleXml), plain = listColor(xml) ?? fontColor(styleXml);
    if (frozen) { const own = plain ?? frozen(xml), on = f?.fill ?? under.fill; return paint(own && on ? text(xml, { fill: on, now: on, same: true }, own) : xml, asIs); }
    if (!f) return text(xml, under, under.now ? plain ?? heir ?? (readable(usualNow, under.now) ? null : under.usual?.(xml) ?? null) : null);
    const { keep, fill, now } = groundOf(f, forLight || lightText(xml, plain), under), out = text(xml, { fill, now }, plain ?? heir);
    return keep ? paint(out, asIs) : out;
  }

  /** The new colour of a fill: a dark or strong one with light text was designed that way. A translucent one is mixed with what is under it. */
  const groundOf = (f, light, under = PAGE) => {
    const keep = light && lightness(f.fill) < 0.75, now = keep ? f.fill : f.grad ? mean(f.grad.map(asPaint)) : asPaint(f.fill), a = f.alpha ?? 1;
    return a > 0.98 ? { keep, fill: f.fill, now } : { keep, fill: mixed(under.fill ?? "FFFFFF", f.fill, a), now: mixed(under.now ?? toHex(mapper.bg), now, a) };
  };

  const NS = "p|xdr|dsp|wps|cdr";
  /**
   * Shapes in drawing order: one without a fill goes by the filled shape or the photo it lies on (a text box over a bar).
   * page.under: what lies there already, from the layout and the master; page.placeOf: position of a placeholder that has
   * none of its own. placed: gets what is drawn here, in the coordinates of the slide.
   */
  function shapes(xml, page, frozen = null, placed = [...(page.under ?? [])]) {
    const SHAPE = new RegExp(`<(?:${NS}):grpSp>|</(?:${NS}):grpSp>|<(${NS}):(sp|cxnSp|pic|graphicFrame|wsp)(?=[\\s>])[\\s\\S]*?</\\1:\\2>`, "g");
    const four = (b, off, ext) => { const o = new RegExp(`<a:${off}\\s+x="(-?\\d+)"\\s+y="(-?\\d+)"`).exec(b), e = new RegExp(`<a:${ext}\\s+cx="(\\d+)"\\s+cy="(\\d+)"`).exec(b); return o && e ? [o[1], o[2], e[1], e[2]].map(Number) : null; };
    let groups = [{ map: (r) => r }];
    const enter = (tag, at) => { // the place of a group, and its fill, for shapes that take it over
      const pr = new RegExp(`^${tag}\\s*(?:<(?:${NS}):nvGrpSpPr>[\\s\\S]*?</(?:${NS}):nvGrpSpPr>\\s*)?<(?:${NS}):grpSpPr\\b[^>]*>([\\s\\S]*?)</(?:${NS}):grpSpPr>`).exec(xml.slice(at, at + 6000))?.[1] ?? "";
      const up = groups.at(-1), to = four(pr, "off", "ext"), from = four(pr, "chOff", "chExt"), kx = to && from?.[2] ? to[2] / from[2] : 1, ky = to && from?.[3] ? to[3] / from[3] : 1;
      groups.push({ map: to && from ? ([x, y, w, h]) => up.map([to[0] + (x - from[0]) * kx, to[1] + (y - from[1]) * ky, w * kx, h * ky]) : up.map, fill: /<a:grpFill\b/.test(pr) ? up.fill : /<a:solidFill>[\s\S]*?<\/a:solidFill>/.exec(pr.replace(LINE, ""))?.[0] });
    };
    const leave = () => { if (groups.length > 1) groups.pop(); };
    const box = (b) => { const r = /<a:xfrm\b[^>]*\brot="(?!0")/.test(b) ? null : four(b, "off", "ext") ?? (/<p:ph\b/.test(b) ? page.placeOf?.(b) ?? null : null); return r && groups.at(-1).map(r); };
    const covers = (at, x, y) => x >= at[0] && x <= at[0] + at[2] && y >= at[1] && y <= at[1] + at[3];
    const partsOfShape = (b, ns) => { const part = (tag) => new RegExp(`<${ns}:${tag}\\b[\\s\\S]*?</${ns}:${tag}>`).exec(b)?.[0] ?? "", sp = part("spPr"), style = part("style"); return { sp, style, plain: listColor(b) ?? fontColor(style) }; };
    // light text that lies on shapes without text of their own: a panel or a veil below it was made dark for it
    const light = [];
    for (const m of xml.matchAll(SHAPE)) {
      const [b, ns, kind] = m;
      if (!ns) { if (b[1] === "/") leave(); else enter(b, m.index); continue; }
      if (kind !== "sp" && kind !== "wsp" || !/<a:t>[^<]*\S/.test(b)) continue;
      const { sp, style, plain } = partsOfShape(b, ns), at = !fillOf(sp, style) && box(b);
      if (at && lightText(b, plain ?? page.usual?.(b) ?? null)) light.push([m.index, at[0] + at[2] / 2, at[1] + at[3] / 2]);
    }
    groups = groups.slice(0, 1);
    return xml.replace(SHAPE, (b, ns, kind, index) => {
      if (!ns) { if (b[1] === "/") leave(); else enter(b, index); return b; }
      const at = box(b);
      if (kind === "graphicFrame") return b;
      const photo = page.picture?.(/<a:blip\b[^>]*\br:embed="([^"]+)"/.exec(b)?.[1]), faint = Number(/<a:alphaModFix\b[^>]*\bamt="(\d+)"/.exec(b)?.[1] ?? 100000) / 100000;
      const onPhoto = photo ? { fill: mixed(page.fill ?? "FFFFFF", photo, faint), now: mixed(page.now ?? toHex(mapper.bg), photo, faint), usual: page.usual } : PAGE;
      if (kind === "pic") { if (at) placed.push({ at, on: onPhoto }); return b; }
      if (groups.at(-1).fill) b = b.replace(/<a:grpFill\s*\/>/, () => groups.at(-1).fill);
      const { sp, style, plain } = partsOfShape(b, ns), f = fillOf(sp, style), x = at && at[0] + at[2] / 2, y = at && at[1] + at[3] / 2;
      const below = (!f || f.alpha < 0.98) && at ? placed.findLast((q) => covers(q.at, x, y)) : null, under = below?.on ?? page;
      const taken = /<p:ph\b/.test(b) ? page.usual?.(b) ?? null : null, bright = lightText(b, plain ?? taken) || !!f && !!at && !/<a:t>[^<]*\S/.test(b) && light.some(([k, lx, ly]) => k > index && covers(at, lx, ly));
      const out = container(b, sp, style, /<a:blipFill\b/.test(sp) ? onPhoto : under, frozen, bright, page.now && (f || under !== page) ? taken : null);
      if (f && at) { const g = groundOf(f, bright, under); if (!page.behind || !/<p:ph\b/.test(b)) placed.push({ at, on: { fill: g.fill, now: frozen ? g.fill : g.now, usual: page.usual } }); }
      else if (at && photo) placed.push({ at, on: onPhoto });
      return out;
    });
  }

  /**
   * Tables whose style is built into PowerPoint (the file only names it): its colours would come from the changed theme
   * and give light text on pale rows. The usual look (a strong header, banded rows) is written into the cells.
   */
  const NO_FILL = ["{2D5ABB26-0587-4C30-8999-92F81FD0307C}", "{5940675A-B579-460E-94D1-54222C63F5DA}"];
  const ACCENT = { "{21E4AEA4-8DFA-4A89-87EB-49C32662AFE0}": 2, "{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}": 3, "{00A15C55-8517-42AA-B614-E9B94910E393}": 4, "{7DF18680-E054-41AD-8BC1-D1AEF772440D}": 5, "{93296810-A885-4BE3-A3E7-6D5BEEA58F35}": 6 };
  /** A table cell with a fill of its own: [cell, its properties]. */
  const withFill = (cell, props, fill) => {
    const open = /^<a:tcPr\b[^>]*?(?=\/?>)/.exec(props)?.[0] ?? "<a:tcPr", inner = !props || props.endsWith("/>") ? "" : props.slice(open.length + 1, props.lastIndexOf("</"));
    const lines = /^(?:\s*<a:(ln\w+|cell3D)\b(?:[^>]*\/>|[\s\S]*?<\/a:\1>))*/.exec(inner)[0], now = `${open}>${lines}${fill}${inner.slice(lines.length)}</a:tcPr>`;
    return [props ? cell.replace(props, () => now) : cell.replace("</a:tc>", () => now + "</a:tc>"), now];
  };
  const TBL_PART = /<a:(wholeTbl|band[12][HV]|lastCol|firstCol|lastRow|[sn][ew]Cell|firstRow)>[\s\S]*?<\/a:\1>/g;
  /** A part of a table style: { g (its fill), none (it says that there is none), own (its text colour), light (has light text) } */
  const tablePart = (b, base) => {
    const own = tableText(b), cell = /<a:tcStyle>[\s\S]*?<\/a:tcStyle>/.exec(b)?.[0].replace(/<a:tcBdr>[\s\S]*?<\/a:tcBdr>/, "") ?? "", g = fillOf(cell);
    return { own, g, none: !g && /<a:noFill\b/.test(cell), light: lightness(own ?? base ?? "000000") > 0.8 };
  };
  const styleParts = new Map();
  const partsOf = (known, id) => {
    if (!styleParts.has(id)) {
      const xml = known.slice(known.indexOf(`styleId="${id}"`)), end = xml.indexOf("</a:tblStyle>"), parts = {};
      let base = null;
      for (const m of (end < 0 ? xml : xml.slice(0, end)).matchAll(TBL_PART)) { parts[m[1]] = tablePart(m[0], base); if (m[1] === "wholeTbl") base = parts.wholeTbl.own; }
      styleParts.set(id, parts);
    }
    return styleParts.get(id);
  };
  function tables(xml, known, page, frozen) {
    return xml.replace(/<a:tbl>[\s\S]*?<\/a:tbl>/g, (tbl) => {
      const pr = /<a:tblPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:tblPr>)/.exec(tbl)?.[0] ?? "", id = /<a:tableStyleId>\s*([^<\s]*)/.exec(pr)?.[1], on = (k) => new RegExp(`\\b${k}="(?:1|true)"`).test(pr);
      const accent = "accent" + (ACCENT[id] ?? 1), builtIn = !!id && !known.includes(`styleId="${id}"`) && !NO_FILL.includes(id);
      const parts = !builtIn && id && known.includes(`styleId="${id}"`) ? partsOf(known, id) : null, rows = (tbl.match(/<a:tr\b/g) ?? []).length;
      let r = -1;
      return tbl.replace(/<a:tr\b[\s\S]*?<\/a:tr>/g, (row) => {
        r++;
        let c = -1;
        const cols = parts || builtIn ? (row.match(/<a:tc\b/g) ?? []).length : 0;
        return row.replace(/<a:tc\b[\s\S]*?<\/a:tc>/g, (cell) => {
          c++;
          let props = /<a:tcPr\b[^>]*?(?:\/>|>[\s\S]*?<\/a:tcPr>)/.exec(cell)?.[0] ?? "", style = "";
          if (builtIn && !FILL.test(props.replace(LINE, ""))) {
            const head = (on("firstRow") && r === 0) || (on("firstCol") && c === 0) || (on("lastRow") && r === rows - 1) || (on("lastCol") && c === cols - 1), band = on("bandRow") && (r - (on("firstRow") ? 1 : 0)) % 2 === 0;
            const fill = `<a:solidFill><a:schemeClr val="${accent}">${head ? "" : `<a:tint val="${band ? 40000 : 20000}"/>`}</a:schemeClr></a:solidFill>`;
            [cell, props] = withFill(cell, props, fill); style = `<a:fontRef idx="minor"><a:schemeClr val="${head ? "lt1" : "dk1"}"/></a:fontRef>`;
          }
          let under = page;
          if (parts) { // what the style of the table gives this cell
            const odd = (n, first) => (n - (on(first) ? 1 : 0)) % 2;
            let color = null;
            for (const k of ["wholeTbl", on("bandCol") && (odd(c, "firstCol") ? "band2V" : "band1V"), on("bandRow") && (odd(r, "firstRow") ? "band2H" : "band1H"), on("lastCol") && c === cols - 1 && "lastCol", on("firstCol") && c === 0 && "firstCol", on("lastRow") && r === rows - 1 && "lastRow", on("firstRow") && r === 0 && "firstRow"]) {
              const q = k && parts[k];
              if (q) { if (q.g) under = groundOf(q.g, q.light, under); else if (q.none) under = page; color = q.own ?? color; }
            }
            if (FILL.test(props.replace(LINE, "")) && !fillOf(props)) under = page; // "no fill" by hand
            // on a slide that stays, the cells get the original look of the style, which is changed
            if (frozen && under !== page && !FILL.test(props.replace(LINE, ""))) [cell, props] = withFill(cell, props, `<a:solidFill><a:srgbClr val="${under.fill}"/></a:solidFill>`);
            if (frozen && !color) color = usualOwn();
            if (color) style = `<a:fontRef idx="minor"><a:srgbClr val="${color}"/></a:fontRef>`;
          }
          return container(cell, props, style, under, frozen);
        });
      });
    });
  }

  /** A chart that says nothing about its text, with an entry for it. */
  const withChartText = (xml) => {
    const m = /<\/c:chart>\s*(?:<c:spPr\b[\s\S]*?<\/c:spPr>|<c:spPr\s*\/>)?/.exec(xml), at = m && m.index + m[0].length;
    return !m || /^\s*<c:txPr\b/.test(xml.slice(at)) ? xml : `${xml.slice(0, at)}<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr/></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>${xml.slice(at)}`;
  };

  return {
    /** The hex of the first colour in a fragment, as the author saw it. */
    firstColor, fillOf, fontColor,
    /** Rewrite the colours of a fragment. map: a colour as the author saw it -> the new one. */
    paint: (xml, map) => paint(xml, map).replaceAll(DONE, ""),
    /** Colour of a slide background, as the author saw it. */
    background: (xml) => { const c = colorsIn(xml); return !c.length ? null : /<a:gradFill\b/.test(xml) ? mean(c) : c[0]; },
    /** Is there light text that does not stand on a filled shape? */
    lightOnPage: (xml) => [...xml.matchAll(new RegExp(`<(${NS}):sp(?=[\\s>])[\\s\\S]*?</\\1:sp>`, "g"))].some(([b, ns]) => !fillOf(new RegExp(`<${ns}:spPr\\b[\\s\\S]*?</${ns}:spPr>`).exec(b)?.[0] ?? "", new RegExp(`<${ns}:style>[\\s\\S]*?</${ns}:style>`).exec(b)?.[0] ?? "") && lightText(b, null)),
    /** Text colour that text of this theme has by itself ("tx1"), and the one of the first level of a list style. */
    usual: usualOwn, levelColor: (xml) => { const m = /<a:lvl1pPr\b[\s\S]*?<\/a:lvl1pPr>/.exec(xml)?.[0]; return m ? letters(/<a:defRPr\b[\s\S]*?<\/a:defRPr>/.exec(m)?.[0] ?? "") : null; },
    /** The filled shapes and photos of a layout or a master, which lie below those of its slides (see shapes()). Placeholders are not drawn there. */
    ground: (xml, page) => { const placed = []; shapes(xml, { ...page, behind: true }, null, placed); return placed; },
    /** Make every colour explicit without changing it. page: the background. usual: the text colour of a shape without one (see container). */
    freeze(xml, known = "", page = PAGE, usual = usualOwn) {
      xml = tables(shapes(xml, { ...page, usual }, usual), known, page, usual);
      if (/<c:chartSpace\b/.test(xml) && page.fill) xml = text(withChartText(xml), { ...page, same: true }, usual(""));
      return paint(xml, asIs).replaceAll(DONE, "");
    },
    /** @param page { fill, now, usual (see freeze), picture (mean colour of a picture that keeps its colours, by its id) }: the background, fill and now when it is not the usual one. known: the part with the table styles. */
    recolor(xml, page = PAGE, known = "") {
      xml = xml.replace(/<p:bg>[\s\S]*?<\/p:bg>/, (b) => (page.now && !/<a:gradFill\b/.test(b) ? paint(b, () => page.now) : paint(b, page.now && page.now === page.fill ? asIs : surface)));
      // shadows stay dark: a light one would be a glow
      xml = xml.replace(/<a:(outerShdw|innerShdw|prstShdw)\b[\s\S]*?<\/a:\1>/g, (b) => paint(b, asIs));
      // the area of a chart, and the area inside its axes
      const area = /<\/c:chart>\s*<c:spPr\b[\s\S]*?<\/c:spPr>/.exec(xml)?.[0], f = area && fillOf(area);
      if (f) {
        const keep = lightness(f.fill) < 0.75 && lightText(xml.replace(/<c:dLbls>[\s\S]*?<\/c:dLbls>/g, ""), null), now = keep ? f.fill : asPaint(f.fill);
        xml = xml.replace(area, () => paint(area, keep ? asIs : asPaint));
        page = f.alpha < 0.98 ? groundOf(f, keep, page) : { fill: f.fill, now };
        if (/<c:txPr>/.test(xml.slice(xml.lastIndexOf("</c:spPr>")))) xml = xml.replace(/<a:defRPr\b[^>]*\/>/g, (m) => m.replace(/\/>$/, "></a:defRPr>"));
      }
      if (page.now && /<c:chartSpace\b/.test(xml)) xml = withChartText(xml);
      xml = tables(shapes(xml, page), known, page, null);
      // table styles: the text of each part goes by the fill of that part
      xml = xml.replace(/<a:tblStyle\b[\s\S]*?<\/a:tblStyle>/g, (style) => {
        const whole = /<a:wholeTbl>[\s\S]*?<\/a:wholeTbl>/.exec(style)?.[0] ?? "", base = tableText(whole);
        return style.replace(TBL_PART, (b) => {
          const { own, g, light } = tablePart(b, base), { keep = false, now = null, fill = null } = g ? groundOf(g, light) : {};
          let out = b.replace(/<a:tcTxStyle\b[\s\S]*?<\/a:tcTxStyle>/, (t) => paint(t, (c) => ink(c, fill, now)));
          const want = g && !own ? ink(base, fill, now) : null;
          if (want && !readable(ink(base, null), now)) out = out.replace(/<a:tcTxStyle\b([^>]*?)(?:\/>|>([\s\S]*?)<\/a:tcTxStyle>)/, (_, a, i = "") => `<a:tcTxStyle${a}>${i}<a:srgbClr val="${DONE}${want}"/></a:tcTxStyle>`);
          return keep ? out.replace(/<a:tcStyle>[\s\S]*?<\/a:tcStyle>/, (t) => paint(t, asIs)) : out;
        });
      });
      // text outside of shapes and tables: charts, and the text styles of a master
      let rest = "", at = 0;
      for (const m of xml.matchAll(new RegExp(`<(${NS}):(sp|cxnSp|wsp)(?=[\\s>])[\\s\\S]*?</\\1:\\2>|<a:tbl>[\\s\\S]*?</a:tbl>|<a:tblStyle\\b[\\s\\S]*?</a:tblStyle>`, "g"))) { rest += text(xml.slice(at, m.index), page) + m[0]; at = m.index + m[0].length; }
      xml = rest + text(xml.slice(at), page);
      return paint(xml, asPaint).replaceAll(DONE, "");
    },
    /** The theme part itself: for everything that uses theme colours without naming them. */
    theme: (xml) => scheme(xml).replace(/<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>[\s\S]*?<\/a:\1>/g, (m, slot) => {
      const c = "#" + theme[slot];
      const rgb = slot === "hlink" && mapper.link ? mapper.link : /^dk|link/i.test(slot) ? mapper.mapText(hexToRgb(c)) : mapper.mapPaint(hexToRgb(c));
      return `<a:${slot}><a:srgbClr val="${toHex(rgb)}"/></a:${slot}>`;
    }) + xml.slice(scheme(xml).length),
  };
}
