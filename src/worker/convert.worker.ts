// Conversion worker: runs the engine off the main thread so the UI never freezes.
import * as mupdf from "mupdf";
import * as fflate from "fflate";
import { convertFile } from "../engine/convert.js";
import { convertPdfSteps } from "../engine/pdf.js";
import type { ToHelper, FromHelper } from "./helper.worker";
import { addTextLayers } from "../engine/ocr.js";
import { mergeToPdf } from "../engine/merge.js";
import type { ToConvertWorker, FromConvertWorker, ConversionReport, FileKind, ConvertOptions } from "../lib/protocol";

const post = (msg: FromConvertWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);
/** The bytes as a buffer of their own that can be transferred. */
const own = (b: Uint8Array) => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer) as ArrayBuffer;

/**
 * A PDF with helpers: they convert every n-th page on other cores to prepare its images, this worker
 * converts all pages in order and takes the prepared images instead of making them. Before each page it
 * waits for the helper that has that page. A helper that fails or is slow costs time, never correctness:
 * an image that is not there is made here, exactly as without helpers.
 */
async function convertWithHelpers(bytes: ArrayBuffer, options: ConvertOptions, onProgress: (p: { page: number; total: number; stage: string }) => void) {
  const count = options.helpers!, ready = new Map<string, unknown>(), taken = new Set<string>();
  const done = Array<number>(count).fill(-1), ended = Array<boolean>(count).fill(false);
  let wake: (() => void) | null = null;
  const { helpers: _, ...plain } = options;
  const helpers = Array.from({ length: count }, (_, index) => {
    const w = new Worker(new URL("./helper.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<FromHelper>) => {
      const m = ev.data;
      if (m.type === "ready") { const copy = bytes.slice(0); w.postMessage({ type: "start", bytes: copy, options: plain, index, count, ahead: 6 * count } satisfies ToHelper, [copy]); return; }
      if (m.type === "page") { for (const [key, e] of m.entries) if (!taken.has(key) && !ready.has(key)) ready.set(key, e); done[index] = m.page; }
      else ended[index] = true;
      wake?.();
    };
    w.onerror = (ev) => { ev.preventDefault(); ended[index] = true; wake?.(); };
    return w;
  });
  try {
    const imageCache = { take(key: string) { const e = ready.get(key); if (e) { ready.delete(key); taken.add(key); } return e; } };
    const steps = convertPdfSteps(mupdf, new Uint8Array(bytes), { ...plain, onProgress, imageCache }) as Generator<number, { bytes: Uint8Array; report: ConversionReport }>;
    for (;;) {
      const step = steps.next();
      if (step.done) return { kind: "pdf" as FileKind, ...step.value };
      const page = step.value, owner = page % count;
      for (const w of helpers) w.postMessage({ type: "at", page } satisfies ToHelper);
      // a helper that sends nothing for half a minute is given up: its pages are prepared here
      while (done[owner] < page && !ended[owner]) {
        let timer = 0;
        const silent = await new Promise<boolean>((r) => { wake = () => r(false); timer = self.setTimeout(() => r(true), 30_000); });
        clearTimeout(timer);
        if (silent) ended[owner] = true;
      }
    }
  } finally { for (const w of helpers) w.terminate(); }
}
const isPdf = (b: ArrayBuffer) => new TextDecoder("latin1").decode(new Uint8Array(b, 0, Math.min(1024, b.byteLength))).includes("%PDF");

self.onmessage = async (ev: MessageEvent<ToConvertWorker>) => {
  const msg = ev.data;
  const { jobId } = msg;
  try {
    if (msg.type === "convert") {
      const onProgress = (p: { page: number; total: number; stage: string }) => post({ type: "progress", jobId, ...p });
      let helped: { kind: FileKind; bytes: Uint8Array; report: ConversionReport } | undefined;
      if (msg.options.helpers && isPdf(msg.bytes)) {
        // anything unexpected with helpers (no nested workers, no memory left): convert on one core instead
        try { helped = await convertWithHelpers(msg.bytes, msg.options, onProgress); }
        catch (e) { if (typeof (e as { code?: unknown }).code === "string") throw e; }
      }
      const result = helped ?? convertFile(mupdf, fflate, new Uint8Array(msg.bytes), { ...msg.options, onProgress }) as { kind: FileKind; bytes: Uint8Array; report: ConversionReport };
      const out = own(result.bytes);
      post({ type: "done", jobId, kind: result.kind, output: out, report: result.report }, [out]);
    } else if (msg.type === "merge") {
      const onProgress = (p: { page: number; total: number; stage: string }) => post({ type: "progress", jobId, ...p });
      const merged = mergeToPdf(mupdf, msg.parts.map((p) => ({ ...p, bytes: new Uint8Array(p.bytes) })), { ...msg.options, onProgress }) as { bytes: Uint8Array };
      const out = own(merged.bytes);
      post({ type: "done", jobId, kind: "pdf", output: out }, [out]);
    } else if (msg.type === "add-text") {
      const out = own(addTextLayers(mupdf, new Uint8Array(msg.bytes), msg.layers, msg.options));
      post({ type: "done", jobId, kind: "pdf", output: out }, [out]);
    }
  } catch (e) {
    const err = e as { code?: string; message?: string };
    post({ type: "error", jobId, code: err.code ?? "internal", message: err.code ? err.message ?? "Error" : "Something went wrong while converting this file. " + (err.message ?? "") });
  }
};

post({ type: "ready" });
