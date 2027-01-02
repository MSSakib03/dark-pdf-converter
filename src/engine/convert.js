// Entry point for every supported format: looks at the content, not at the file name.

import { convertPdf } from "./pdf.js";
import { convertDocx } from "./docx.js";
import { convertPptx } from "./pptx.js";
import { convertXlsx } from "./xlsx.js";
import { convertEpub } from "./epub.js";
import { convertImageFile } from "./media.js";
import { convertText } from "./text.js";
import { ConversionError } from "./errors.js";

const starts = (b, ...v) => v.every((x, i) => b[i] === x);

/** @returns {{ kind: "pdf"|"docx"|"pptx"|"xlsx"|"epub"|"png"|"jpg", bytes: Uint8Array, report: any }} */
export function convertFile(mupdf, fflate, input, options) {
  // text files have no signature: the name decides
  const text = /\.(txt|text|md|markdown|html?|xhtml)$/i.exec(options.fileName ?? "")?.[1].toLowerCase();
  if (text && !starts(input, 0x25, 0x50, 0x44, 0x46) && !starts(input, 0x50, 0x4b, 0x03, 0x04)) {
    const t0 = Date.now(), { bytes, warnings } = convertText(input, /^(md|markdown)$/.test(text) ? "md" : /htm/.test(text) ? "html" : "txt", options);
    return { kind: "html", bytes, report: { ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, warnings } };
  }
  if (!input.length) throw new ConversionError("corrupt", "This file is empty.");
  if (options.direction === "light" && !/\.pdf$/i.test(options.fileName ?? "") && !new TextDecoder("latin1").decode(input.subarray(0, 1024)).includes("%PDF")) throw new ConversionError("unsupported", "Only PDF files can be turned light again.");
  if (starts(input, 0x89, 0x50, 0x4e, 0x47)) return { kind: "png", ...convertImageFile(mupdf, input, options) };
  if (starts(input, 0xff, 0xd8, 0xff)) return { kind: "jpg", ...convertImageFile(mupdf, input, options) };
  if (starts(input, 0xd0, 0xcf, 0x11)) throw new ConversionError("unsupported", "This is an old Office file (.doc, .xls, .ppt) or a password-protected one. Save it as an unprotected .docx, .xlsx or .pptx file first.");
  // "%PDF" may be preceded by junk bytes; the spec allows the header anywhere in the first 1 KB
  if (!starts(input, 0x50, 0x4b)) {
    if (new TextDecoder("latin1").decode(input.subarray(0, 1024)).includes("%PDF")) return { kind: "pdf", ...convertPdf(mupdf, input, options) };
    // the name promises a format that the content does not have: a broken download, or a renamed file
    const named = /\.(pdf|docx|pptx|xlsx|epub|png|jpe?g)$/i.exec(options.fileName ?? "")?.[1].toUpperCase();
    if (named) throw new ConversionError("corrupt", `This is not a working ${named} file: it is damaged, or another kind of file was given this name.`);
    throw new ConversionError("unsupported", "Unsupported file type. Choose a PDF, DOCX, PPTX, XLSX, EPUB, picture or text file.");
  }
  const t0 = Date.now();
  let files;
  try { files = fflate.unzipSync(input); } catch { throw new ConversionError("corrupt", "This file is damaged and could not be opened."); }
  for (const n of Object.keys(files)) if (n.endsWith("/")) delete files[n]; // folder entries
  const kind = files["ppt/presentation.xml"] ? "pptx" : files["xl/workbook.xml"] ? "xlsx" : files["META-INF/container.xml"] ? "epub" : "docx";
  if (kind === "docx") return { kind, ...convertDocx(mupdf, fflate, input, options) };
  const { bytes, warnings, pages } = { pptx: convertPptx, xlsx: convertXlsx, epub: convertEpub }[kind](mupdf, fflate, files, options);
  return { kind, bytes, report: { pages, ms: Date.now() - t0, inputBytes: input.length, outputBytes: bytes.length, warnings } };
}
