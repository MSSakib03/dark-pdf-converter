// Helper of the conversion worker: converts every n-th page of a PDF on another core, only to prepare
// the images of those pages ahead. The conversion worker takes the prepared images and writes the file;
// what a helper has not prepared in time (or at all) it prepares itself, so the file is the same either way.
import * as mupdf from "mupdf";
import { convertPdfSteps } from "../engine/pdf.js";
import type { ConvertOptions } from "../lib/protocol";

export type ToHelper =
  | { type: "start"; bytes: ArrayBuffer; options: ConvertOptions; index: number; count: number; ahead: number }
  | { type: "at"; page: number }; // the page the conversion worker has reached
export type FromHelper =
  | { type: "ready" }
  | { type: "page"; page: number; entries: [string, unknown][] } // this page is prepared, with its images
  | { type: "end" };

interface Prepared { made?: { jpeg?: Uint8Array; raw?: Uint8Array } | null }
const post = (msg: FromHelper, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);
let mainAt = -1;
let wake: (() => void) | null = null;

self.onmessage = async (ev: MessageEvent<ToHelper>) => {
  const m = ev.data;
  if (m.type === "at") { mainAt = m.page; wake?.(); return; }
  try {
    let batch: [string, Prepared][] = [];
    const steps = convertPdfSteps(mupdf, new Uint8Array(m.bytes), {
      ...m.options,
      pages: (i: number) => i % m.count === m.index,
      collect: (key: string, entry: Prepared) => batch.push([key, entry]),
    }) as Generator<number, unknown>;
    for (let last = -1; ;) {
      const step = steps.next(); // converts the page announced before, up to the next one of ours
      if (last >= 0) {
        // the new picture itself is handed over, not copied; the small copies stay, the helper still reads them
        const moved = new Set<ArrayBuffer>();
        for (const [, e] of batch) for (const b of [e.made?.jpeg, e.made?.raw]) if (b) moved.add(b.buffer as ArrayBuffer);
        post({ type: "page", page: last, entries: batch }, [...moved]);
        batch = [];
      }
      if (step.done) break;
      last = step.value;
      // not too far ahead of the conversion worker: prepared images wait in memory until they are taken
      while (last > mainAt + m.ahead) await new Promise<void>((r) => (wake = r));
    }
  } catch { /* a file that cannot be converted: the conversion worker reports why */ }
  post({ type: "end" });
};

post({ type: "ready" });
