// Main-thread clients for the conversion and preview workers.
import type { ToConvertWorker, FromConvertWorker, ToRenderWorker, FromRenderWorker, ThemeColors, ConvertOptions, ConversionReport } from "./protocol";

export interface ConvertResult { kind: "pdf" | "docx"; output: ArrayBuffer; report: ConversionReport }
type Progress = { page: number; total: number; stage: string };

/** One conversion at a time; cancel() terminates the worker (the only way to stop WASM mid-page). */
export class ConvertClient {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private pending: { jobId: string; resolve: (r: ConvertResult) => void; reject: (e: Error & { code?: string }) => void; onProgress: (p: Progress) => void } | null = null;

  /** Messages posted while the worker is still loading the WASM module can be lost: wait for "ready". */
  private ensure(): Promise<Worker> {
    if (this.worker && this.ready) return this.ready.then(() => this.worker!);
    const w = new Worker(new URL("../worker/convert.worker.ts", import.meta.url), { type: "module" });
    let markReady!: () => void;
    this.ready = new Promise<void>((r) => (markReady = r));
    w.onmessage = (ev: MessageEvent<FromConvertWorker>) => {
      const m = ev.data;
      if (m.type === "ready") { markReady(); return; }
      if (!this.pending || m.jobId !== this.pending.jobId) return;
      if (m.type === "progress") this.pending.onProgress(m);
      else if (m.type === "done") { const p = this.pending; this.pending = null; p.resolve({ kind: m.kind, output: m.output, report: m.report }); }
      else if (m.type === "error") { const p = this.pending; this.pending = null; p.reject(Object.assign(new Error(m.message), { code: m.code })); }
    };
    w.onerror = (ev) => {
      ev.preventDefault();
      const p = this.pending; this.pending = null;
      w.terminate();
      if (this.worker === w) { this.worker = null; this.ready = null; }
      p?.reject(Object.assign(new Error("The converter stopped unexpectedly (the file may be too large for this device's memory)."), { code: "crash" }));
    };
    this.worker = w;
    return this.ready.then(() => w);
  }

  /** Start loading the engine early (e.g. when the first file is added). */
  warmUp() { void this.ensure(); }

  convert(jobId: string, name: string, bytes: ArrayBuffer, theme: ThemeColors, options: ConvertOptions, onProgress: (p: Progress) => void) {
    return new Promise<ConvertResult>((resolve, reject) => {
      this.pending = { jobId, resolve, reject, onProgress };
      const msg: ToConvertWorker = { type: "convert", jobId, name, bytes, theme, options };
      // transfer the input: the worker owns it from now on (avoids a second copy of large files)
      this.ensure().then((w) => { if (this.pending?.jobId === jobId) w.postMessage(msg, [bytes]); });
    });
  }

  cancel() {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    const p = this.pending; this.pending = null;
    p?.reject(Object.assign(new Error("Conversion cancelled."), { code: "cancelled" }));
  }
}

type Waiter = { resolve: (v: any) => void; reject: (e: Error) => void };

/**
 * Preview renderer. Documents stay open in the worker until closed; open() is cached per key, so
 * re-opening a document that is already open costs nothing.
 */
export class RenderClient {
  private worker!: Worker;
  private seq = 0;
  private waiting = new Map<number | string, Waiter>();
  private opened = new Map<string, { password?: string; result: Promise<{ pageCount: number }> }>();
  /** Called after the worker crashed and was restarted: every document must be opened again. */
  onRestart: (() => void) | null = null;

  constructor() { this.start(); }

  /** Resolves once the worker has loaded MuPDF: messages posted while it loads can be lost. */
  private ready: Promise<void> = Promise.resolve();

  private start() {
    const w = new Worker(new URL("../worker/render.worker.ts", import.meta.url), { type: "module" });
    let markReady!: () => void;
    this.ready = new Promise<void>((r) => (markReady = r));
    w.onmessage = (ev: MessageEvent<FromRenderWorker>) => {
      const m = ev.data;
      if (m.type === "ready") { markReady(); return; }
      const key = m.type === "opened" ? "open:" + m.key : m.type === "rendered" ? m.reqId : m.reqId ?? "open:" + m.key;
      const waiter = this.waiting.get(key);
      if (!waiter) return;
      this.waiting.delete(key);
      if (m.type === "render-error") waiter.reject(new Error(m.message)); else waiter.resolve(m);
    };
    // a crashed worker (e.g. out of memory) would leave every request waiting forever: fail them and start over
    w.onerror = (ev) => {
      ev.preventDefault();
      w.terminate();
      const waiters = [...this.waiting.values()];
      this.waiting.clear();
      this.opened.clear();
      this.start();
      for (const x of waiters) x.reject(new Error("The preview stopped unexpectedly."));
      this.onRestart?.();
    };
    this.worker = w;
  }

  /** Post once the worker is ready (to the worker that is current then, e.g. after a restart). */
  private post(msg: ToRenderWorker, transfer: Transferable[] = []) {
    const w = this.worker;
    void this.ready.then(() => { if (this.worker === w) w.postMessage(msg, transfer); });
  }

  /** An ArrayBuffer is copied (the caller keeps it); a loader's fresh buffer is transferred. */
  open(key: string, bytes: ArrayBuffer | (() => Promise<ArrayBuffer>), password?: string): Promise<{ pageCount: number }> {
    const cached = this.opened.get(key);
    if (cached && cached.password === password) return cached.result;
    const entry: { password?: string; result: Promise<{ pageCount: number }> } = { password, result: null! };
    this.opened.set(key, entry);
    const result = (async () => {
      const data = typeof bytes === "function" ? await bytes() : bytes;
      // closed (or re-opened) while the bytes were being read: don't open a document nobody tracks
      if (this.opened.get(key) !== entry) throw new Error("Document closed");
      return new Promise<{ pageCount: number }>((resolve, reject) => {
        this.waiting.set("open:" + key, { resolve, reject });
        const copy = typeof bytes === "function" ? data : data.slice(0);
        this.post({ type: "open", key, bytes: copy, password }, [copy]);
      });
    })();
    entry.result = result;
    result.catch(() => { if (this.opened.get(key) === entry) this.opened.delete(key); });
    return result;
  }

  render(key: string, page: number, width: number): Promise<{ png: ArrayBuffer; width: number; height: number }> {
    const reqId = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(reqId, { resolve, reject });
      this.post({ type: "render", reqId, key, page, width });
    });
  }

  close(key: string) {
    this.opened.delete(key);
    this.post({ type: "close", key });
  }

  /** Free every open document except the given ones (keeps the worker's memory to one file). */
  closeAllExcept(keep: string[]) {
    for (const key of [...this.opened.keys()]) if (!keep.includes(key)) this.close(key);
  }
}
