// Several converted files -> one PDF, in the order given. PDFs give their pages; pictures become one page each.

import { ConversionError } from "./errors.js";
import { exifOrientation } from "./media.js";
import { saveOptions } from "./pdf.js";

const A4 = [595.28, 841.89];

/**
 * Add the pages of a converted PDF. MuPDF's graftPage takes the page content only: links and bookmarks are made
 * again for the new page numbers. Form fields and comments are kept as what they look like: fields of
 * several files cannot share one form (equal names would become one field).
 */
function addPdf(mupdf, out, src, first) {
  const n = src.countPages();
  const links = Array.from({ length: n }, (_, i) => {
    const page = src.loadPage(i), list = [];
    try {
      for (const l of page.getLinks()) {
        try { list.push(l.isExternal() ? { box: l.getBounds(), uri: l.getURI() } : { box: l.getBounds(), dest: src.resolveLinkDestination(l) }); } catch { /* a link that leads nowhere */ }
      }
    } finally { page.destroy(); }
    return list;
  });
  const tree = (items) => (items ?? []).map((o) => ({ title: o.title ?? "", page: o.page, uri: o.uri, open: o.open, down: tree(o.down) }));
  let outline = [];
  try { outline = tree(src.loadOutline()); } catch { /* damaged bookmarks */ }
  const layers = src.getTrailer().get("Root").get("OCProperties"), groups = [];
  for (let i = 0; i < n; i++) { // what is meant for paper only is not seen on the screen, so it must not become part of the page
    const annots = src.findPage(i).get("Annots");
    if (annots.isArray()) for (let k = annots.length - 1; k >= 0; k--) { const f = annots.get(k).get("F"); if (f.isNumber() && f.asNumber() & 32) annots.delete(k); }
  }
  // comments and fields become part of the page; links are no part of its look
  src.bake(true, true);
  // one map for the whole file: what its pages share (fonts, images) is copied once
  const map = out.newGraftMap();
  try {
    for (let i = 0; i < n; i++) {
      map.graftPage(-1, src, i);
      const page = out.findPage(first + i), group = src.findPage(i).getInheritable("Group"); // not copied by MuPDF: the colour space the page is blended in
      if (group.isDictionary() && page.get("Group").isNull()) page.put("Group", map.graftObject(group));
    }
    // layers: which ones are switched off
    const all = layers.isDictionary() ? layers.get("OCGs") : null, d = all && layers.get("D").isDictionary() ? layers.get("D") : null;
    const has = (list, g) => { for (let k = 0; list?.isArray() && k < list.length; k++) if (list.get(k).asIndirect() === g.asIndirect()) return true; return false; };
    const base = d?.get("BaseState").isName() ? d.get("BaseState").asName() : "ON";
    for (let k = 0; all?.isArray() && k < all.length; k++) { const g = all.get(k); if (g.isIndirect()) groups.push({ ref: map.graftObject(g), off: base === "OFF" ? !has(d.get("ON"), g) : has(d?.get("OFF"), g) }); }
  } finally { map.destroy?.(); }
  links.forEach((list, i) => {
    if (!list.length) return;
    const page = out.loadPage(first + i);
    try {
      for (const l of list) {
        if (l.dest && !(l.dest.page >= 0 && l.dest.page < n)) continue;
        page.createLink(l.box, l.uri ?? out.formatLinkURI({ ...l.dest, chapter: 0, page: first + l.dest.page }));
      }
    } finally { page.destroy(); }
  });
  const moved = (items) => items.map((o) => ({ title: o.title, page: o.page >= 0 && o.page < n ? first + o.page : undefined, uri: /^[a-z][a-z\d+.-]*:/i.test(o.uri ?? "") ? o.uri : undefined, down: moved(o.down) }));
  return { down: moved(outline), groups };
}

