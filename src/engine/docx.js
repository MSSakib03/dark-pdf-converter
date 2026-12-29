// DOCX -> Dark DOCX: rewrites WordprocessingML / DrawingML colours. Layout is untouched, so Word
// (or any DOCX app) lays the document out exactly as before.
//
//   const { bytes, report } = convertDocx(mupdf, fflate, inputBytes, { theme });

import { createMapper, hexToRgb, rgbToHex, contrast, rgbToOklab } from "./color.js";
import { recolorMedia } from "./media.js";
import { ConversionError } from "./errors.js";

const HIGHLIGHT = { yellow: "FFFF00", green: "00FF00", cyan: "00FFFF", magenta: "FF00FF", blue: "0000FF", red: "FF0000", darkBlue: "000080", darkCyan: "008080", darkGreen: "008000", darkMagenta: "800080", darkRed: "800000", darkYellow: "808000", darkGray: "808080", lightGray: "C0C0C0", black: "000000", white: "FFFFFF" };
// CT_RPr is an ordered sequence: these are the elements that must come after <w:color> / <w:shd>.
const AFTER_COLOR = /<w:(?:spacing|w|kern|position|sz|szCs|highlight|u|effect|bdr|shd|fitText|vertAlign|rtl|cs|em|lang|eastAsianLayout|specVanish|oMath)\b/;
const AFTER_SHD = /<w:(?:fitText|vertAlign|rtl|cs|em|lang|eastAsianLayout|specVanish|oMath)\b/;
const insertBefore = (props, after, el) => { const m = after.exec(props); return m ? props.slice(0, m.index) + el + props.slice(m.index) : props + el; };
const PARTS = /^word\/(document|styles|stylesWithEffects|header\d*|footer\d*|footnotes|endnotes|numbering|comments|charts\/chart\d*|diagrams\/(?:data|drawing|colors)\d*)\.xml$/;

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
  const textHex = hex(mapper.text);
  const borderAuto = hex(mapper.bg.map((v, i) => v + (mapper.text[i] - v) * 0.55));
  const dec = new TextDecoder(), enc = new TextEncoder();

  /** A fill that keeps (about) its colour: dark surfaces and vivid mid-tones (headers, banners). */
  const keptFill = (v) => {
    const rgb = hexToRgb("#" + v);
    const m = mapper.mapSurface(rgb);
    return m.every((c, i) => Math.abs(c - rgb[i]) < 0.1);
  };
  const fillOf = (block) => {
    // the current properties only: a tracked change (<w:...PrChange>) holds the previous ones
    const cut = block.search(/<w:(?:tcPrChange|pPrChange|rPrChange)\b/);
    return /<w:shd\b[^>]*?\bw:fill="([0-9A-Fa-f]{6})"/.exec(cut < 0 ? block : block.slice(0, cut))?.[1] ?? null;
  };
  // Text colour that sits on a kept fill was chosen for that fill (white on a dark-blue header row):
  // it keeps its colour. Mapping it like text on paper turned it grey on the unchanged fill.
  const KEEP = "keep-";
  // Light text on any fill was chosen for that fill too: mapped fills are dark or keep their colour,
  // so it stays readable. Dark text on a light fill that turns dark is mapped as usual.
  const keepColor = (rPrInner, fill) => {
    const cut = rPrInner.indexOf("<w:rPrChange");
    const head = cut < 0 ? rPrInner : rPrInner.slice(0, cut);
    const kept = keptFill(fill);
    const marked = head.replace(/(<w:color\s+w:val=")([0-9A-Fa-f]{6})"/, (m, pre, v) => (kept || rgbToOklab(hexToRgb("#" + v))[0] > 0.8 ? `${pre}${KEEP}${v}"` : m));
    return marked === head ? rPrInner : marked + (cut < 0 ? "" : rPrInner.slice(cut));
  };

  /** Patterned shading ("solid", "pct15", stripes) as the plain colour it gives: its pattern colour is mostly automatic (black). */
  const flattenShading = (xml) => xml.replace(/<w:shd\b[^>]*>/g, (el) => {
    const get = (k) => new RegExp(`\\bw:${k}="([^"]*)"`).exec(el)?.[1] ?? "", val = get("val");
    const share = val === "solid" ? 1 : /^pct\d+$/.test(val) ? Number(val.slice(3)) / 100 : /^thin/.test(val) ? 0.25 : /(Stripe|Cross)$/.test(val) ? 0.5 : 0;
    if (!share) return el;
    const color = (v, auto) => hexToRgb("#" + (/^[0-9A-Fa-f]{6}$/.test(v) ? v : auto)), fg = color(get("color"), "000000"), bg = color(get("fill"), "FFFFFF");
    return `<w:shd w:val="clear" w:color="auto" w:fill="${hex(bg.map((v, i) => v + (fg[i] - v) * share))}"${el.endsWith("/>") ? "/>" : ">"}`;
  });
  /**
   * Text on a fill that stays bright (yellow, orange, light green): the default colour of the dark page is not readable
   * there. Returns the colour a run needs, given its own (6 digits, or null for automatic); null: nothing to do.
   */
  const readableOn = (own, fill) => {
    const back = mapper.mapSurface(hexToRgb("#" + fill)), rgb = own && hexToRgb("#" + own);
    const usual = !own ? mapper.text : isLight(own) ? rgb : mapper.mapText(rgb);
    if (contrast(usual, back) >= 4.5) return null;
    const wanted = rgb ?? [0, 0, 0]; // automatic text was black there
    return hex(contrast(wanted, back) >= 4.5 ? wanted : mapper.ensureContrast(usual, back));
  };
  const COLOR_EL = /<w:color\b[^>]*?\/>/;
  /** Run properties with a colour that is readable on the fill of the cell or paragraph around the run. */
  const onFill = (inner, fill) => {
    const cut = inner.indexOf("<w:rPrChange"), head = cut < 0 ? inner : inner.slice(0, cut), el = COLOR_EL.exec(head)?.[0];
    const c = readableOn(/w:val="([0-9A-Fa-f]{6})"/.exec(el ?? "")?.[1] ?? null, fill);
    if (!c) return inner;
    const now = `<w:color w:val="${KEEP}${c}"/>`;
    return (el ? head.replace(el, now) : insertBefore(head, AFTER_COLOR, now)) + (cut < 0 ? "" : inner.slice(cut));
  };

  // original theme colours, for shapes that stay as designed
  const themeName = Object.keys(files).find((f) => /^word\/theme\/theme\d*\.xml$/.test(f));
  const themeColors = {};
  if (themeName) for (const m of dec.decode(files[themeName]).matchAll(/<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>\s*<a:(?:srgbClr val|sysClr val="[^"]*" lastClr)="([0-9A-Fa-f]{6})"/g)) themeColors[m[1]] ??= m[2];
  Object.assign(themeColors, { bg1: themeColors.lt1, tx1: themeColors.dk1, bg2: themeColors.lt2, tx2: themeColors.dk2 });
  const isLight = (v) => rgbToOklab(hexToRgb("#" + v))[0] > 0.8;

  /** Shapes that carry light text (banners, buttons, sidebars) keep their own colours: a dark fill
   *  that turned light would make the white text on it unreadable. */
  function markShapes(xml) {
    const hasLightText = (b) => [...b.matchAll(/<w:color\s+w:val="([0-9A-Fa-f]{6})"/g)].some((m) => isLight(m[1]));
    const keepClr = (b) => b
      .replace(/(<a:srgbClr\s+val=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => pre + KEEP + v + '"')
      .replace(/<a:schemeClr\s+val="(\w+)"\s*(\/>|>([\s\S]*?)<\/a:schemeClr>)/g, (m, name, _end, inner) => (themeColors[name] ? '<a:srgbClr val="' + KEEP + themeColors[name] + '">' + (inner ?? "") + "</a:srgbClr>" : m));
    xml = xml.replace(/<wps:wsp\b[\s\S]*?<\/wps:wsp>/g, (b) => (hasLightText(b)
      ? b.replace(/<wps:spPr\b[^>]*>[\s\S]*?<\/wps:spPr>|<wps:style>[\s\S]*?<\/wps:style>/g, keepClr) : b));
    return xml.replace(/<v:(rect|roundrect|shape|oval)\b[^>]*>[\s\S]*?<\/v:\1>/g, (b) => (hasLightText(b)
      ? b.replace(/^<v:[^>]*>/, (tag) => tag.replace(/\b(fillcolor|strokecolor)="#/g, '$1="' + KEEP + "#")) : b));
  }

  /** Document parts: runs inside a table cell or paragraph with a kept fill keep their colour. */
  function markKept(xml) {
    const cells = [], paras = [];
    const TOKEN = /<w:tc(?=[\s>])[^>]*>|<\/w:tc>|<w:p(?=[\s>/])[^>]*>|<\/w:p>|<w:tcPr>[\s\S]*?<\/w:tcPr>|<w:pPr>[\s\S]*?<\/w:pPr>|(<w:r(?=[\s>])[^>]*>\s*<w:rPr>)([\s\S]*?)(<\/w:rPr>)|<w:r(?=[\s>])[^>]*>(?!\s*<w:rPr\b)/g;
    return xml.replace(TOKEN, (m, rOpen, rInner, rClose) => {
      if (rOpen !== undefined) {
        const own = fillOf(rInner);
        const fill = own ?? paras.at(-1) ?? cells.at(-1) ?? null;
        if (!fill) return m;
        // a run with a fill of its own is looked at again in fixRunProps
        const fixed = own ? rInner : onFill(rInner, fill);
        return rOpen + (fixed === rInner ? keepColor(rInner, fill) : fixed) + rClose;
      }
      if (/^<w:r[\s>]/.test(m)) { // no properties at all
        const fill = paras.at(-1) ?? cells.at(-1) ?? null, inner = fill ? onFill("", fill) : "";
        return inner ? `${m}<w:rPr>${inner}</w:rPr>` : m;
      }
      if (m.startsWith("<w:tcPr>")) { if (cells.length) cells[cells.length - 1] = fillOf(m); return m; }
      if (m.startsWith("<w:pPr>")) { if (paras.length) paras[paras.length - 1] = fillOf(m); return m; }
      if (m === "</w:tc>") { cells.pop(); return m; }
      if (m === "</w:p>") { paras.pop(); return m; }
      if (m.startsWith("<w:tc")) { cells.push(null); return m; }
      if (!m.endsWith("/>")) paras.push(null); // <w:p ...> (an empty <w:p/> has no runs)
      return m;
    });
  }

  /** styles.xml: a style, or a table style's conditional part, with a kept fill keeps its text colour. */
  function markKeptStyles(xml) {
    const mark = (block) => {
      const fill = fillOf(/<w:tcPr>[\s\S]*?<\/w:tcPr>/.exec(block)?.[0] ?? /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(block)?.[0] ?? /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(block)?.[0] ?? "");
      if (!fill) return block;
      let found = false;
      const out = block.replace(/<w:rPr>([\s\S]*?)<\/w:rPr>/, (_, inner) => { found = true; const fixed = onFill(inner, fill); return `<w:rPr>${fixed === inner ? keepColor(inner, fill) : fixed}</w:rPr>`; });
      const inner = found ? "" : onFill("", fill);
      if (!inner) return out;
      const at = /<w:(?:tblPr|trPr|tcPr)\b|<\/w:tblStylePr>|$/.exec(block).index; // schema order: before the table properties
      return `${block.slice(0, at)}<w:rPr>${inner}</w:rPr>${block.slice(at)}`;
    };
    xml = xml.replace(/<w:tblStylePr\b[^>]*>[\s\S]*?<\/w:tblStylePr>/g, mark);
    // the style's own properties: the part before its first conditional part
    return xml.replace(/(<w:style\b[^>]*>)([\s\S]*?)(<\/w:style>)/g, (m, open, body, close) => {
      const cut = body.indexOf("<w:tblStylePr");
      const head = cut < 0 ? body : body.slice(0, cut);
      const marked = mark(head);
      return marked === head ? m : open + marked + (cut < 0 ? "" : body.slice(cut)) + close;
    });
  }

  function recolor(xml) {
    xml = xml.replace(/\s+w:theme(Color|Tint|Shade|Fill|FillTint|FillShade)="[^"]*"/g, "");
    xml = xml.replace(/<w:color\s+w:val="([0-9A-Fa-f]{6}|auto)"/g, (_, v) => { stats.color++; return `<w:color w:val="${v === "auto" ? textHex : isLight(v) ? v : hex(mapper.mapText(hexToRgb("#" + v)))}"`; });
    // shading (cells, paragraphs, runs): a dark fill is a surface designed for light text and keeps
    // its colour, like a dark header row in Word's own dark mode; light fills turn dark
    xml = xml.replace(/(<w:shd\b[^>]*?\bw:fill=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => { stats.fill++; return `${pre}${hex(mapper.mapSurface(hexToRgb("#" + v)))}"`; });
    xml = xml.replace(/(<w:(?:top|bottom|left|right|start|end|insideH|insideV|between|bar)\b[^>]*?\bw:color=")([0-9A-Fa-f]{6}|auto)"/g, (_, pre, v) => { stats.border++; return `${pre}${v === "auto" ? borderAuto : hex(mapper.mapPaint(hexToRgb("#" + v)))}"`; });
    // an underline with a colour of its own
    xml = xml.replace(/(<w:u\b[^>]*?\bw:color=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => `${pre}${hex(mapper.mapText(hexToRgb("#" + v)))}"`);
    // Word 2010+ text effects (w14:textFill / textOutline) override w:color: they are text colours
    xml = xml.replace(/<w14:text(Fill|Outline)\b[\s\S]*?<\/w14:text\1>/g, (block) =>
      block.replace(/(<w14:srgbClr\s+w14:val=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => { stats.color++; return `${pre}${hex(mapper.mapText(hexToRgb("#" + v)))}"`; }));
    xml = xml.replace(/(<a:srgbClr\s+val=")([0-9A-Fa-f]{6})"/g, (_, pre, v) => { stats.drawing++; return `${pre}${hex(mapper.mapPaint(hexToRgb("#" + v)))}"`; });
    // legacy VML shapes and text boxes
    xml = xml.replace(/\b(fillcolor|strokecolor)="#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})\b([^"]*)"/g, (_, attr, v, rest) => {
      const full = v.length === 3 ? v.replace(/./g, "$&$&") : v;
      stats.drawing++;
      return `${attr}="#${hex(mapper.mapPaint(hexToRgb("#" + full)))}${rest}"`;
    });
    return xml.replace(/<w:rPr>([\s\S]*?)<\/w:rPr>/g, (m, inner) => {
      // an <w:rPrChange> holds the previous formatting (tracked changes): only the part before it is current
      const cut = inner.indexOf("<w:rPrChange");
      const props = cut < 0 ? inner : inner.slice(0, cut);
      const fixed = fixRunProps(props);
      return fixed === props ? m : `<w:rPr>${fixed}${cut < 0 ? "" : inner.slice(cut)}</w:rPr>`;
    });
  }

  /**
   * Run properties (already recoloured): highlights become run shading (the fixed highlight palette has
   * no dark variants), and text on a run fill gets a colour that stays readable on it.
   */
  function fixRunProps(props) {
    const hl = /<w:highlight\s+w:val="([a-zA-Z]+)"\s*\/>/.exec(props);
    if (hl && HIGHLIGHT[hl[1]] && !/<w:shd\b/.test(props)) {
      stats.highlight++;
      props = props.replace(hl[0], "");
      props = insertBefore(props, AFTER_SHD, `<w:shd w:val="clear" w:color="auto" w:fill="${hex(mapper.mapSurface(hexToRgb("#" + HIGHLIGHT[hl[1]])))}"/>`);
    }
    const fill = /<w:shd\b[^>]*?\bw:fill="([0-9A-Fa-f]{6})"/.exec(props);
    if (!fill) return props;
    const back = hexToRgb("#" + fill[1]);
    const col = /<w:color\s+w:val="([0-9A-Fa-f]{6})"[^>]*\/>/.exec(props);
    const fg = hexToRgb("#" + (col ? col[1] : textHex));
    if (contrast(fg, back) >= 4.5) return props;
    // aim well above the 4.5:1 minimum: text on bright highlights should read like ordinary text
    const el = `<w:color w:val="${hex(mapper.ensureContrast(fg, back, 7))}"/>`;
    return col ? props.replace(col[0], el) : insertBefore(props, AFTER_COLOR, el);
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
    let xml = dec.decode(files[name]);
    // the theme attributes go first: a kept colour must not be overridden by its theme colour
    xml = xml.replace(/\s+w:theme(Color|Tint|Shade|Fill|FillTint|FillShade)="[^"]*"/g, "");
    xml = flattenShading(xml);
    xml = recolor(name === "word/styles.xml" ? markKeptStyles(xml) : markKept(markShapes(xml))).replaceAll('="' + KEEP, '="');
    if (name === MAIN) {
      // the page colour: set it, or replace an existing one (usually white)
      if (/<w:background\b/.test(xml)) xml = xml.replace(/(<w:background\b[^>]*?\bw:color=")[^"]*"/, `$1${hex(mapper.bg)}"`);
      else xml = xml.replace(/(<w:document\b[^>]*>)/, `$1<w:background w:color="${hex(mapper.bg)}"/>`);
    }
    if (name === "word/styles.xml") {
      xml = setDefaultTextColor(xml);
      if (mapper.link) xml = xml.replace(/<w:style\b[^>]*w:styleId="(?:Hyperlink|InternetLink)"[\s\S]*?<\/w:style>/g, (b) => b.replace(/<w:color\s+w:val="[0-9A-Fa-f]{6}"/, `<w:color w:val="${hex(mapper.link)}"`));
    }
    files[name] = enc.encode(xml);
  }
  // A document written by a small tool can lack these two parts. Without the settings Word does not show
  // the page colour, and without the styles nothing gives plain text its light colour.
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const addPart = (name, kind, xml) => {
    if (name in files) return;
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
  if (files["word/settings.xml"]) {
    let s = dec.decode(files["word/settings.xml"]);
    if (!/<w:displayBackgroundShape/.test(s)) {
      // schema order: after these elements, before everything else
      const pre = /<w:settings\b[^>]*>(?:\s*<w:(writeProtection|view|zoom|removePersonalInformation|removeDateAndTime|doNotDisplayPageBoundaries)\b[^>]*(?:\/>|>[\s\S]*?<\/w:\1>))*/;
      s = s.replace(pre, (m) => m + "<w:displayBackgroundShape/>");
    }
    files["word/settings.xml"] = enc.encode(s);
  }
  for (const name of Object.keys(files)) {
    if (!/^word\/theme\/theme\d*\.xml$/.test(name)) continue;
    // a system colour (windowText / window) is resolved by Office from the system, not from lastClr:
    // turn it into an explicit colour so the mapped value is used
    const t = dec.decode(files[name]).replace(/<a:sysClr\s+val="[^"]*"\s+lastClr="([0-9A-Fa-f]{6})"\s*\/>/g, '<a:srgbClr val="$1"/>').replace(/(<a:(dk1|lt1|dk2|lt2|accent\d|hlink|folHlink)>\s*<a:(?:srgbClr val|sysClr val="[^"]*" lastClr)=")([0-9A-Fa-f]{6})"/g,
      (_, pre, slot, v) => `${pre}${hex(slot === "hlink" && mapper.link ? mapper.link : slot.startsWith("dk") || slot.includes("lnk") ? mapper.mapText(hexToRgb("#" + v)) : mapper.mapPaint(hexToRgb("#" + v)))}"`);
    files[name] = enc.encode(t);
  }

  onProgress({ page: 2, total: 2, stage: "Processing images" });
  stats.images = recolorMedia(mupdf, files, /^word\/media\//, { mapper, imageMode, photoDim });
  const bytes = fflate.zipSync(files, { level: 6 });
  return { bytes, report: { ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, warnings: [], stats } };
}
