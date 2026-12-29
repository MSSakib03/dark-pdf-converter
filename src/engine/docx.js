// DOCX -> Dark DOCX: rewrites WordprocessingML / DrawingML colours. Layout is untouched, so Word
// (or any DOCX app) lays the document out exactly as before.
//
//   const { bytes, report } = convertDocx(mupdf, fflate, inputBytes, { theme });

import { contrast, createMapper, hexToRgb, rgbToHex } from "./color.js";
import { drawingRecolorer, officeColors, parseTheme } from "./drawing.js";
import { cssColor, htmlRecolorer } from "./css.js";
import { onPaper, recolorMedia } from "./media.js";
import { partName } from "./xml.js";
import { ConversionError } from "./errors.js";

const HIGHLIGHT = { yellow: "FFFF00", green: "00FF00", cyan: "00FFFF", magenta: "FF00FF", blue: "0000FF", red: "FF0000", darkBlue: "000080", darkCyan: "008080", darkGreen: "008000", darkMagenta: "800080", darkRed: "800000", darkYellow: "808000", darkGray: "808080", lightGray: "C0C0C0", black: "000000", white: "FFFFFF" };
// CT_RPr is an ordered sequence: these are the elements that must come after <w:color> / <w:shd>.
const AFTER_COLOR = /<w:(?:spacing|w|kern|position|sz|szCs|highlight|u|effect|bdr|shd|fitText|vertAlign|rtl|cs|em|lang|eastAsianLayout|specVanish|oMath|rPrChange)\b|<w14:/;
const AFTER_SHD = /<w:(?:fitText|vertAlign|rtl|cs|em|lang|eastAsianLayout|specVanish|oMath|rPrChange)\b|<w14:/;
const insertBefore = (props, after, el) => { const m = after.exec(props); return m ? props.slice(0, m.index) + el + props.slice(m.index) : props + el; };
const PARTS = /^word\/(document\d*|styles\d*|stylesWithEffects\d*|header\d*|footer\d*|footnotes\d*|endnotes\d*|numbering\d*|comments\d*)\.xml$/, STYLES = /^word\/styles(?:WithEffects)?\d*\.xml$/;
const HEX = /^[0-9A-Fa-f]{6}$/;
const attr = (el, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(el ?? "")?.[1];
/** The current properties only: a tracked change (<w:...PrChange>) holds the previous ones. */
const current = (block) => { const cut = block.search(/<w:(?:tcPrChange|pPrChange|rPrChange|tblPrChange)\b/); return cut < 0 ? block : block.slice(0, cut); };
const element = (block, tag) => new RegExp(`<w:${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</w:${tag}>)`).exec(block)?.[0] ?? "";
const hexOf = (el, name) => { const v = attr(el, name); return HEX.test(v ?? "") ? v : null; };
/** The shading a block sets: six digits, "none" (switched off by hand), or null when it says nothing. */
const ownShading = (block) => { const el = element(current(block), "shd"); return hexOf(el, "w:fill") ?? (el ? "none" : null); };
const visible = (fill) => (fill === "none" ? null : fill ?? null), shading = (block) => visible(ownShading(block));
/** The run properties of the paragraph mark, with those of before a tracked change in them. */
const markOf = (pPr) => {
  const cut = pPr.search(/<w:pPrChange\b/), s = cut < 0 ? pPr : pPr.slice(0, cut), at = s.search(/<w:rPr(?=[\s>\/])/);
  if (at < 0) return "";
  let depth = 0;
  for (const m of s.slice(at).matchAll(/<(\/?)w:rPr(?=[\s>\/])[^>]*?(\/?)>/g)) { if (!m[2]) depth += m[1] ? -1 : 1; if (!depth) return s.slice(at, at + m.index + m[0].length); }
  return "";
};
/** What a set of run properties says: { color (undefined: nothing, null: automatic), fill (a highlight lies over a shading) }. */
const runLook = (inner) => {
  const now = current(inner), col = /<w:color\b[^>]*>/.exec(now)?.[0], hl = HIGHLIGHT[attr(/<w:highlight\b[^>]*>/.exec(now)?.[0], "w:val")] ?? null;
  return { color: col ? hexOf(col, "w:val") : undefined, fill: hl ?? shading(now) };
};

/**
 * @param {any} mupdf
 * @param {any} fflate
 * @param {Uint8Array} input
 * @param {{ theme: {bg: string, text: string}, imageMode?: "smart"|"keep",
 *           onProgress?: (p: {page: number, total: number, stage: string}) => void }} options
 */
export function convertDocx(mupdf, fflate, input, { theme, imageMode = "smart", photoDim = 1, onProgress = (_p) => {} }) {
  const t0 = Date.now();
  let files;
  if (input[0] === 0xd0 && input[1] === 0xcf) throw new ConversionError("unsupported", "This is an old .doc file or a password-protected Word document. Save it in Word as an unprotected .docx file first.");
  try { files = fflate.unzipSync(input); } catch { throw new ConversionError("corrupt", "This file could not be opened as a DOCX document."); }
  // the main part is usually word/document.xml, but some producers use another name (word/document2.xml)
  const rels = files["_rels/.rels"] ? new TextDecoder().decode(files["_rels/.rels"]) : "";
  const relTarget = (/<Relationship\b[^>]*\/officeDocument"[^>]*>/.exec(rels)?.[0].match(/\bTarget="\/?([^"]+)"/) ?? [])[1];
  const MAIN = relTarget && /^word\/.+\.xml$/.test(relTarget) && files[relTarget] ? relTarget : "word/document.xml";
  if (!files[MAIN]) throw new ConversionError("corrupt", "This file is not a Word (DOCX) document.");

  const mapper = createMapper(theme);
  const stats = { color: 0, fill: 0, border: 0, highlight: 0, drawing: 0, images: 0 };
  const hex = (rgb) => rgbToHex(rgb).slice(1);
  const { ink, surface, readable, paint, text: textHex } = officeColors(mapper);
  const borderAuto = hex(mapper.bg.map((v, i) => v + (mapper.text[i] - v) * 0.55));
  const dec = new TextDecoder(), enc = new TextEncoder();

  // a colour that was worked out from what is around it: recolor() leaves it alone
  const KEEP = "\u0002"; // a character that cannot occur in an XML file

  /** <w:styles .../> without content -> with an end tag, so that something can be put into it. */
  const openRoot = (xml) => xml.replace(/<(w:(?:styles|settings|numbering))\b([^>]*?)\s*\/>\s*$/, "<$1$2></$1>");
  /** Patterned shading ("solid", "pct15", stripes) as the plain colour it gives: its pattern colour is mostly automatic (black). */
  const flattenShading = (xml) => xml.replace(/<w:shd\b[^>]*>/g, (el) => {
    const get = (k) => new RegExp(`\\bw:${k}="([^"]*)"`).exec(el)?.[1] ?? "", val = get("val");
    const share = val === "solid" ? 1 : /^pct\d+$/.test(val) ? Number(val.slice(3)) / 100 : /^thin/.test(val) ? 0.25 : /(Stripe|Cross)$/.test(val) ? 0.5 : 0;
    if (!share) return el;
    const color = (v, auto) => hexToRgb("#" + (/^[0-9A-Fa-f]{6}$/.test(v) ? v : auto)), fg = color(get("color"), "000000"), bg = color(get("fill"), "FFFFFF");
    return `<w:shd w:val="clear" w:color="auto" w:fill="${hex(bg.map((v, i) => v + (fg[i] - v) * share))}"${el.endsWith("/>") ? "/>" : ">"}`;
  });
  // original theme colours, for shapes
  const themeName = Object.keys(files).find((f) => /^word\/theme\/theme\d*\.xml$/.test(f)), themeXml = themeName ? dec.decode(files[themeName]) : "";
  const draw = drawingRecolorer({ mapper, theme: parseTheme(themeXml) });
  const drawn = (xml, map) => draw.paint(xml, (c) => KEEP + map(c));

  // pictures first: text on a photo, which keeps its colours, goes by its mean colour. Written at the end
  const media = { ...files }, photos = new Map(), stay = new Set();
  stats.images = recolorMedia(mupdf, media, /^word\/media\//, { mapper, imageMode, photoDim, svg: htmlRecolorer(theme).svg, photos });
  /** Mean colour of the photo behind an id of a part, null for other pictures. */
  const pictureOf = (part) => { const rels = files[part.replace(/([^/]+)$/, "_rels/$1.rels")], xml = rels ? dec.decode(rels) : ""; return (id) => { const t = id && new RegExp(`<Relationship\\b[^>]*\\bId="${id}"[^>]*>`).exec(xml)?.[0].match(/\bTarget="([^"]+)"/)?.[1]; return t ? photos.get(partName(t, part)) ?? null : null; }; };
  /** The new colour of what is under a text: a photo stays. */
  const groundNow = (fill) => (stay.has(fill) ? fill : surface(fill));

  // ---- styles: what a paragraph, a run or a part of a table looks like without properties of its own ----
  const stylesName = Object.keys(files).find((f) => /^word\/styles\d*\.xml$/.test(f)) ?? "word/styles.xml";
  const plain = (xml) => flattenShading(openRoot(xml).replace(/\s+w:theme(Color|Tint|Shade|Fill|FillTint|FillShade)="[^"]*"/g, ""));
  const styles = new Map(), CONDITIONS = ["wholeTable", "band1Vert", "band2Vert", "band1Horz", "band2Horz", "lastCol", "firstCol", "lastRow", "firstRow"];
  let defaults = { color: null, para: null };
  {
    const xml = files[stylesName] ? plain(dec.decode(files[stylesName])) : "";
    defaults = { color: runLook(element(element(xml, "rPrDefault"), "rPr")).color ?? null, para: null };
    for (const [block] of xml.matchAll(/<w:style\b[\s\S]*?<\/w:style>/g)) {
      const id = attr(block, "w:styleId"), cut = block.indexOf("<w:tblStylePr"), head = cut < 0 ? block : block.slice(0, cut), type = attr(block, "w:type"), parts = {};
      for (const [b] of block.matchAll(/<w:tblStylePr\b[\s\S]*?<\/w:tblStylePr>/g)) parts[attr(b, "w:type")] = { fill: ownShading(element(b, "tcPr")), color: runLook(element(b, "rPr").replace(element(b, "tcPr"), "")).color };
      const pPr = element(head, "pPr"), run = runLook(element(head.replace(pPr, ""), "rPr"));
      parts.wholeTable ??= { fill: ownShading(element(head, "tcPr")) ?? ownShading(element(head, "tblPr")), color: run.color };
      styles.set(type + ":" + id, { base: attr(element(head, "basedOn"), "w:val"), fill: type === "character" ? run.fill : ownShading(pPr.replace(element(pPr, "rPr"), "")), over: type === "character" ? null : run.fill, color: run.color, number: /<w:numPr\b/.test(pPr) || undefined, parts });
      if (type === "paragraph" && /w:default="(?:1|true)"/.test(/^<w:style\b[^>]*>/.exec(block)[0])) defaults.para = id;
    }
  }
  /** A property of a style, or of the styles it is based on. */
  const styled = (type, id, get) => { for (let s = styles.get(type + ":" + id), k = 0; s && k < 20; s = styles.get(type + ":" + s.base), k++) { const v = get(s); if (v !== undefined && v !== null) return v; } return null; };
  /** The new colour of a style's text, for text that takes it over. */
  const newColor = (color, fill) => (color ? ink(color, fill) : fill && !readable(textHex, groundNow(fill)) ? ink(null, fill, groundNow(fill)) : textHex);

  const COLOR_EL = /<w:color\b[^>]*?\/>/;
  /**
   * Run properties with the colour they need where they are. where: { fill (under the run), color (from the styles),
   * from (the fill that style colour was made for), auto (the colour of automatic text there, null: black) }
   */
  const fitRun = (inner, where) => {
    const cut = inner.indexOf("<w:rPrChange"), tail = cut < 0 ? "" : inner.slice(cut), look = runLook(inner), own = look.fill, fill = own ?? where.fill;
    let head = cut < 0 ? inner : inner.slice(0, cut);
    const now = fill && groundNow(fill), named = look.color !== undefined, seen = (named ? look.color : where.color) ?? where.auto ?? null;
    if (own) { // the fixed palette of highlights has no dark colours: they become shading
      if (/<w:highlight\b/.test(head)) stats.highlight++;
      head = head.replace(/<w:highlight\b[^>]*\/>/, "").replace(/<w:shd\b[^>]*?(?:\/>|>\s*<\/w:shd>)/, "");
      head = insertBefore(head, AFTER_SHD, `<w:shd w:val="clear" w:color="auto" w:fill="${KEEP}${now}"/>`);
    }
    const mapped = ink(seen, fill, now), inherited = where.auto && !where.color ? null : newColor(where.color, where.from);
    // written only where the styles do not give a readable colour already
    if (named || !inherited || (fill && !readable(inherited, now))) {
      const el = `<w:color w:val="${KEEP}${mapped}"/>`, old = COLOR_EL.exec(head)?.[0];
      stats.color++;
      head = old ? head.replace(old, el) : insertBefore(head, AFTER_COLOR, el);
    }
    // an underline with a colour of its own, and Word 2010+ effects, which override w:color
    head = head.replace(/(<w:u\b[^>]*?\bw:color=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => `${pre}${KEEP}${ink(v, fill, now)}"`)
      .replace(/<w14:text(Fill|Outline)\b[\s\S]*?<\/w14:text\1>/g, (b) => b.replace(/(<w14:srgbClr\s+w14:val=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => `${pre}${KEEP}${ink(v, fill, now)}"`));
    return head + tail;
  };

  /** Rows and cells of every table of a part, in the order the tables start: for "last row" and "last column". */
  function tableSizes(xml) {
    const sizes = [], open = [];
    for (const m of xml.matchAll(/<(\/?)w:(tbl|tr|tc)(?=[\s>])[^>]*>/g)) {
      const t = open.at(-1);
      if (m[2] === "tbl") { if (m[1]) open.pop(); else { const n = { rows: 0, cells: [] }; sizes.push(n); open.push(n); } }
      else if (!m[1] && t) { if (m[2] === "tr") { t.rows++; t.cells.push(0); } else t.cells[t.rows - 1]++; }
    }
    return sizes;
  }
  /** What the style of a table gives one of its cells. */
  function cellStyle(t) {
    if (!t.style) return { fill: null, color: undefined };
    const r = t.row, c = t.cell, on = t.look, is = {
      wholeTable: true, firstRow: on.firstRow && r === 0, lastRow: on.lastRow && r === t.size.rows - 1, firstCol: on.firstColumn && c === 0, lastCol: on.lastColumn && c === t.size.cells[r] - 1,
      band1Horz: !on.noHBand && (r - (on.firstRow ? 1 : 0)) % 2 === 0, band2Horz: !on.noHBand && (r - (on.firstRow ? 1 : 0)) % 2 === 1,
      band1Vert: !on.noVBand && (c - (on.firstColumn ? 1 : 0)) % 2 === 0, band2Vert: !on.noVBand && (c - (on.firstColumn ? 1 : 0)) % 2 === 1,
    };
    let fill = null, color;
    for (const k of CONDITIONS) if (is[k]) { fill = styled("table", t.style, (s) => s.parts[k]?.fill) ?? fill; color = styled("table", t.style, (s) => s.parts[k]?.color) ?? color; }
    return { fill, color };
  }
  const tableLook = (pr) => {
    const el = element(pr, "tblLook"), bits = parseInt(attr(el, "w:val") ?? "0", 16) || 0, flag = (name, bit) => { const v = attr(el, "w:" + name); return v === undefined ? !!(bits & bit) : v === "1" || v === "true"; };
    return { firstRow: flag("firstRow", 0x20), lastRow: flag("lastRow", 0x40), firstColumn: flag("firstColumn", 0x80), lastColumn: flag("lastColumn", 0x100), noHBand: flag("noHBand", 0x200), noVBand: flag("noVBand", 0x400) };
  };

  /** A VML colour ("#fc0", "yellow", "white [3201]") -> six digits, or null. */
  const vmlColor = (v) => { const c = cssColor((v ?? "").replace(/\s*\[[^\]]*\]\s*$/, "").trim()); return c && hex(c.rgb); };
  /**
   * Text boxes without a fill that lie on a filled shape or a photo (cover pages): { over: start of a text box -> what
   * it lies on, under: starts of the shapes that have such text }. Only for places that can be compared: on the same
   * page, at the same paragraph, or in the same group.
   */
  function layers(xml, pictureOf) {
    const over = new Map(), under = new Set(), items = [];
    if (!/<wps:wsp[\s>]/.test(xml)) return { over, under };
    const twips = (tag, name, other) => (Number(attr(new RegExp(`<w:${tag}\\b[^>]*>`).exec(xml)?.[0], "w:" + name)) || other) * 635;
    const width = twips("pgSz", "w", 12240), height = twips("pgSz", "h", 15840), left = twips("pgMar", "left", 1440), top = twips("pgMar", "top", 1440), right = twips("pgMar", "right", 1440), bottom = twips("pgMar", "bottom", 1440);
    const four = (b, off, ext) => { const o = new RegExp(`<a:${off}\\s+x="(-?\\d+)"\\s+y="(-?\\d+)"`).exec(b), e = new RegExp(`<a:${ext}\\s+cx="(\\d+)"\\s+cy="(\\d+)"`).exec(b); return o && e ? [o[1], o[2], e[1], e[2]].map(Number) : null; };
    /** One direction of an anchor: [distance, whether it is from the page]. */
    const place = (b, dir, size, total, before, after) => {
      const el = new RegExp(`<wp:position${dir}\\b[^>]*>([\\s\\S]*?)</wp:position${dir}>`).exec(b), from = attr(el?.[0], "relativeFrom"), at = /<wp:posOffset>\s*(-?\d+)/.exec(el?.[1] ?? "")?.[1], align = /<wp:align>\s*(\w+)/.exec(el?.[1] ?? "")?.[1];
      const pct = /<wp14:pctPos[HV]Offset>\s*(-?\d+)/.exec(el?.[1] ?? "")?.[1];
      const [start, room] = /^(left|top)Margin$/.test(from) ? [0, before] : /^(right|bottom)Margin$/.test(from) ? [total - after, after] : from === "page" ? [0, total] : from === "margin" || from === "column" ? [before, total - before - after] : from === "paragraph" ? [0, null] : [null, null];
      if (start === null) return null;
      const d = at !== undefined ? Number(at) : pct !== undefined && room !== null ? (room * Number(pct)) / 100000 : room === null ? null : /^(left|top|inside)$/.test(align) ? 0 : align === "center" ? (room - size) / 2 : /^(right|bottom|outside)$/.test(align) ? room - size : null;
      return d === null ? null : [start + d, from !== "paragraph"];
    };
    let page = 0, para = 0, no = 0, now = null, maps = [];
    for (const m of xml.matchAll(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>|<wps:txbx\b[\s\S]*?<\/wps:txbx>|<wp:(?:anchor|inline)\b[^>]*>|<\/wp:(?:anchor|inline)>|<wpg:(?:grpSp|wgp)>|<\/wpg:(?:grpSp|wgp)>|<wps:wsp[\s>]|<pic:pic[\s>]|<w:p[\s>]|<w:br\b[^>]*w:type="page"|<w:lastRenderedPageBreak\b|<w:sectPr\b/g)) {
      const t = m[0], at = m.index;
      if (/^<w:p[\s>]/.test(t)) para++;
      else if (/^<w:(br|last|sect)/.test(t)) page++;
      else if (/^<wp:/.test(t)) {
        const head = xml.slice(at, at + 3000), e = /<wp:extent\s+cx="(\d+)"\s+cy="(\d+)"/.exec(head), w = Number(e?.[1]), h = Number(e?.[2]);
        const inline = t.startsWith("<wp:inline"), x = inline ? [0] : place(head, "H", w, width, left, right), y = inline ? [0] : place(head, "V", h, height, top, bottom);
        now = e ? { rect: x && y ? [x[0], y[0], w, h] : [0, 0, w, h], key: inline || !x || !y ? "own" + no++ : y[1] ? "page" + page : "para" + para, z: (/\bbehindDoc="(?:1|true)"/.test(t) ? -1e12 : 0) + (Number(attr(t, "relativeHeight")) || 0) } : null;
        maps = [];
      } else if (/^<\/wp:/.test(t)) now = null;
      else if (/^<\/wpg:/.test(t)) maps.pop();
      else if (!now) continue;
      else if (/^<wpg:/.test(t)) {
        const pr = /<wpg:grpSpPr\b[^>]*>([\s\S]*?)<\/wpg:grpSpPr>/.exec(xml.slice(at, at + 3000))?.[1] ?? "", up = maps.at(-1), to = up ? four(pr, "off", "ext") : now.rect, from = four(pr, "chOff", "chExt") ?? (up ? null : [0, 0, now.rect[2], now.rect[3]]), up1 = up ?? ((r) => r);
        const kx = to && from?.[2] ? to[2] / from[2] : 1, ky = to && from?.[3] ? to[3] / from[3] : 1;
        maps.push(to && from ? ([x, y, w, h]) => up1([to[0] + (x - from[0]) * kx, to[1] + (y - from[1]) * ky, w * kx, h * ky]) : up1);
      } else if (/^<(wps|pic):/.test(t)) {
        const pic = t.startsWith("<pic"), rest = xml.slice(at, xml.indexOf(pic ? "</pic:pic>" : "</wps:wsp>", at)), cut = rest.indexOf("<wps:txbx"), own = cut < 0 ? rest : rest.slice(0, cut), box = maps.length ? four(own, "off", "ext") : now.rect, rect = box && (maps.at(-1)?.(box) ?? box);
        if (!rect || /<a:xfrm\b[^>]*\brot="(?!0")/.test(own)) continue;
        let fill = null;
        if (pic) { fill = pictureOf(/\br:embed="([^"]+)"/.exec(own)?.[1]); if (fill) stay.add(fill); }
        else { const f = draw.fillOf(/<wps:spPr\b[\s\S]*?<\/wps:spPr>/.exec(own)?.[0] ?? "", /<wps:style>[\s\S]*?<\/wps:style>/.exec(own)?.[0] ?? ""); fill = f && f.alpha >= 0.5 ? f.fill : null; }
        const text = !fill && /<w:t(?:\s[^>]*)?>[^<]*[^\s<]/.test(rest);
        if (text || (fill && Math.min(rect[2], rect[3]) > 150000)) items.push({ at, key: now.key, z: now.z, rect, text, fill, pic });
      }
    }
    items.forEach((t, i) => {
      if (!t.text) return;
      const x = t.rect[0] + t.rect[2] / 2, y = t.rect[1] + t.rect[3] / 2;
      let best = null;
      items.forEach((q, k) => { if (q.fill && q.key === t.key && (q.z < t.z || (q.z === t.z && k < i)) && x >= q.rect[0] && x <= q.rect[0] + q.rect[2] && y >= q.rect[1] && y <= q.rect[1] + q.rect[3] && (!best || q.z >= best.z)) best = q; });
      if (best) { over.set(t.at, best.fill); if (!best.pic) under.add(best.at); }
    });
    return { over, under };
  }
  /**
   * Document parts: every run is looked at together with what lies under it (its shading, its paragraph, table cell,
   * text box) and with the styles it takes its colour from.
   */
  function fitText(xml, name) {
    const { over, under } = layers(xml, pictureOf(name));
    // light text typed over a shape behind the text (letterheads, side bars): such a shape stays dark, too
    const light = [...xml.matchAll(/<w:color\b[^>]*\bw:val="([0-9A-Fa-f]{6})"/g)].some((m) => contrast(hexToRgb("#" + m[1]), [1, 1, 1]) < 1.6);
    const behind = (at) => light && /\bbehindDoc="(?:1|true)"/.test(xml.slice(xml.lastIndexOf("<wp:anchor", at), at));
    const sizes = tableSizes(xml), tables = [], paras = [], boxes = [];
    const around = []; // the open tables and text boxes together, outermost first
    const enter = (list, x) => { list.push(x); around.push(x); }, leave = (list) => { const k = around.lastIndexOf(list.pop()); if (k >= 0) around.splice(k, 1); };
    let tableNo = 0;
    const TOKEN = new RegExp([
      "<w:tbl(?=[\\s>])[^>]*>|</w:tbl>|<w:tr(?=[\\s>])[^>]*>|<w:tc(?=[\\s>])[^>]*>|</w:tc>|<w:p(?=[\\s>/])[^>]*>|</w:p>",
      "<w:(?:tblPr|tcPr|pPr)>[\\s\\S]*?</w:(?:tblPr|tcPr|pPr)>",
      "(<w:r(?=[\\s>])[^>]*>\\s*|<m:r(?=[\\s>])[^>]*>\\s*(?:<m:rPr>[\\s\\S]*?</m:rPr>\\s*|<m:rPr\\s*/>\\s*)?)(?:<w:rPr>([\\s\\S]*?)</w:rPr>|<w:rPr\\s*/>)?",
      "<wps:wsp(?=[\\s>])[\\s\\S]*?(?=<wps:txbx\\b|</wps:wsp>)|</wps:wsp>",
      "<v:fill(?=[\\s>/])[^>]*>",
      "<v:(?:rect|roundrect|shape|oval|line|polyline)(?=[\\s>])[^>]*>|</v:(?:rect|roundrect|shape|oval|line|polyline)>",
    ].join("|"), "g");
    const where = () => {
      const p = paras.at(-1), t = around.at(-1), box = boxes.at(-1), pStyle = p?.style ?? defaults.para, styleOf = (x) => (x?.look ? cellStyle(x) : { fill: null, color: undefined }), cell = styleOf(t);
      const paraFill = styled("paragraph", pStyle, (s) => s.fill);
      let fill = visible(p?.fill ?? paraFill);
      for (let k = around.length - 1; k >= 0 && !fill; k--) fill = visible(around[k].fill ?? styleOf(around[k]).fill); // a table in a cell, a box in a cell, a table in a box
      return { fill, color: styled("paragraph", pStyle, (s) => s.color) ?? cell.color ?? defaults.color, from: visible(paraFill) ?? visible(cell.fill), auto: box?.auto ?? null };
    };
    const inRun = (inner) => {
      const w = where(), id = attr(element(inner, "rStyle"), "w:val");
      if (id) { const f = styled("character", id, (s) => s.fill), c = styled("character", id, (s) => s.color); if (c) { w.color = c; w.from = f; } if (f) w.fill = f; }
      return w;
    };
    return xml.replace(TOKEN, (m, open, inner, at) => {
      if (open !== undefined) {
        const out = fitRun(inner ?? "", inRun(inner ?? ""));
        return out ? `${open}<w:rPr>${out}</w:rPr>` : m;
      }
      const tag = /^<\/?([\w:]+)/.exec(m)[1], end = m[1] === "/";
      switch (tag) {
        case "w:tbl": if (end) leave(tables); else enter(tables, { size: sizes[tableNo++] ?? { rows: 0, cells: [] }, row: -1, cell: -1, fill: null, style: null, look: null }); return m;
        case "w:tblPr": { const t = tables.at(-1); if (t) { t.style = attr(element(m, "tblStyle"), "w:val") ?? null; t.look = tableLook(m); } return m; }
        case "w:tr": { const t = tables.at(-1); if (t) { t.row++; t.cell = -1; t.fill = null; } return m; }
        case "w:tc": { const t = tables.at(-1); if (t) { if (!end) t.cell++; t.fill = null; } return m; }
        case "w:tcPr": { const t = tables.at(-1); if (t) t.fill = ownShading(m); return m; }
        case "w:p": if (end) paras.pop(); else if (!m.endsWith("/>")) paras.push({ fill: null, style: null }); return m;
        case "w:pPr": {
          const p = paras.at(-1), mark = markOf(m), rest = mark ? m.replace(mark, "") : m;
          if (p) { p.fill = ownShading(rest); p.style = attr(element(current(rest), "pStyle"), "w:val") ?? null; }
          // the paragraph mark gives a list number its colour
          const props = mark.replace(/^<w:rPr\b[^>]*>|<\/w:rPr>$/g, ""), numbered = /<w:numPr\b/.test(current(rest)) || !!styled("paragraph", p?.style, (s) => s.number);
          const out = props || (numbered && where().fill) ? fitRun(props, inRun(props)) : "";
          if (!out) return m;
          return mark ? m.replace(mark, () => `<w:rPr>${out}</w:rPr>`) : m.replace(/<w:(?:sectPr|pPrChange)\b|<\/w:pPr>$/, (x) => `<w:rPr>${out}</w:rPr>${x}`);
        }
        case "wps:wsp": {
          if (end) { leave(boxes); return m; }
          // a text box with its fill: the text goes by it. Without text it is a drawing like any other
          const next = xml.startsWith("<wps:txbx", at + m.length), sp = /<wps:spPr\b[\s\S]*?<\/wps:spPr>/.exec(m)?.[0] ?? "", style = /<wps:style>[\s\S]*?<\/wps:style>/.exec(m)?.[0] ?? "";
          const own = draw.fillOf(sp, style), f = own && own.alpha < 0.5 ? null : own, color = draw.fontColor(style); // a faint one is as good as none
          const below = f ? null : over.get(at) ?? null; // what a box without a fill lies on
          enter(boxes, { fill: next ? f?.fill ?? below : null, auto: f || below ? color : null });
          stats.drawing++;
          const line = /<a:ln\b(?:[^>]*\/>|[\s\S]*?<\/a:ln>)/.exec(sp)?.[0], map = (next && own) || under.has(at) || (!next && behind(at)) ? surface : paint;
          let out = sp ? m.replace(sp, () => (line ? sp.split(line).map((x) => drawn(x, map)).join(drawn(line, paint)) : drawn(sp, map))) : m;
          if (style) out = out.replace(style, () => style.replace(/<a:fillRef\b[\s\S]*?<\/a:fillRef>/, (b) => drawn(b, map)).replace(/<a:(lnRef|effectRef)\b[\s\S]*?<\/a:\1>/g, (b) => drawn(b, paint)).replace(/<a:fontRef\b[\s\S]*?<\/a:fontRef>/, (b) => drawn(b, (c) => { const g = f?.fill ?? below; return ink(c, g, g && groundNow(g)); })));
          return out;
        }
        case "v:fill": return m.replace(/\b(color2?)="([^"]*)"/g, (x, name, v) => { const c = vmlColor(v); return c ? `${name}="#${KEEP}${boxes.at(-1)?.fill ? surface(c) : paint(c)}"` : x; });
        default: { // VML shapes of older documents: without a fill colour they are white, without a line colour black
          if (end) { leave(boxes); return m; }
          if (m.endsWith("/>")) return vmlShape(m, false, false, light).tag;
          const body = xml.slice(at + m.length, at + m.length + 100000), stop = body.indexOf(`</${tag}>`), content = stop < 0 ? body : body.slice(0, stop);
          const r = vmlShape(m, /<v:textbox\b/.test(content), /<v:imagedata\b/.test(content), light);
          enter(boxes, { fill: r.fill, auto: null, vml: true });
          return r.tag;
        }
      }
    });
  }
  function vmlShape(tag, box, picture = false, light = false) {
    const value = (name) => attr(tag, name), off = (name) => /^(f|false|0)$/i.test(value(name) ?? ""), set = (name, v) => { tag = value(name) === undefined ? tag.replace(/\s*\/?>$/, (x) => ` ${name}="#${KEEP}${v}"${x.trim() === "/>" ? "/>" : ">"}`) : tag.replace(new RegExp(`(\\b${name}=")[^"]*`), `$1#${KEEP}${v}`); };
    if (picture) return { tag, fill: null };
    const flat = /^<v:(line|polyline)/.test(tag), fill = off("filled") || flat ? null : value("fillcolor") === undefined ? "FFFFFF" : vmlColor(value("fillcolor"));
    stats.drawing++;
    if (fill) set("fillcolor", box || (light && /z-index:\s*-/.test(value("style") ?? "")) ? surface(fill) : paint(fill));
    if (!off("stroked")) { const c = value("strokecolor") === undefined ? "000000" : vmlColor(value("strokecolor")); if (c) set("strokecolor", paint(c)); }
    return { tag, fill: box ? fill : null };
  }

  /** styles.xml: the text of a style, or of a part of a table style, goes by the fill it comes with. */
  function fitStyles(xml) {
    const fit = (block, fill, inherited) => {
      const pPr = element(block, "pPr"), tcPr = element(block, "tcPr"), mark = pPr && element(pPr, "rPr"), body = mark ? block.replace(pPr, "\u0001") : block, rPr = element(body, "rPr");
      const props = rPr.replace(/^<w:rPr\b[^>]*>|<\/w:rPr>$/g, ""), out = fitRun(props, { fill, color: inherited, from: null, auto: null });
      if (!out || out === props) return block;
      if (rPr) return body.replace(rPr, () => `<w:rPr>${out}</w:rPr>`).replace("\u0001", () => pPr);
      const at = 1 + /<w:(?:tblPr|trPr|tcPr|tblStylePr)\b|<\/w:tblStylePr>|<\/w:style>/.exec(block.slice(1)).index; // schema order: before the table properties
      return `${block.slice(0, at)}<w:rPr>${out}</w:rPr>${block.slice(at)}`;
    };
    return xml.replace(/<w:style\b[\s\S]*?<\/w:style>/g, (block) => {
      const id = attr(block, "w:styleId"), type = attr(block, "w:type"), cut = block.indexOf("<w:tblStylePr"), head = cut < 0 ? block : block.slice(0, cut), whole = (k, p) => styled("table", id, (s) => s.parts[k]?.[p]);
      const base = type === "table" ? whole("wholeTable", "color") : styled(type, id, (s) => s.color), ground = visible(type === "table" ? whole("wholeTable", "fill") : type === "character" ? null : styled(type, id, (s) => s.fill));
      const parts = cut < 0 ? "" : block.slice(cut).replace(/<w:tblStylePr\b[\s\S]*?<\/w:tblStylePr>/g, (b) => fit(b, visible(ownShading(element(b, "tcPr")) ?? ground), base ?? defaults.color));
      const own = cut < 0 ? fit(head, ground, base ?? defaults.color) : fit(head + "</w:style>", ground, base ?? defaults.color).slice(0, -"</w:style>".length);
      return own + parts;
    });
  }

  function recolor(xml) {
    xml = xml.replace(/<w:color\s+w:val="([0-9A-Fa-f]{6}|auto)"/g, (_, v) => { stats.color++; return `<w:color w:val="${v === "auto" ? textHex : ink(v, null)}"`; });
    // shading (cells, paragraphs, runs): a dark fill is a surface designed for light text and keeps
    // its colour, like a dark header row in Word's own dark mode; light fills turn dark
    xml = xml.replace(/(<w:shd\b[^>]*?\bw:fill=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => { stats.fill++; return `${pre}${surface(v)}"`; });
    xml = xml.replace(/(<w:(?:top|bottom|left|right|start|end|insideH|insideV|between|bar|bdr|tl2br|tr2bl)\b[^>]*?\bw:color=")([0-9A-Fa-f]{6}|auto)"/g, (_, pre, v) => { stats.border++; return `${pre}${v === "auto" ? borderAuto : paint(v)}"`; });
    xml = xml.replace(/(<w:u\b[^>]*?\bw:color=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => `${pre}${ink(v, null)}"`);
    return xml.replace(/(<a:srgbClr\s+val=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => { stats.drawing++; return `${pre}${paint(v)}"`; });
  }

  /** Default run colour in styles.xml, in schema order, creating docDefaults/rPrDefault/rPr if needed. */
  function setDefaultTextColor(xml) {
    const col = `<w:color w:val="${textHex}"/>`;
    const def = /<w:rPrDefault>([\s\S]*?)<\/w:rPrDefault>|<w:rPrDefault\s*\/>/.exec(xml);
    if (def) {
      const inner = def[1] ?? "";
      const rpr = /<w:rPr>([\s\S]*?)<\/w:rPr>|<w:rPr\s*\/>/.exec(inner);
      let newInner;
      if (!rpr) newInner = `<w:rPr>${col}</w:rPr>` + inner;
      else if (/<w:color\b/.test(rpr[1] ?? "")) return xml; // already recoloured above
      else newInner = inner.replace(rpr[0], `<w:rPr>${insertBefore(rpr[1] ?? "", AFTER_COLOR, col)}</w:rPr>`);
      return xml.replace(def[0], `<w:rPrDefault>${newInner}</w:rPrDefault>`);
    }
    if (/<w:docDefaults>/.test(xml)) return xml.replace(/<w:docDefaults>/, `<w:docDefaults><w:rPrDefault><w:rPr>${col}</w:rPr></w:rPrDefault>`);
    if (/<w:docDefaults\s*\/>/.test(xml)) return xml.replace(/<w:docDefaults\s*\/>/, `<w:docDefaults><w:rPrDefault><w:rPr>${col}</w:rPr></w:rPrDefault></w:docDefaults>`);
    return xml.replace(/(<w:styles\b[^>]*>)/, `$1<w:docDefaults><w:rPrDefault><w:rPr>${col}</w:rPr></w:rPrDefault></w:docDefaults>`);
  }

  onProgress({ page: 1, total: 2, stage: "Recolouring text and tables" });
  for (const name of Object.keys(files)) {
    if (name !== MAIN && !PARTS.test(name)) continue;
    let xml = plain(dec.decode(files[name])); // without theme attributes: they would override the new colours
    // drawings: colours in a:srgbClr that fitText() has worked out are protected by the marker
    xml = recolor(STYLES.test(name) ? fitStyles(xml) : fitText(xml, name)).replaceAll(KEEP, "");
    if (name === MAIN) {
      // the page colour: set it, or replace an existing one (usually white)
      if (/<w:background\b/.test(xml)) xml = xml.replace(/<w:background\b[^>]*?(?:\/>|>[\s\S]*?<\/w:background>)/, `<w:background w:color="${hex(mapper.bg)}"/>`); // also in place of a gradient or a texture
      else xml = xml.replace(/(<w:document\b[^>]*>)/, `$1<w:background w:color="${hex(mapper.bg)}"/>`);
    }
    if (STYLES.test(name)) {
      xml = setDefaultTextColor(xml);
      if (mapper.link) xml = xml.replace(/<w:style\b[^>]*w:styleId="(?:Hyperlink|InternetLink)"[\s\S]*?<\/w:style>/g, (b) => b.replace(/<w:color\s+w:val="[0-9A-Fa-f]{6}"/, `<w:color w:val="${hex(mapper.link)}"`));
    }
    files[name] = enc.encode(xml);
  }
  for (const name of Object.keys(files)) if (/^word\/(charts\/chart[^/]*|diagrams\/(?:data|drawing|colors)[^/]*)\.xml$/.test(name)) { stats.drawing++; files[name] = enc.encode(draw.recolor(dec.decode(files[name]))); }
  // A document written by a small tool can lack these two parts. Without the settings Word does not show
  // the page colour, and without the styles nothing gives plain text its light colour.
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const addPart = (name, kind, xml) => {
    if (name in files || Object.keys(files).some((f) => new RegExp(`^word/${kind}\\d*\\.xml$`).test(f))) return;
    const typesXml = files["[Content_Types].xml"] ? dec.decode(files["[Content_Types].xml"]) : "";
    if (!typesXml.includes("</Types>")) return;
    files[name] = enc.encode(HEAD + xml);
    files["[Content_Types].xml"] = enc.encode(typesXml.replace("</Types>", `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/></Types>`));
    const relName = MAIN.replace(/([^/]+)$/, "_rels/$1.rels");
    const relXml = files[relName] ? dec.decode(files[relName]) : HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    let id = 1; while (relXml.includes(`Id="rIdDark${id}"`)) id++;
    const rel = `<Relationship Id="rIdDark${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${kind}" Target="${name.replace(/^word\//, "")}"/>`;
    files[relName] = enc.encode(/<Relationships\b[^>]*\/>/.test(relXml) ? relXml.replace(/<Relationships\b([^>]*)\/>/, `<Relationships$1>${rel}</Relationships>`) : relXml.replace("</Relationships>", rel + "</Relationships>"));
  };
  if (MAIN.startsWith("word/")) {
    addPart("word/styles.xml", "styles", `<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:color w:val="${textHex}"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`);
    addPart("word/settings.xml", "settings", `<w:settings ${NS}><w:displayBackgroundShape/></w:settings>`);
  }
  for (const name of Object.keys(files)) {
    if (!/^word\/settings\d*\.xml$/.test(name)) continue;
    let s = openRoot(dec.decode(files[name]));
    if (/<w:displayBackgroundShape\b/.test(s)) s = s.replace(/<w:displayBackgroundShape\b[^>]*?(?:\/>|>\s*<\/w:displayBackgroundShape>)/, "<w:displayBackgroundShape/>"); // may be switched off
    else {
      // schema order: after these elements, before everything else
      const pre = /<w:settings\b[^>]*>(?:\s*<w:(writeProtection|view|zoom|removePersonalInformation|removeDateAndTime|doNotDisplayPageBoundaries)\b[^>]*(?:\/>|>[\s\S]*?<\/w:\1>))*/;
      s = s.replace(pre, (m) => m + "<w:displayBackgroundShape/>");
    }
    files[name] = enc.encode(s);
  }
  if (themeName) files[themeName] = enc.encode(draw.theme(themeXml));

  onProgress({ page: 2, total: 2, stage: "Processing images" });
  for (const name of Object.keys(files)) { const rels = PARTS.test(name) && files[name.replace(/([^/]+)$/, "_rels/$1.rels")]; if (rels) files[name] = enc.encode(onPaper(dec.decode(files[name]), dec.decode(rels))); }
  for (const name in media) if (/^word\/media\//.test(name)) files[name] = media[name];
  const bytes = fflate.zipSync(files, { level: 6 });
  return { bytes, report: { ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, warnings: [], stats } };
}
