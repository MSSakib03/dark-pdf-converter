// PPTX -> dark PPTX: slides, layouts, masters, charts, tables and SmartArt are recoloured in place.

import { partName } from "./xml.js";
import { createMapper } from "./color.js";
import { drawingRecolorer, lightness, officeColors, parseTheme } from "./drawing.js";
import { htmlRecolorer } from "./css.js";
import { recolorMedia } from "./media.js";

export function convertPptx(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  const mapper = createMapper(theme), dec = new TextDecoder(), enc = new TextEncoder(), warnings = [];
  const read = (name) => (files[name] ? dec.decode(files[name]) : "");
  /** Part related to another one, by relationship type ("slideLayout", "slideMaster", "theme"). */
  const related = (name, type) => {
    const rels = read(name.replace(/([^/]+)$/, "_rels/$1.rels"));
    const target = (new RegExp(`<Relationship\\b[^>]*/${type}"[^>]*>`).exec(rels)?.[0].match(/\bTarget="([^"]+)"/) ?? [])[1];
    return target ? partName(target, name) : null;
  };
  const names = Object.keys(files), pick = (re) => names.filter((n) => re.test(n));
  const masters = {};
  for (const m of pick(/^ppt\/(slideMasters|notesMasters|handoutMasters)\/[^/]+\.xml$/)) {
    const xml = read(m), themeName = related(m, "theme"), clrMap = {};
    for (const a of (/<p:clrMap\b[^>]*>/.exec(xml)?.[0] ?? "").matchAll(/(\w+)="(\w+)"/g)) clrMap[a[1]] = a[2];
    masters[m] = { themeName, draw: drawingRecolorer({ mapper, theme: parseTheme(read(themeName ?? "")), clrMap }) };
  }
  const fallback = Object.values(masters)[0]?.draw ?? drawingRecolorer({ mapper, theme: parseTheme("") });
  const masterOf = (n) => { const l = related(n, "slideLayout"); return related(l ?? n, "slideMaster") ?? related(n, "notesMaster") ?? (masters[n] ? n : null); };
  const slides = pick(/^ppt\/slides\/[^/]+\.xml$/), out = {}, darkParts = new Set(), tableStyles = read("ppt/tableStyles.xml");
  const parts = [...slides, ...pick(/^ppt\/(slideLayouts|slideMasters|notesSlides|notesMasters|handoutMasters)\/[^/]+\.xml$/)];
  // a slide or a layout can swap the light and dark colours of its master
  const swapped = new Map();
  const drawOf = (n) => {
    const master = masters[masterOf(n)], own = [n, related(n, "slideLayout")].map((q) => q && /<a:overrideClrMapping\b[^>]*>/.exec(read(q))?.[0]).find(Boolean);
    if (!master || !own) return master?.draw ?? fallback;
    const key = master.themeName + own;
    if (!swapped.has(key)) swapped.set(key, drawingRecolorer({ mapper, theme: parseTheme(read(master.themeName ?? "")), clrMap: Object.fromEntries([...own.matchAll(/(\w+)="(\w+)"/g)].map((m) => [m[1], m[2]])) }));
    return swapped.get(key);
  };
  const { surface } = officeColors(mapper);
  /** The background a slide shows: its own, its layout's or its master's. */
  const backdrops = new Map(), shown = new Map();
  for (const n of parts) for (const part of [n, related(n, "slideLayout"), masterOf(n)]) {
    const bg = part && /<p:bg>([\s\S]*?)<\/p:bg>/.exec(read(part));
    if (!bg) continue;
    let b = backdrops.get(part);
    if (!b) backdrops.set(part, (b = { fill: drawOf(n).background(bg[1]), light: false }));
    if (b.fill && drawOf(n).lightOnPage(read(n))) b.light = true;
    shown.set(n, b);
    break;
  }
  parts.forEach((n, i) => {
    onProgress({ page: Math.min(i + 1, slides.length), total: slides.length, stage: "Recolouring slides" });
    const draw = drawOf(n), b = shown.get(n), dark = !!b?.fill && lightness(b.fill) < 0.45;
    if (dark) darkParts.add(n);
    // a background of medium lightness with light text on it was designed that way, too
    const page = b?.fill ? { fill: b.fill, now: b.light && lightness(b.fill) < 0.75 ? b.fill : surface(b.fill) } : undefined;
    out[n] = dark ? draw.freeze(read(n), tableStyles) : draw.recolor(read(n), page, tableStyles);
  });
  const darkSlides = slides.filter((n) => darkParts.has(n)).length;
  for (const n of pick(/^ppt\/(charts\/chart[^/]*|diagrams\/[^/]+|drawings\/[^/]+|tableStyles)\.xml$/)) out[n] = fallback.recolor(read(n)); // charts and diagrams
  for (const { themeName, draw } of Object.values(masters)) if (themeName && files[themeName]) out[themeName] ??= draw.theme(read(themeName));
  const allDark = slides.length > 0 && darkSlides === slides.length;
  if (allDark) warnings.push("This presentation is already dark, so it was left as it is.");
  else {
    for (const n in out) files[n] = enc.encode(out[n]);
    recolorMedia(mupdf, files, /^ppt\/media\//, { mapper, imageMode, photoDim, svg: htmlRecolorer(theme).svg });
    if (darkSlides) warnings.push(`${darkSlides} ${darkSlides === 1 ? "slide was" : "slides were"} already dark and kept.`);
  }
  return { bytes: fflate.zipSync(files, { level: 6 }), warnings, pages: slides.length };
}
