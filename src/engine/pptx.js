// PPTX -> dark PPTX: slides, layouts, masters, charts, tables and SmartArt are recoloured in place.

import { createMapper } from "./color.js";
import { drawingRecolorer, lightness, parseTheme } from "./drawing.js";
import { recolorMedia } from "./media.js";

export function convertPptx(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  const mapper = createMapper(theme), dec = new TextDecoder(), enc = new TextEncoder(), warnings = [];
  const read = (name) => (files[name] ? dec.decode(files[name]) : "");
  /** Part related to another one, by relationship type ("slideLayout", "slideMaster", "theme"). */
  const related = (name, type) => {
    const rels = read(name.replace(/([^/]+)$/, "_rels/$1.rels"));
    const target = (new RegExp(`<Relationship\\b[^>]*/${type}"[^>]*>`).exec(rels)?.[0].match(/\bTarget="([^"]+)"/) ?? [])[1];
    return target ? new URL(target, "file:///" + name).pathname.slice(1) : null;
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
  /** Is the background a slide shows (its own, its layout's or its master's) dark by design? */
  const isDark = (n, draw) => {
    for (const part of [n, related(n, "slideLayout"), masterOf(n)]) {
      const bg = part && /<p:bg>([\s\S]*?)<\/p:bg>/.exec(read(part));
      if (bg) { const c = draw.firstColor(bg[1]); return !!c && lightness(c) < 0.45; }
    }
    return false;
  };

  const slides = pick(/^ppt\/slides\/[^/]+\.xml$/), out = {}, darkParts = new Set();
  const parts = [...slides, ...pick(/^ppt\/(slideLayouts|slideMasters|notesSlides|notesMasters|handoutMasters)\/[^/]+\.xml$/)];
  parts.forEach((n, i) => {
    onProgress({ page: Math.min(i + 1, slides.length), total: slides.length, stage: "Recolouring slides" });
    const draw = masters[masterOf(n)]?.draw ?? fallback, dark = isDark(n, draw);
    if (dark) darkParts.add(n);
    out[n] = dark ? draw.freeze(read(n)) : draw.recolor(read(n));
  });
  const darkSlides = slides.filter((n) => darkParts.has(n)).length;
  for (const n of pick(/^ppt\/(charts\/chart[^/]*|diagrams\/[^/]+|drawings\/[^/]+|tableStyles)\.xml$/)) out[n] = fallback.recolor(read(n));
  for (const { themeName, draw } of Object.values(masters)) if (themeName && files[themeName]) out[themeName] ??= draw.theme(read(themeName));
  const allDark = slides.length > 0 && darkSlides === slides.length;
  if (allDark) warnings.push("This presentation is already dark, so it was left as it is.");
  else {
    for (const n in out) files[n] = enc.encode(out[n]);
    recolorMedia(mupdf, files, /^ppt\/media\//, { mapper, imageMode, photoDim });
    if (darkSlides) warnings.push(`${darkSlides} ${darkSlides === 1 ? "slide was" : "slides were"} already dark and kept.`);
  }
  return { bytes: fflate.zipSync(files, { level: 6 }), warnings, pages: slides.length };
}
