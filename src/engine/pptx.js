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
  // pictures first: text on a photo keeps the colours that were chosen for it
  const media = { ...files }, photos = new Map();
  recolorMedia(mupdf, media, /^ppt\/media\//, { mapper, imageMode, photoDim, svg: htmlRecolorer(theme).svg, photos });
  const pictureOf = (n) => { const rels = read(n.replace(/([^/]+)$/, "_rels/$1.rels")); return (id) => { const t = id && new RegExp(`<Relationship\\b[^>]*\\bId="${id}"[^>]*>`).exec(rels)?.[0].match(/\bTarget="([^"]+)"/)?.[1]; return t ? photos.get(partName(t, n)) ?? null : null; }; };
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
    const photo = pictureOf(part)(/<a:blip\b[^>]*\br:embed="([^"]+)"/.exec(bg[1])?.[1]);
    if (!b) backdrops.set(part, (b = photo ? { fill: photo, light: false, photo: true } : { fill: drawOf(n).background(bg[1]), light: false }));
    if (b.fill && drawOf(n).lightOnPage(read(n))) b.light = true;
    shown.set(n, b);
    break;
  }
  /** Charts, diagrams and drawings that a part shows. */
  const inside = (n) => [...read(n.replace(/([^/]+)$/, "_rels/$1.rels")).matchAll(/<Relationship\b[^>]*\bTarget="([^"]+)"[^>]*>/g)].filter((m) => !/TargetMode="External"/.test(m[0])).map((m) => partName(m[1], n)).filter((p) => files[p] && /^ppt\/(charts\/chart[^/]*|diagrams\/[^/]+|drawings\/[^/]+)\.xml$/.test(p));
  /** Text colour of a shape that has none of its own, as the author saw it: of its placeholder in the layout and the master. */
  const usualColor = (n, draw) => {
    const layout = related(n, "slideLayout"), master = masterOf(n), style = (tag) => draw.levelColor(new RegExp(`<p:${tag}>[\\s\\S]*?</p:${tag}>`).exec(read(master))?.[0] ?? "");
    return (xml) => {
      const ph = /<p:ph\b[^>]*>/.exec(xml)?.[0];
      if (!ph) return draw.usual();
      const type = /\btype="(\w+)"/.exec(ph)?.[1] ?? "body", idx = /\bidx="(\d+)"/.exec(ph)?.[1], title = /^(title|ctrTitle)$/.test(type);
      for (const part of [layout, master]) for (const [sp] of read(part).matchAll(/<p:sp>[\s\S]*?<\/p:sp>/g)) {
        const other = /<p:ph\b[^>]*>/.exec(sp)?.[0], t = other && (/\btype="(\w+)"/.exec(other)?.[1] ?? "body");
        if (!other || !(title ? /^(title|ctrTitle)$/.test(t) : (idx !== undefined && part === layout && new RegExp(`\\bidx="${idx}"`).test(other)) || t === type)) continue;
        const c = draw.levelColor(/<a:lstStyle>[\s\S]*?<\/a:lstStyle>/.exec(sp)?.[0] ?? "");
        if (c) return c;
      }
      return (title ? style("titleStyle") : /^(dt|ftr|sldNum)$/.test(type) ? style("otherStyle") : style("bodyStyle")) ?? draw.usual();
    };
  };
  parts.forEach((n, i) => {
    onProgress({ page: Math.min(i + 1, slides.length), total: slides.length, stage: "Recolouring slides" });
    const draw = drawOf(n), b = shown.get(n), dark = !!b?.fill && !b.photo && lightness(b.fill) < 0.45, usual = usualColor(n, draw);
    if (dark) darkParts.add(n);
    // a background of medium lightness with light text on it was designed that way, too
    const page = { fill: b?.fill ?? null, now: b?.fill ? (b.photo || (b.light && lightness(b.fill) < 0.75) ? b.fill : surface(b.fill)) : null, usual, picture: pictureOf(n) };
    out[n] = dark ? draw.freeze(read(n), tableStyles, { fill: b.fill, now: b.fill }, usual) : draw.recolor(read(n), page, tableStyles);
    // charts and diagrams go with the slide that shows them
    for (const m of inside(n)) for (const part of [m, ...inside(m)]) out[part] ??= dark ? draw.freeze(read(part), "", { fill: b.fill, now: b.fill }) : draw.recolor(read(part), { fill: page.fill, now: page.now });
  });
  const darkSlides = slides.filter((n) => darkParts.has(n)).length;
  for (const n of pick(/^ppt\/(charts\/chart[^/]*|diagrams\/[^/]+|drawings\/[^/]+|tableStyles)\.xml$/)) out[n] ??= fallback.recolor(read(n));
  for (const { themeName, draw } of Object.values(masters)) if (themeName && files[themeName]) out[themeName] ??= draw.theme(read(themeName));
  const allDark = slides.length > 0 && darkSlides === slides.length;
  if (allDark) warnings.push("This presentation is already dark, so it was left as it is.");
  else {
    Object.assign(files, media);
    for (const n in out) files[n] = enc.encode(out[n]);
    if (darkSlides) warnings.push(`${darkSlides} ${darkSlides === 1 ? "slide was" : "slides were"} already dark and kept.`);
  }
  return { bytes: fflate.zipSync(files, { level: 6 }), warnings, pages: slides.length };
}
