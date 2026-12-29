// The files in the list and what is known about them.
import type { ConversionReport, FileKind, PageEdits, PageMode } from "./protocol";
import type { Progress } from "./workers";

export type Status = "queued" | "converting" | "done" | "error" | "password";
/** A Blob: the browser may keep large results on disk instead of in memory. */
export interface ConvertResult { kind: FileKind; output: Blob; report: ConversionReport }
export interface Job {
  id: string;
  file: File;
  status: Status;
  progress?: Progress;
  result?: ConvertResult;
  resultKey?: string; // the settings the result was made with
  resultAt?: number; // when it was made
  error?: string;
  errorKey?: string; // the settings it failed with: not tried again by itself until they change
  password?: string;
  pageModes?: Record<number, PageMode>; // 1-based page -> manual mode
  pageEdits?: PageEdits; // 1-based page -> removed, turned, areas kept
  downloaded?: boolean; // the current result was saved (no "leave page?" warning for it)
  stored?: boolean; // the current result survives a reload (see store.ts)
}

export const MIME: Record<FileKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  epub: "application/epub+zip", png: "image/png", jpg: "image/jpeg", html: "text/html",
};
/** File name ending for a type, for files that come without one. */
export const extensionOf = (type: string) => { const k = (Object.keys(MIME) as FileKind[]).find((x) => MIME[x] === type.split(";")[0]); return k ? "." + k : type.startsWith("text/plain") ? ".txt" : type.startsWith("text/markdown") ? ".md" : /^image\/(webp|avif|gif|bmp|heic|heif)$/.exec(type)?.[1].replace(/^/, ".") ?? ""; };
const EXTENSION = /\.(pdf|docx|pptx|xlsx|epub|png|jpe?g|txt|text|md|markdown|html?|xhtml)$/i;
/** Pictures the browser can open but the engine cannot: they are turned into PNG when they are added. */
export const OTHER_PICTURE = /\.(webp|avif|gif|bmp|heic|heif)$/i;
export const ACCEPT = [".pdf,.docx,.pptx,.xlsx,.epub,.png,.jpg,.jpeg,.txt,.text,.md,.markdown,.html,.htm,.xhtml,.webp,.avif,.gif,.bmp,.heic,.heif", ...Object.values(MIME), "text/plain,text/markdown,application/xhtml+xml,image/webp,image/avif,image/gif,image/bmp,image/heic,image/heif"].join(",");
export const isSupported = (name: string) => EXTENSION.test(name) || OTHER_PICTURE.test(name);
export const kindOf = (f: File) => { const e = EXTENSION.exec(f.name)?.[1].toLowerCase() ?? "pdf"; return (/^(txt|text|md|markdown|html?|xhtml)$/.test(e) ? "html" : e.replace("jpeg", "jpg")) as FileKind; };

/** A picture of another kind under the name of a JPG or PNG, as messengers and websites save them. */
export async function isOtherPicture(file: File) {
  if (!/\.(png|jpe?g)$/i.test(file.name)) return false;
  const head = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  return /^RIFF[\s\S]{4}WEBP|^GIF8|^BM|^[\s\S]{4}ftyp/.test(head);
}
/** Pages of the original that the converted file does not have: removed by hand, or missing in a damaged file. */
export const absentPages = (edits: PageEdits | undefined, report?: ConversionReport) =>
  [...new Set([...Object.keys(edits ?? {}).map(Number).filter((n) => edits![n].remove), ...(report?.pageReports ?? []).filter((r) => r.type === "missing").map((r) => r.page)])].sort((a, b) => a - b);

/** A WebP, AVIF, GIF, BMP or HEIC picture as a PNG file, decoded by the browser. Rejects when it cannot. */
export async function toPng(file: File): Promise<File> {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/png"));
    if (!blob) throw new Error("no picture");
    return new File([blob], file.name.replace(OTHER_PICTURE, "").replace(/\.(png|jpe?g)$/i, "") + ".png", { type: "image/png", lastModified: file.lastModified });
  } finally { bitmap.close(); }
}
/** Kinds whose pages can be drawn in the preview (Word documents are drawn in another way). */
export const hasPages = (k: FileKind) => k === "pdf" || k === "epub" || k === "png" || k === "jpg";
export const outName = (f: File, kind: FileKind, light = false) => f.name.replace(EXTENSION, "") + `-${light ? "light" : "dark"}.${kind}`;
export const fmtSize = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);

let seq = 0;
/** Unique across reloads and tabs, which share the stored list (crypto.randomUUID needs HTTPS). */
export const newId = () => `job-${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}-${++seq}`;

export function download(data: Blob | Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  // generous: slow devices (and iOS Safari) may still be reading the blob after several seconds
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
