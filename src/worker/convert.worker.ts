// Conversion worker: runs the engine off the main thread so the UI never freezes.
import * as mupdf from "mupdf";
import * as fflate from "fflate";
import { convertFile } from "../engine/convert.js";
import { addTextLayers } from "../engine/ocr.js";
import { mergeToPdf } from "../engine/merge.js";
import type { ToConvertWorker, FromConvertWorker, ConversionReport, FileKind } from "../lib/protocol";

const post = (msg: FromConvertWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);
/** The bytes as a buffer of their own that can be transferred. */
const own = (b: Uint8Array) => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer) as ArrayBuffer;

self.onmessage = (ev: MessageEvent<ToConvertWorker>) => {
  const msg = ev.data;
  const { jobId } = msg;
  try {
    if (msg.type === "convert") {
      const onProgress = (p: { page: number; total: number; stage: string }) => post({ type: "progress", jobId, ...p });
      const result = convertFile(mupdf, fflate, new Uint8Array(msg.bytes), { ...msg.options, onProgress }) as { kind: FileKind; bytes: Uint8Array; report: ConversionReport };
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
