// Text recognition (Tesseract, in its own workers). Its program and language data are files of this
// site (ocr/<version>/, see vite.config.ts); they are downloaded the first time OCR is used.
import type { Worker as Tesseract } from "tesseract.js";
import type { TextLayer } from "./protocol";
import { isPhone } from "./device";

export type OcrLanguage = "ben+eng" | "eng" | "ben";

export class OcrClient {
  private workers: Tesseract[] = [];
  private stopped = false;
  private abort: (() => void) | null = null;
  /** Pages of the last run that could not be read because of an error. */
  failed = 0;

  /**
   * @param image the page as a picture (dark text on light paper reads best: the original page)
   * @returns one text layer per page on which text was found
   */
  async run(pages: number[], language: OcrLanguage, image: (page: number) => Promise<ArrayBuffer>, onProgress: (done: number) => void): Promise<TextLayer[]> {
    this.stopped = false;
    const cancelled = new Promise<never>((_, reject) => { this.abort = () => reject(Object.assign(new Error("Conversion cancelled."), { code: "cancelled" })); });
    cancelled.catch(() => {});
    let started = false;
    this.failed = 0;
    const work = (async () => {
      const { createWorker } = await import("tesseract.js");
      const base = new URL(`${import.meta.env.BASE_URL}ocr/${__OCR_VERSION__}`, location.href).href;
      // two pages at a time where there is memory for it
      const parallel = pages.length > 1 && !isPhone() && (navigator.hardwareConcurrency ?? 2) >= 4 ? 2 : 1;
      const layers: TextLayer[] = [];
      let next = 0, done = 0;
      onProgress(0);
      await Promise.all(Array.from({ length: parallel }, async () => {
        const w = await createWorker(language, 1, { workerPath: `${base}/worker.min.js`, corePath: base, langPath: base, workerBlobURL: false, cacheMethod: "none", errorHandler: () => {} });
        if (this.stopped) { void w.terminate(); return; }
        this.workers.push(w);
        started = true;
        while (next < pages.length && !this.stopped) {
          const page = pages[next++];
          try { // a page that fails does not cost the text of the others
            const png = await image(page);
            if (this.stopped) return;
            const { data } = await w.recognize(new Blob([png], { type: "image/png" }), { pdfTextOnly: true }, { text: true, pdf: true });
            // a plate without text gives random letters with a low confidence: better no text than wrong text
            if (data.text.trim() && data.confidence >= 40 && data.pdf) layers.push({ page, pdf: new Uint8Array(data.pdf) });
          } catch (e) { if (this.stopped) return; this.failed++; console.warn("Text recognition failed on page", page, e); }
          onProgress(++done);
        }
      }));
      return layers.sort((a, b) => a.page - b.page);
    })();
    work.catch(() => {});
    try { return await Promise.race([work, cancelled]); }
    catch (e) {
      if ((e as { code?: string }).code) throw e;
      throw new Error(started ? "Text recognition stopped unexpectedly." : "Text recognition could not be started. The first use needs an internet connection.");
    } finally { this.stop(); }
  }

  private stop() {
    this.stopped = true;
    for (const w of this.workers.splice(0)) void w.terminate();
  }
  cancel() { this.abort?.(); this.stop(); }
}
