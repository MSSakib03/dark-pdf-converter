// Preview worker: renders pages of original and converted files to PNG, converts single pages for the
// live preview and searches text.
import * as mupdf from "mupdf";
import * as fflate from "fflate";
import { convertFile } from "../engine/convert.js";
import { convertPdf, withoutBrokenTail } from "../engine/pdf.js";
import type { ToRenderWorker, FromRenderWorker, Hit } from "../lib/protocol";

interface Open { doc: mupdf.Document; bytes: Uint8Array; isPdf: boolean; live?: { key: string; doc: mupdf.Document; type?: string } }
const docs = new Map<string, Open>();
const post = (msg: FromRenderWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);
let lastSearch = 0;
const MAX_HITS = 500;

const mimeOf = (b: Uint8Array) => (b[0] === 0x89 ? "image/png" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b[0] === 0x50 && b[1] === 0x4b ? "application/epub+zip" : "application/pdf");
const close = (key: string) => { const d = docs.get(key); docs.delete(key); d?.live?.doc.destroy(); d?.doc.destroy(); };
const isFatal = (e: unknown) => e instanceof WebAssembly.RuntimeError || /memory|abort|malloc/i.test(String((e as Error)?.message));

function toPng(doc: mupdf.Document, index: number, width: number, rotate = 0) {
  const page = doc.loadPage(Math.min(Math.max(0, index), doc.countPages() - 1));
  let pix: mupdf.Pixmap | null = null;
  try {
    const b = page.getBounds();
    const turned = rotate % 180 !== 0;
    const pw = Math.max(1, turned ? b[3] - b[1] : b[2] - b[0]), ph = Math.max(1, turned ? b[2] - b[0] : b[3] - b[1]);
    // fit the requested width, but never more than ~16 megapixels (very tall or tiny pages)
    const scale = Math.min(width / pw, Math.sqrt(16e6 / (pw * ph)));
    const m = rotate ? mupdf.Matrix.concat(mupdf.Matrix.scale(scale, scale), mupdf.Matrix.rotate(rotate)) : mupdf.Matrix.scale(scale, scale);
    pix = page.toPixmap(m, mupdf.ColorSpace.DeviceRGB, false, true);
    return { png: pix.asPNG().slice().buffer as ArrayBuffer, width: pix.getWidth(), height: pix.getHeight() };
  } finally { pix?.destroy(); page.destroy(); }
}

/** Search page by page, giving way to other requests (page turns) in between. */
async function search(reqId: number, key: string, text: string) {
  lastSearch = reqId;
  const hits: Hit[] = [];
  let total = 0;
  for (let i = 0; ; i++) {
    const doc = docs.get(key)?.doc;
    if (!doc || lastSearch !== reqId || i >= doc.countPages() || total >= MAX_HITS) break;
    let page: mupdf.Page | null = null;
    try {
      page = doc.loadPage(i);
      const b = page.getBounds(), w = b[2] - b[0], h = b[3] - b[1];
      for (const quads of page.search(text, "ignore-case")) {
        total++;
        hits.push({ page: i, rects: quads.map((q) => {
          const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]], x = Math.min(...xs), y = Math.min(...ys);
          return [(x - b[0]) / w, (y - b[1]) / h, (Math.max(...xs) - x) / w, (Math.max(...ys) - y) / h];
        }) });
      }
    } catch (e) { if (isFatal(e)) throw e; /* damaged page */ } finally { page?.destroy(); }
    if (i % 10 === 9) await new Promise((r) => setTimeout(r));
  }
  post({ type: "found", reqId, hits, more: total >= MAX_HITS });
}

self.onmessage = async (ev: MessageEvent<ToRenderWorker>) => {
  const msg = ev.data;
  try {
    if (msg.type === "open") {
      close(msg.key);
      const bytes = new Uint8Array(msg.bytes), mime = mimeOf(bytes);
      let doc: mupdf.Document;
      try { doc = mupdf.Document.openDocument(bytes, mime); } catch (e) {
        const cut = mime === "application/pdf" ? withoutBrokenTail(bytes) : null; // a file cut off at its end
        if (!cut) throw e;
        doc = mupdf.Document.openDocument(cut, mime);
      }
      if (doc.needsPassword() && !(msg.password && doc.authenticatePassword(msg.password))) {
        doc.destroy();
        throw new Error("Password required");
      }
      docs.set(msg.key, { doc, bytes, isPdf: mime === "application/pdf" });
      post({ type: "opened", key: msg.key, pageCount: doc.countPages() });
    } else if (msg.type === "render") {
      const d = docs.get(msg.key);
      if (!d) throw new Error("Document not open");
      const r = toPng(d.doc, msg.page, msg.width, msg.rotate);
      post({ type: "rendered", reqId: msg.reqId, ...r }, [r.png]);
    } else if (msg.type === "live") {
      const d = docs.get(msg.key);
      if (!d) throw new Error("Document not open");
      let r: ReturnType<typeof toPng>, pageType: string | undefined;
      if (d.isPdf) {
        const out = convertPdf(mupdf, d.bytes, { ...msg.options, only: msg.page,
          maxImagePixels: Math.max(1.5e6, msg.width * msg.width * 1.5), // no more detail than the preview shows
          onPage: (doc: mupdf.Document, i: number) => toPng(doc, i, msg.width) }) as unknown as { type: string; result: typeof r };
        r = out.result; pageType = out.type;
      } else {
        // pictures and e-books are converted as a whole, once per settings
        if (d.live?.key !== msg.settingsKey) {
          d.live?.doc.destroy();
          d.live = undefined;
          const c = convertFile(mupdf, fflate, d.bytes, msg.options) as { bytes: Uint8Array; report: { pageReports?: { type: string }[] } };
          d.live = { key: msg.settingsKey, doc: mupdf.Document.openDocument(c.bytes, mimeOf(c.bytes)), type: c.report.pageReports?.[0]?.type };
        }
        r = toPng(d.live.doc, msg.page, msg.width); pageType = d.live.type;
      }
      post({ type: "rendered", reqId: msg.reqId, ...r, pageType }, [r.png]);
    } else if (msg.type === "live-file") {
      const c = convertFile(mupdf, fflate, new Uint8Array(msg.bytes), msg.options) as { bytes: Uint8Array };
      const bytes = c.bytes.slice().buffer as ArrayBuffer;
      post({ type: "file", reqId: msg.reqId, bytes }, [bytes]);
    } else if (msg.type === "search") {
      await search(msg.reqId, msg.key, msg.text);
    } else if (msg.type === "close") close(msg.key);
  } catch (e) {
    post({ type: "render-error", reqId: "reqId" in msg ? msg.reqId : undefined, key: "key" in msg ? msg.key : undefined, message: (e as Error).message, fatal: isFatal(e) });
  }
};

// the WASM module is loaded (top-level await in the import): requests posted before this could be lost
post({ type: "ready" });
