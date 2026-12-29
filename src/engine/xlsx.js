// XLSX -> dark XLSX. Excel has no page colour: every cell style without a fill gets the theme's
// background, the default style included, which also covers the empty cells.

import { contrast, createMapper, hexToRgb, rgbToHex } from "./color.js";
import { drawingRecolorer, lightness, parseTheme, tinted } from "./drawing.js";
import { recolorMedia } from "./media.js";

// the classic 56-colour palette (indexes 8-63; 0-7 repeat the first eight)
const PALETTE = "000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333".split(" ");
const SLOTS = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];
const hex6 = (rgb) => rgbToHex(rgb).slice(1);
const rgbOf = (hex) => hexToRgb("#" + hex);

export function convertXlsx(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  const mapper = createMapper(theme), dec = new TextDecoder(), enc = new TextEncoder();
  const read = (name) => (files[name] ? dec.decode(files[name]) : "");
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
    else if (ix !== undefined) c = PALETTE[Number(ix) < 8 ? Number(ix) : Number(ix) - 8] ?? null; // 64, 65: automatic
    const t = Number(a("tint") ?? 0);
    return c && t ? tinted(c, t) : c;
  };
  const textColor = (c) => (c === null ? text : lightness(c) > 0.8 ? c : hex6(mapper.mapText(rgbOf(c))));
  const surface = (c) => hex6(mapper.mapSurface(rgbOf(c)));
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
    const newFills = fills.map((f) => recolorFill(f)), solid = newFills.map((f) => (/patternType="solid"/.test(f) ? /<fgColor rgb="FF(\w{6})"/.exec(f)?.[1] ?? null : null));
    // fills 0 and 1 are reserved ("none" and "gray125"): the background is a new one
    const bgFill = newFills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${bg}"/><bgColor indexed="64"/></patternFill></fill>`) - 1;
    solid.push(bg);
    const newBorders = borders.map(recolorBorder);
    // the fill hides Excel's grid: cells without a border get faint lines in its place
    const grid = newBorders.push(`<border>${["left", "right", "top", "bottom"].map((k) => `<${k} style="thin"><color rgb="FF${line}"/></${k}>`).join("")}<diagonal/></border>`) - 1;
    const plainBorder = (id) => !borders[id] || !/style="(?!none)/.test(borders[id]);
    const pairs = new Map(); // font + fill that do not go together -> font with a readable colour
    const fixXf = (xf) => {
      const id = (k) => Number(new RegExp(`\\b${k}="(\\d+)"`).exec(xf)?.[1] ?? 0);
      const set = (k, v) => { xf = new RegExp(`\\b${k}="`).test(xf) ? xf.replace(new RegExp(`\\b${k}="[^"]*"`), `${k}="${v}"`) : xf.replace(/<xf\b/, `<xf ${k}="${v}"`); };
      let font = id("fontId"), fill = id("fillId");
      const none = !fills[fill] || !/patternType="(?!none)/.test(fills[fill]) && !/<gradientFill\b/.test(fills[fill]);
      if (none) { fill = bgFill; set("fillId", fill); }
      if (plainBorder(id("borderId"))) { set("borderId", grid); set("applyBorder", 1); }
      set("applyFill", 1); set("applyFont", 1);
      const back = solid[fill], c = newColor[font];
      if (back && c && contrast(rgbOf(c), rgbOf(back)) < 4.5) {
        const key = font + "|" + back;
        if (!pairs.has(key)) { const col = hex6(mapper.ensureContrast(rgbOf(c), rgbOf(back))); pairs.set(key, newFonts.push(withColor(fonts[font], col)) - 1); newColor.push(col); }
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
    s = s.replace(/<dxfs\b[\s\S]*?<\/dxfs>/, (d) => d
      .replace(/<font\b[\s\S]*?<\/font>/g, (f) => { const el = fontColor(f); return el ? f.replace(el, `<color rgb="FF${textColor(resolve(el))}"/>`) : f; })
      .replace(/<fill>[\s\S]*?<\/fill>/g, (f) => recolorFill(f, true)).replace(/<border\b[\s\S]*?<\/border>/g, recolorBorder));
    files["xl/styles.xml"] = enc.encode(s);
  }

  /** Text with several formats inside a cell. back: the fill of the cell. */
  const richText = (xml, back) => {
    const on = (c) => (back && contrast(rgbOf(c), rgbOf(back)) < 4.5 ? hex6(mapper.ensureContrast(rgbOf(c), rgbOf(back))) : c);
    // a formatted part without a colour is drawn in the automatic colour (black), not in the cell's
    return xml.replace(/<rPr>[\s\S]*?<\/rPr>/g, (r) => (/<color\b/.test(r) ? r.replace(/<color\b[^>]*\/>/g, (el) => `<color rgb="FF${on(textColor(resolve(el)))}"/>`) : r.replace("</rPr>", `<color rgb="FF${on(text)}"/></rPr>`)));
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
      s = s.replace(/<(colorScale|dataBar)\b[\s\S]*?<\/\1>/g, (r) => r.replace(/<color\b[^>]*\/>/g, (el) => { const c = resolve(el); return c ? `<color rgb="FF${surface(c)}"/>` : el; }));
      files[n] = enc.encode(s);
    } else if (/^xl\/(charts\/chart[^/]*|drawings\/drawing[^/]*|diagrams\/[^/]+)\.xml$/.test(n)) files[n] = enc.encode(draw.recolor(read(n)));
  }
  if (themeName) files[themeName] = enc.encode(draw.theme(read(themeName)));
  onProgress({ page: 2, total: 2, stage: "Processing images" });
  recolorMedia(mupdf, files, /^xl\/media\//, { mapper, imageMode, photoDim });
  return { bytes: fflate.zipSync(files, { level: 6 }), warnings: [] };
}
