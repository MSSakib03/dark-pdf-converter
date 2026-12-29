// EPUB -> dark EPUB: colours in the style sheets and pages are recoloured; the text still reflows.

import { decodeText, htmlRecolorer } from "./css.js";
import { recolorMedia } from "./media.js";
import { ConversionError } from "./errors.js";

export function convertEpub(mupdf, fflate, files, { theme, imageMode = "smart", photoDim = 1, onProgress = () => {} }) {
  if (files["META-INF/rights.xml"] || files["META-INF/license.lcpl"]) throw new ConversionError("unsupported", "This e-book is protected with DRM and cannot be converted.");
  const { mapper, css, page, svg, collect } = htmlRecolorer(theme), enc = new TextEncoder();
  const names = Object.keys(files), pages = names.filter((n) => /\.(x?html?|xml)$/i.test(n) && !/^META-INF\//.test(n));
  const sheets = names.filter((n) => /\.css$/i.test(n));
  const texts = sheets.map((n) => decodeText(files[n], true)), last = (n) => n.slice(n.lastIndexOf("/") + 1);
  sheets.forEach((n, i) => collect(texts[i], last(n), texts.some((t) => /@import/i.test(t) && t.includes(last(n)))));
  for (const n of sheets) css(decodeText(files[n], true)); // whether there are bright boxes counts for all files
  let count = 0;
  pages.forEach((n, i) => {
    onProgress({ page: i + 1, total: pages.length, stage: "Recolouring chapters" });
    const s = decodeText(files[n], true);
    if (!/<html\b/i.test(s)) return;
    count++;
    files[n] = enc.encode(page(s));
  });
  if (!count) throw new ConversionError("corrupt", "No readable chapters were found in this e-book.");
  for (const n of sheets) files[n] = enc.encode(css(decodeText(files[n], true)));
  recolorMedia(mupdf, files, /./, { mapper, imageMode, photoDim, svg, turn: true });
  // the format requires "mimetype" to be the first entry, uncompressed
  const { mimetype, ...rest } = files;
  return { bytes: fflate.zipSync({ mimetype: [mimetype ?? enc.encode("application/epub+zip"), { level: 0 }], ...rest }, { level: 6 }), warnings: [] };
}
