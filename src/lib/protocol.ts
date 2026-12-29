// Messages exchanged with the workers.

/** link: colour of links (without it, links keep their own hue). brightness, contrast: -100..100. */
export interface ThemeColors { bg: string; text: string; link?: string; brightness?: number; contrast?: number }
export type PageMode = "auto" | "keep" | "invert";
export type CoverMode = "convert" | "keep-front" | "keep-both";
export type Compression = "off" | "balanced" | "small";
export type FileKind = "pdf" | "docx" | "pptx" | "xlsx" | "epub" | "png" | "jpg" | "html"; // html: made from a text file
/** Changes to one page. keep: areas left as in the original, as fractions of the page before any rotation. */
export interface PageEdit { remove?: boolean; rotate?: number; keep?: Area[] }
export type Area = [number, number, number, number];
export type PageEdits = Record<number, PageEdit>;
/** A converted file that goes into a merged PDF. */
export interface MergePart { bytes: ArrayBuffer; kind: "pdf" | "png" | "jpg"; name: string; password?: string }

/** Options of the engine (src/engine/convert.js). */
export interface ConvertOptions {
  theme: ThemeColors;
  password?: string;
  imageMode: "smart" | "keep";
  photoDim: number; // 0.3..1
  pageModes?: Record<number, PageMode>;
  cover?: CoverMode;
  compress?: Compression;
  saveMemory?: boolean;
  outputPassword?: string;
  findUnsearchable?: boolean; // report the pages that need OCR
  pageEdits?: PageEdits;
  direction?: "dark" | "light"; // light: a dark PDF becomes a light one again, for printing
  fileName?: string; // text files are recognised by their name
  helpers?: number; // PDF: helper workers that prepare images on other cores (set by ConvertClient)
}

/** Mode a page gets when none was chosen for it: covers may be kept. */
export function defaultPageMode(page: number, pageCount: number, cover: CoverMode | undefined): PageMode {
  if ((cover === "keep-front" || cover === "keep-both") && page === 1) return "keep";
  if (cover === "keep-both" && page === pageCount && pageCount > 1) return "keep";
  return "auto";
}

export interface TextLayer { page: number; pdf: Uint8Array }

export type ToConvertWorker =
  | { type: "convert"; jobId: string; bytes: ArrayBuffer; options: ConvertOptions }
  | { type: "merge"; jobId: string; bytes: ArrayBuffer; parts: MergePart[]; options: Pick<ConvertOptions, "outputPassword" | "compress"> }
  | { type: "add-text"; jobId: string; bytes: ArrayBuffer; layers: TextLayer[]; options: Pick<ConvertOptions, "outputPassword" | "compress"> };

export type FromConvertWorker =
  | { type: "ready" }
  | { type: "progress"; jobId: string; page: number; total: number; stage: string }
  | { type: "done"; jobId: string; kind: FileKind; output: ArrayBuffer; report?: ConversionReport }
  | { type: "error"; jobId: string; code: string; message: string };

export interface ConversionReport {
  pages?: number;
  ms: number;
  inputBytes: number;
  outputBytes: number;
  warnings: string[];
  pageReports?: { page: number; type: string }[];
  ocrFailed?: boolean; // text recognition did not work, or not for all pages: it can be tried again
  unsearchable?: number[]; // pages without any text (1-based)
  light?: boolean; // made light instead of dark
}

/** A search hit: page (0-based) and its rectangles as fractions of the page (x, y, width, height). */
export interface Hit { page: number; rects: [number, number, number, number][] }

export type ToRenderWorker =
  | { type: "open"; key: string; bytes: ArrayBuffer; password?: string }
  | { type: "render"; reqId: number; key: string; page: number; width: number; rotate?: number }
  // a page as it will look with the given settings (nothing is saved)
  | { type: "live"; reqId: number; key: string; page: number; width: number; options: ConvertOptions; settingsKey: string }
  // a whole file converted for the preview (Word documents are drawn by the page itself)
  | { type: "live-file"; reqId: number; bytes: ArrayBuffer; options: ConvertOptions }
  | { type: "search"; reqId: number; key: string; text: string }
  | { type: "close"; key: string };

export type FromRenderWorker =
  | { type: "ready" }
  | { type: "opened"; key: string; pageCount: number }
  | { type: "rendered"; reqId: number; png: ArrayBuffer; width: number; height: number; pageType?: string }
  | { type: "file"; reqId: number; bytes: ArrayBuffer }
  | { type: "found"; reqId: number; hits: Hit[]; more: boolean }
  | { type: "render-error"; reqId?: number; key?: string; message: string; fatal?: boolean };
