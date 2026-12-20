// Messages exchanged with the workers.

export interface ThemeColors { bg: string; text: string }
export type PageMode = "auto" | "keep" | "invert";
export type CoverMode = "convert" | "keep-front" | "keep-both";
export interface ConvertOptions { password?: string; imageMode: "smart" | "keep"; pageModes?: Record<number, PageMode>; cover?: CoverMode }

/** Mode a page gets when none was chosen for it: covers may be kept. */
export function defaultPageMode(page: number, pageCount: number, cover: CoverMode | undefined): PageMode {
  if ((cover === "keep-front" || cover === "keep-both") && page === 1) return "keep";
  if (cover === "keep-both" && page === pageCount && pageCount > 1) return "keep";
  return "auto";
}

export type ToConvertWorker = { type: "convert"; jobId: string; name: string; bytes: ArrayBuffer; theme: ThemeColors; options: ConvertOptions };

export type FromConvertWorker =
  | { type: "ready" }
  | { type: "progress"; jobId: string; page: number; total: number; stage: string }
  | { type: "done"; jobId: string; kind: "pdf" | "docx"; output: ArrayBuffer; report: ConversionReport }
  | { type: "error"; jobId: string; code: string; message: string };

export interface ConversionReport {
  pages?: number;
  ms: number;
  inputBytes: number;
  outputBytes: number;
  warnings: string[];
  pageReports?: { page: number; type: string }[];
}

export type ToRenderWorker =
  | { type: "open"; key: string; bytes: ArrayBuffer; password?: string }
  | { type: "render"; reqId: number; key: string; page: number; width: number }
  | { type: "close"; key: string };

export type FromRenderWorker =
  | { type: "ready" }
  | { type: "opened"; key: string; pageCount: number }
  | { type: "rendered"; reqId: number; png: ArrayBuffer; width: number; height: number }
  | { type: "render-error"; reqId?: number; key?: string; message: string };
