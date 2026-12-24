// Several converted files -> one PDF, in the order given. PDFs give their pages; pictures become one page each.

import { ConversionError } from "./errors.js";
import { saveOptions } from "./pdf.js";

const A4 = [595.28, 841.89];

/**
 * @param {Array<{ bytes: Uint8Array, kind: "pdf"|"png"|"jpg", name: string, password?: string }>} parts
 * @param {{ compress?: string, outputPassword?: string, onProgress?: Function }} options
 * @returns {{ bytes: Uint8Array, pages: number }}
 */
export function mergeToPdf(mupdf, parts, options = {}) {
  const out = new mupdf.PDFDocument(), marks = [], onProgress = options.onProgress ?? (() => {});
  try {
    parts.forEach((part, k) => {
      onProgress({ page: k + 1, total: parts.length, stage: "Adding " + part.name });
      const first = out.countPages();
      if (part.kind === "pdf") {
        const src = new mupdf.PDFDocument(part.bytes);
        try {
          if (src.needsPassword() && !(part.password && src.authenticatePassword(part.password))) throw new ConversionError("password-required", `${part.name} is password-protected and cannot be added.`);
          for (let i = 0, n = src.countPages(); i < n; i++) out.graftPage(-1, src, i);
        } finally { src.destroy(); }
      } else {
        const image = new mupdf.Image(part.bytes);
        try {
          // as large as an A4 sheet allows, in the picture's own proportions and orientation
          const w = image.getWidth(), h = image.getHeight(), [pw, ph] = w > h ? [A4[1], A4[0]] : A4, s = Math.min(pw / w, ph / h);
          const res = out.newDictionary(), xo = out.newDictionary();
          xo.put("Im", out.addImage(image)); res.put("XObject", xo);
          out.insertPage(-1, out.addPage([0, 0, w * s, h * s], 0, res, `q ${(w * s).toFixed(2)} 0 0 ${(h * s).toFixed(2)} 0 0 cm /Im Do Q`));
        } finally { image.destroy(); }
      }
      if (out.countPages() > first) marks.push({ title: part.name, page: first });
    });
    if (!out.countPages()) throw new ConversionError("no-pages", "There is nothing to merge.");
    // one bookmark per file
    if (marks.length > 1) {
      const root = out.addObject(out.newDictionary()), items = marks.map(() => out.addObject(out.newDictionary()));
      marks.forEach((m, k) => {
        const it = items[k], dest = out.newArray();
        dest.push(out.findPage(m.page)); dest.push(out.newName("Fit"));
        it.put("Title", out.newString(m.title)); it.put("Parent", root); it.put("Dest", dest);
        if (k > 0) it.put("Prev", items[k - 1]);
        if (k < items.length - 1) it.put("Next", items[k + 1]);
      });
      root.put("Type", out.newName("Outlines")); root.put("First", items[0]); root.put("Last", items[items.length - 1]); root.put("Count", items.length);
      out.getTrailer().get("Root").put("Outlines", root);
    }
    const buf = out.saveToBuffer(saveOptions({ compress: options.compress, outputPassword: options.outputPassword ?? "" }));
    const bytes = buf.asUint8Array().slice();
    buf.destroy();
    return { bytes, pages: marks.length ? out.countPages() : 0 };
  } finally { out.destroy(); }
}
