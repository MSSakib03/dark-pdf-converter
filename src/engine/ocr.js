// Invisible, searchable text for scanned pages. The text comes from an OCR engine as one-page PDFs that
// hold only invisible text (render mode 3); each one is laid over its page as a form.

import { saveOptions } from "./pdf.js";
import { ConversionError } from "./errors.js";

const inv = ([a, b, c, d, e, f]) => { const k = a * d - b * c; return [d / k, -b / k, -c / k, a / k, (c * f - d * e) / k, (b * e - a * f) / k]; };
const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];

/**
 * @param {Uint8Array} bytes the converted PDF
 * @param {{ page: number, pdf: Uint8Array }[]} layers page: 1-based
 * @param {{ outputPassword?: string, compress?: string }} options the ones the PDF was converted with
 */
export function addTextLayers(mupdf, bytes, layers, options = {}) {
  const doc = new mupdf.PDFDocument(bytes);
  try {
    if (doc.needsPassword() && !doc.authenticatePassword(options.outputPassword ?? "")) throw new ConversionError("internal", "The converted file could not be opened again.");
    for (const { page: number, pdf } of layers) {
      const src = new mupdf.PDFDocument(pdf), page = doc.loadPage(number - 1);
      try {
        const sp = src.findPage(0), mb = sp.getInheritable("MediaBox"), box = [0, 1, 2, 3].map((k) => mb.get(k).asNumber());
        const buf = sp.get("Contents").readStream(), content = buf.asUint8Array().slice();
        buf.destroy();
        // text page (origin bottom left) -> page as displayed (origin top left, rotation applied) -> page space
        const b = page.getBounds(), sx = (b[2] - b[0]) / (box[2] - box[0]), sy = (b[3] - b[1]) / (box[3] - box[1]);
        const m = mul([sx, 0, 0, -sy, b[0] - box[0] * sx, b[3] + box[1] * sy], inv(page.getTransform()));
        const form = doc.newDictionary(), arr = (v) => { const a = doc.newArray(); v.forEach((x) => a.push(x)); return a; };
        form.put("Type", doc.newName("XObject")); form.put("Subtype", doc.newName("Form"));
        form.put("BBox", arr(box)); form.put("Matrix", arr(m));
        form.put("Resources", doc.graftObject(sp.getInheritable("Resources")));
        const ref = doc.addStream(content, form), name = "DkOcr" + ref.asIndirect(), pobj = page.getObject();
        let res = pobj.getInheritable("Resources");
        if (!res.isDictionary()) { pobj.put("Resources", doc.newDictionary()); res = pobj.get("Resources"); }
        let xo = res.get("XObject");
        if (!xo.isDictionary()) { res.put("XObject", doc.newDictionary()); xo = res.get("XObject"); }
        xo.put(name, ref);
        // before the page's own content, whose graphics state may be left changed at the end
        const old = pobj.get("Contents"), list = doc.newArray();
        list.push(doc.addStream(`q /${name} Do Q\n`, {}));
        if (old.isArray()) for (let k = 0; k < old.length; k++) list.push(old.get(k)); else if (!old.isNull()) list.push(old);
        pobj.put("Contents", list);
      } finally { page.destroy(); src.destroy(); }
    }
    const out = doc.saveToBuffer(saveOptions(options)), result = out.asUint8Array().slice();
    out.destroy();
    return result;
  } finally { doc.destroy(); }
}
