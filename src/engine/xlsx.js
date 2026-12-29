// XLSX -> dark XLSX. Excel has no page colour: every cell style without a fill gets the theme's
// background, the default style included, which also covers the empty cells.

import { contrast, createMapper, hexToRgb, rgbToHex, rgbToOklab } from "./color.js";
import { drawingRecolorer, lightness, officeColors, parseTheme, tinted } from "./drawing.js";
import { htmlRecolorer } from "./css.js";
import { onPaper, recolorMedia } from "./media.js";
import { withoutPrefix } from "./xml.js";
import { writeTableStyles } from "./tables.js";

// the classic 56-colour palette (indexes 8-63; 0-7 repeat the first eight)
const PALETTE = "000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333".split(" ");
const SLOTS = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];
const hex6 = (rgb) => rgbToHex(rgb).slice(1);
const rgbOf = (hex) => hexToRgb("#" + hex);

export function convertXlsx(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  const mapper = createMapper(theme), dec = new TextDecoder(), enc = new TextEncoder();
  const read = (name) => (files[name] ? dec.decode(files[name]) : "");
  for (const n of Object.keys(files)) if (/^xl\/(?:styles|sharedStrings|workbook|worksheets\/[^/]+)\.xml$/.test(n)) { const x = read(n), y = withoutPrefix(x); if (x !== y) files[n] = enc.encode(y); }
  const { ink, surface, readable } = officeColors(mapper), palette = [...PALETTE];
  // a palette of the workbook's own
  [...(/<indexedColors>([\s\S]*?)<\/indexedColors>/.exec(read("xl/styles.xml"))?.[1] ?? "").matchAll(/\brgb="(?:\w{2})?(\w{6})"/g)].forEach((m, k) => { if (k >= 8 && k < 64) palette[k - 8] = m[1]; });
  const names = Object.keys(files), themeName = names.find((n) => /^xl\/theme\/theme\d*\.xml$/.test(n));
  const colors = parseTheme(read(themeName ?? "")), bg = hex6(mapper.bg), text = hex6(mapper.text);
  const line = hex6(mapper.bg.map((v, i) => v + (mapper.text[i] - v) * 0.22));
  onProgress({ page: 1, total: 2, stage: "Recolouring cells" });

  /** The colour an element like <color theme="1" tint="-0.25"/> stands for, or null (automatic). */
  const resolve = (el) => {
    const a = (k) => new RegExp(`\\b${k}="([^"]*)"`).exec(el)?.[1];
    const rgb = a("rgb"), th = a("theme"), ix = a("indexed");
    let c = null;
    if (rgb && /^[0-9A-Fa-f]{6,8}$/.test(rgb)) c = rgb.slice(-6);
    else if (th !== undefined) c = colors[SLOTS[Number(th)]] ?? null;
    else if (ix !== undefined) c = palette[Number(ix) < 8 ? Number(ix) : Number(ix) - 8] ?? null; // 64, 65: automatic
    const t = Number(a("tint") ?? 0);
    return c && t ? tinted(c, t) : c;
  };
  const textColor = (c) => (c === null ? text : lightness(c) > 0.8 ? c : hex6(mapper.mapText(rgbOf(c))));
  /** A colour under the light text of any cell (colour scales, data bars): as strong as it can be. */
  const below = (c) => hex6(mapper.ensureContrast(rgbOf(surface(c)), mapper.text));
  const mixed = (t) => hex6(mapper.bg.map((v, i) => v + (mapper.text[i] - v) * t));
  const fontColor = (el) => /<color\b[^>]*\/>/.exec(el)?.[0] ?? null;
  /** Font with another colour (CT_Font allows any order in practice; Excel writes colour after the size). */
  const withColor = (font, c) => {
    const el = `<color rgb="FF${c}"/>`, old = fontColor(font);
    if (old) return font.replace(old, el);
    if (/<font\s*\/>/.test(font)) return `<font>${el}</font>`;
    return /<sz\b[^>]*\/>/.test(font) ? font.replace(/<sz\b[^>]*\/>/, (m) => m + el) : font.replace(/<(name|family|charset|scheme)\b|<\/font>/, (m) => el + m);
  };
  const recolorFill = (f, dxf = false) => {
    if (/<gradientFill\b/.test(f)) return f.replace(/<color\b[^>]*\/>/g, (el) => { const c = resolve(el); return c ? `<color rgb="FF${surface(c)}"/>` : el; });
    // dots or stripes without colours of their own are black on white
    if (!dxf && /patternType="(?!none|solid)/.test(f)) {
      const part = (tag, auto) => { const el = new RegExp(`<${tag}\\b[^>]*/>`).exec(f)?.[0], c = el && resolve(el); return `<${tag} rgb="FF${c ? surface(c) : auto}"/>`; };
      return `<fill><patternFill patternType="${/patternType="(\w+)"/.exec(f)[1]}">${part("fgColor", mixed(0.35))}${part("bgColor", bg)}</patternFill></fill>`;
    }
    // a solid pattern shows fgColor in cell styles, bgColor in conditional formats
    return f.replace(/<(fgColor|bgColor)\b[^>]*\/>/g, (el, tag) => { const c = resolve(el); return c ? `<${tag} rgb="FF${surface(c)}"/>` : dxf ? el : `<${tag} rgb="FF${tag === "fgColor" ? text : bg}"/>`; });
  };
  const recolorBorder = (b) => b.replace(/<color\b[^>]*\/>/g, (el) => { const c = resolve(el); return `<color rgb="FF${c ? hex6(mapper.mapPaint(rgbOf(c))) : hex6(mapper.bg.map((v, i) => v + (mapper.text[i] - v) * 0.55))}"/>`; });

  // A workbook written by a small tool can have no style sheet: nothing would give its cells the dark
  // fill and the light text. It gets a plain one, which is then recoloured like any other.
  if (!files["xl/styles.xml"] && files["xl/workbook.xml"] && read("[Content_Types].xml").includes("</Types>")) {
    files["xl/styles.xml"] = enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>');
    files["[Content_Types].xml"] = enc.encode(read("[Content_Types].xml").replace("</Types>", '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'));
    const rel = '<Relationship Id="rIdDarkStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>';
    const rels = read("xl/_rels/workbook.xml.rels") || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    files["xl/_rels/workbook.xml.rels"] = enc.encode(rels.replace("</Relationships>", rel + "</Relationships>"));
  }
  // two versions of a font or a fill (Hancom Office): the common one counts, or the numbers would no longer fit
  if (/<mc:AlternateContent\b/.test(read("xl/styles.xml") ?? "")) files["xl/styles.xml"] = enc.encode(read("xl/styles.xml").replace(/<mc:AlternateContent\b[\s\S]*?<\/mc:AlternateContent>/g, (b) => /<mc:Fallback>([\s\S]*?)<\/mc:Fallback>/.exec(b)?.[1] ?? ""));
  writeTableStyles({ files, read, enc, colors, resolve });
  /** One conditional format: its text has to be readable on its fill. */
  const format = (d) => {
    const fill = /<fill>[\s\S]*?<\/fill>/.exec(d)?.[0], font = /<font\b[^>]*?(?:\/>|>[\s\S]*?<\/font>)/.exec(d)?.[0], tag = fill && !/<gradientFill\b/.test(fill) && (/<bgColor\b[^>]*\/>/.exec(fill)?.[0] ?? /<fgColor\b[^>]*\/>/.exec(fill)?.[0]);
    const back = tag ? resolve(tag) : null, el = font && fontColor(font), own = el ? resolve(el) : null, now = back && surface(back);
    if (el) d = d.replace(el, `<color rgb="FF${back ? ink(own, back, now) : textColor(own)}"/>`);
    else if (back && !readable(text, now)) d = font ? d.replace(font, withColor(font, ink(null, back, now))) : d.replace("<dxf>", `<dxf><font><color rgb="FF${ink(null, back, now)}"/></font>`);
    return d.replace(/<fill>[\s\S]*?<\/fill>/g, (f) => recolorFill(f, true)).replace(/<border\b[\s\S]*?<\/border>/g, recolorBorder);
  };
  const xfBack = []; // fill of the cells of each format, as it is now
  if (files["xl/styles.xml"]) {
    let s = read("xl/styles.xml");
    const list = (tag, item) => {
      const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(s);
      return m ? m[1].match(new RegExp(`<${item}\\b[^>]*?/>|<${item}\\b[\\s\\S]*?</${item}>`, "g")) ?? [] : [];
    };
    const fonts = list("fonts", "font"), fills = list("fills", "fill"), borders = list("borders", "border");
    if (!fonts.length) fonts.push("<font/>");
    const origFont = fonts.map((f) => { const el = fontColor(f); return el ? resolve(el) : null; });
    const newFonts = fonts.map((f, i) => withColor(f, textColor(origFont[i]))), newColor = origFont.map(textColor);
    // the colour text stands on: a gradient or a pattern counts as the mean of its colours
    const meanOf = (f) => { const c = [...f.matchAll(/\brgb="FF(\w{6})"/g)].map((m) => rgbOf(m[1])); return c.length ? hex6([0, 1, 2].map((i) => c.reduce((a, q) => a + q[i], 0) / c.length)) : null; };
    const newFills = fills.map((f) => recolorFill(f)), solid = newFills.map((f) => (/patternType="solid"/.test(f) ? /<fgColor rgb="FF(\w{6})"/.exec(f)?.[1] ?? null : meanOf(f)));
    const origFill = fills.map((f) => { const el = /patternType="solid"/.test(f) && /<fgColor\b[^>]*\/>/.exec(f)?.[0]; return el ? resolve(el) : null; });
    // fills 0 and 1 are reserved ("none" and "gray125"): the background is a new one
    const bgFill = newFills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${bg}"/><bgColor indexed="64"/></patternFill></fill>`) - 1;
    solid.push(bg);
    const newBorders = borders.map(recolorBorder);
    // the fill hides Excel's grid: cells without a border get faint lines in its place
    const grid = newBorders.push(`<border>${["left", "right", "top", "bottom"].map((k) => `<${k} style="thin"><color rgb="FF${line}"/></${k}>`).join("")}<diagonal/></border>`) - 1;
    const plainBorder = (id) => !borders[id] || !/style="(?!none)/.test(borders[id]);
    let dots = -1; // a copy of fill 1
    const pairs = new Map(); // font + fill that do not go together -> font with a readable colour
    const fixXf = (xf) => {
      const id = (k) => Number(new RegExp(`\\b${k}="(\\d+)"`).exec(xf)?.[1] ?? 0);
      const set = (k, v) => { xf = new RegExp(`\\b${k}="`).test(xf) ? xf.replace(new RegExp(`\\b${k}="[^"]*"`), `${k}="${v}"`) : xf.replace(/<xf\b/, `<xf ${k}="${v}"`); };
      let font = id("fontId"), fill = id("fillId");
      const own = origFill[fill] ?? null; // what the author chose
      const none = !fills[fill] || !/patternType="(?!none)/.test(fills[fill]) && !/<gradientFill\b/.test(fills[fill]);
      if (none) { fill = bgFill; set("fillId", fill); }
      else if (fill === 1 && /patternType="gray125"/.test(fills[1])) { // Excel draws fill 1 in its own colours, whatever is written there
        if (dots < 0) { dots = newFills.push(newFills[1]) - 1; solid.push(solid[1]); }
        fill = dots; set("fillId", fill);
      }
      if (plainBorder(id("borderId"))) { set("borderId", grid); set("applyBorder", 1); }
      set("applyFill", 1); set("applyFont", 1);
      const back = solid[fill], c = newColor[font];
      if (back && c && contrast(rgbOf(c), rgbOf(back)) < 4.5) {
        const key = font + "|" + own + "|" + back;
        if (!pairs.has(key)) { const col = ink(origFont[font], own, back); pairs.set(key, newFonts.push(withColor(fonts[font], col)) - 1); newColor.push(col); }
        font = pairs.get(key);
      }
      set("fontId", font);
      return xf;
    };
    for (const x of list("cellXfs", "xf")) xfBack.push(solid[Number(/\bfillId="(\d+)"/.exec(fixXf(x))?.[1] ?? 0)] ?? null);
    for (const tag of ["cellStyleXfs", "cellXfs"]) s = s.replace(new RegExp(`(<${tag}\\b[^>]*>)([\\s\\S]*?)(</${tag}>)`), (_, a, body, z) => a + body.replace(/<xf\b[^>]*>/g, fixXf) + z);
    const put = (tag, items) => {
      const el = `<${tag} count="${items.length}">${items.join("")}</${tag}>`, re = new RegExp(`<${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</${tag}>)`);
      if (re.test(s)) s = s.replace(re, () => el);
      else s = s.replace(/<cellStyleXfs\b|<cellXfs\b/, (m) => el + m);
    };
    put("fonts", newFonts); put("fills", newFills); put("borders", newBorders);
    s = s.replace(/<dxf>[\s\S]*?<\/dxf>/g, format);
    // number formats can colour the text ("[Red]-0.00"), with one of the 56 colours of the palette
    const NAMES = { black: 1, white: 2, red: 3, green: 4, blue: 5, yellow: 6, magenta: 7, cyan: 8 };
    s = s.replace(/(<numFmt\b[^>]*\bformatCode=")([^"]*)/g, (_, a, code) => a + code.replace(/\[(black|white|red|green|blue|yellow|magenta|cyan|color\s*(\d+))\]/gi, (m, name, no) => {
      const c = palette[(no ? Number(no) : NAMES[name.toLowerCase()]) - 1];
      if (!c || readable(c, bg)) return m;
      const want = rgbToOklab(rgbOf(ink(c, null))), away = (h) => { const q = rgbToOklab(rgbOf(h)); return Math.hypot(...q.map((v, i) => v - want[i])); };
      let best = -1;
      palette.forEach((h, k) => { if (readable(h, bg) && (best < 0 || away(h) < away(palette[best]))) best = k; });
      const word = Object.keys(NAMES).find((k) => NAMES[k] === best + 1); // the first eight have names, which every program knows
      return best < 0 ? "" : word ? `[${word[0].toUpperCase()}${word.slice(1)}]` : `[Color${best + 1}]`;
    }));
    files["xl/styles.xml"] = enc.encode(s);
  }

  /** Text with several formats inside a cell. back: the fill of the cell. */
  const richText = (xml, back) => {
    const on = (c, own = null) => (back && contrast(rgbOf(c), rgbOf(back)) < 4.5 ? ink(own, null, back) : c);
    // a formatted part without a colour is drawn in the automatic colour (black), not in the cell's
    return xml.replace(/<rPr>[\s\S]*?<\/rPr>/g, (r) => (/<color\b/.test(r) ? r.replace(/<color\b[^>]*\/>/g, (el) => `<color rgb="FF${on(textColor(resolve(el)), resolve(el))}"/>`) : r.replace("</rPr>", `<color rgb="FF${on(text)}"/></rPr>`)));
  };
  // fills of the cells that show a shared text; a text used on several fills goes by the page
  const sheets = names.filter((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)), sharedBack = new Map();
  if (/<rPr>/.test(read("xl/sharedStrings.xml"))) for (const n of sheets) for (const m of read(n).matchAll(/<c\b([^>]*\bt="s"[^>]*)>[\s\S]*?<v>(\d+)<\/v>/g)) {
    const back = xfBack[Number(/\bs="(\d+)"/.exec(m[1])?.[1] ?? 0)] ?? null, k = Number(m[2]);
    sharedBack.set(k, sharedBack.has(k) && sharedBack.get(k) !== back ? null : back);
  }
  const draw = drawingRecolorer({ mapper, theme: colors });
  for (const n of names) {
    if (n === "xl/sharedStrings.xml" || /^xl\/worksheets\/[^/]+\.xml$/.test(n)) {
      let s = read(n);
      if (n === "xl/sharedStrings.xml") { let k = 0; s = s.replace(/<si>[\s\S]*?<\/si>|<si\s*\/>/g, (si) => richText(si, sharedBack.get(k++))); }
      else s = s.replace(/<c\b([^>]*)>\s*<is>[\s\S]*?<\/is>/g, (c, attrs) => richText(c, xfBack[Number(/\bs="(\d+)"/.exec(attrs)?.[1] ?? 0)]));
      // colour scales and data bars
      s = s.replace(/<(colorScale|dataBar)\b[\s\S]*?<\/\1>/g, (r) => r.replace(/<color\b[^>]*\/>/g, (el) => { const c = resolve(el); return c ? `<color rgb="FF${below(c)}"/>` : el; }));
      // the same of Excel 2010 and later, and the lines of small charts in cells
      s = s.replace(/<x14:dxf>[\s\S]*?<\/x14:dxf>/g, (d) => format(d.replace("<x14:dxf>", "<dxf>").replace("</x14:dxf>", "</dxf>")).replace("<dxf>", "<x14:dxf>").replace("</dxf>", "</x14:dxf>"))
        .replace(/<x14:(fillColor|negativeFillColor)\b[^>]*\/>/g, (el, tag) => { const c = resolve(el); return c ? `<x14:${tag} rgb="FF${below(c)}"/>` : el; })
        .replace(/<x14:(borderColor|negativeBorderColor|axisColor|color(?:Series|Negative|Axis|Markers|First|Last|High|Low))\b[^>]*\/>/g, (el, tag) => { const c = resolve(el); return c ? `<x14:${tag} rgb="FF${hex6(mapper.mapPaint(rgbOf(c)))}"/>` : el; });
      files[n] = enc.encode(s);
    } else if (/^xl\/(charts\/chart[^/]*|drawings\/drawing[^/]*|diagrams\/[^/]+)\.xml$/.test(n)) files[n] = enc.encode(onPaper(draw.recolor(read(n)), read(n.replace(/([^/]+)$/, "_rels/$1.rels"))));
  }
  if (themeName) files[themeName] = enc.encode(draw.theme(read(themeName)));
  onProgress({ page: 2, total: 2, stage: "Processing images" });
  recolorMedia(mupdf, files, /^xl\/media\//, { mapper, imageMode, photoDim, svg: htmlRecolorer(theme).svg });
  return { bytes: fflate.zipSync(files, { level: 6 }), warnings: [] };
}