/** Bookmarks as outline objects: [{ title, page (0-based) or uri, down }]. Returns { first, last, count } of a level. */
function outlineLevel(out, parent, list, open) {
  const items = list.map(() => out.addObject(out.newDictionary()));
  let count = 0;
  list.forEach((m, k) => {
    const it = items[k];
    it.put("Title", out.newString(m.title || " ")); it.put("Parent", parent);
    if (m.page !== undefined) { const dest = out.newArray(); dest.push(out.findPage(m.page)); dest.push(out.newName("Fit")); it.put("Dest", dest); }
    else if (m.uri) { const a = out.newDictionary(); a.put("S", out.newName("URI")); a.put("URI", out.newString(m.uri)); it.put("A", a); }
    if (k > 0) it.put("Prev", items[k - 1]);
    if (k < items.length - 1) it.put("Next", items[k + 1]);
    count++;
    if (m.down?.length) {
      const sub = outlineLevel(out, it, m.down, false);
      it.put("First", sub.first); it.put("Last", sub.last); it.put("Count", open ? sub.count : -sub.count);
      if (open) count += sub.count;
    }
  });
  return { first: items[0], last: items[items.length - 1], count };
}

/**
 * @param {Array<{ bytes: Uint8Array, kind: "pdf"|"png"|"jpg", name: string, password?: string }>} parts
 * @param {{ compress?: string, outputPassword?: string, onProgress?: Function }} options
 * @returns {{ bytes: Uint8Array, pages: number }}
 */
export function mergeToPdf(mupdf, parts, options = {}) {
  const out = new mupdf.PDFDocument(), marks = [], layers = [], onProgress = options.onProgress ?? (() => {});
  try {
    parts.forEach((part, k) => {
      onProgress({ page: k + 1, total: parts.length, stage: "Adding " + part.name });
      const first = out.countPages();
      let down = [];
      if (part.kind === "pdf") {
        const src = new mupdf.PDFDocument(part.bytes);
        try {
          if (src.needsPassword() && !(part.password && src.authenticatePassword(part.password))) throw new ConversionError("password-required", `${part.name} is password-protected and cannot be added.`);
          const added = addPdf(mupdf, out, src, first);
          down = added.down; layers.push(...added.groups);
        } finally { src.destroy(); }
      } else {
        const image = new mupdf.Image(part.bytes);
        try {
          // as large as an A4 sheet allows, in the picture's own proportions and orientation
          // phone photos are stored sideways, with a note how to turn them
          const o = part.kind === "jpg" ? exifOrientation(part.bytes) : 1, iw = image.getWidth(), ih = image.getHeight();
          const [w, h] = o >= 5 ? [ih, iw] : [iw, ih], [pw, ph] = w > h ? [A4[1], A4[0]] : A4, s = Math.min(pw / w, ph / h);
          const res = out.newDictionary(), xo = out.newDictionary();
          xo.put("Im", out.addImage(image)); res.put("XObject", xo);
          const W = +(w * s).toFixed(2), H = +(h * s).toFixed(2);
          // unit square of the picture -> page, for the eight EXIF orientations
          const m = [[W, 0, 0, H, 0, 0], [-W, 0, 0, H, W, 0], [-W, 0, 0, -H, W, H], [W, 0, 0, -H, 0, H], [0, -H, -W, 0, W, H], [0, -H, W, 0, 0, H], [0, H, W, 0, 0, 0], [0, H, -W, 0, W, 0]][o - 1];
          out.insertPage(-1, out.addPage([0, 0, w * s, h * s], 0, res, `q ${m.join(" ")} cm /Im Do Q`));
        } finally { image.destroy(); }
      }
      if (out.countPages() > first) marks.push({ title: part.name, page: first, down });
    });
    if (!out.countPages()) throw new ConversionError("no-pages", "There is nothing to merge.");
    // one bookmark per file, with the file's own ones below it
    if (marks.length > 1 || marks[0].down.length) {
      const root = out.addObject(out.newDictionary()), { first, last, count } = outlineLevel(out, root, marks, false);
      root.put("Type", out.newName("Outlines")); root.put("First", first); root.put("Last", last); root.put("Count", count);
      out.getTrailer().get("Root").put("Outlines", root);
    }
    if (layers.length) {
      const list = (items) => { const a = out.newArray(); items.forEach((g) => a.push(g.ref)); return a; };
      const props = out.newDictionary(), d = out.newDictionary();
      d.put("Order", list(layers)); d.put("OFF", list(layers.filter((g) => g.off)));
      props.put("OCGs", list(layers)); props.put("D", d);
      out.getTrailer().get("Root").put("OCProperties", props);
    }
    const buf = out.saveToBuffer(saveOptions({ compress: options.compress, outputPassword: options.outputPassword ?? "" }));
    const bytes = buf.asUint8Array().slice();
    buf.destroy();
    return { bytes, pages: marks.length ? out.countPages() : 0 };
  } finally { out.destroy(); }
}
