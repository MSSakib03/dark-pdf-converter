// Main-thread clients for the conversion and preview workers.
import type { ToConvertWorker, FromConvertWorker, ToRenderWorker, FromRenderWorker, ConvertOptions, ConversionReport, FileKind, Hit, TextLayer, MergePart } from "./protocol";

interface Raw { kind: FileKind; output: ArrayBuffer; report?: ConversionReport }
export type Progress = { page: number; total: number; stage: string };

/**
 * How many helper workers a PDF conversion gets. Each helper holds its own copy of the file and its own
 * engine, so only computers with cores and memory to spare get any: phones, tablets, small computers, the
 * memory saver and very large files convert on one core, as before. The converted file is the same.
 * Measured on a laptop with 4 cores (8 threads): about the same time with and without helpers. So helpers
 * start at 12 threads; on such computers the gain is not measured yet.
 */
export function helperCount(o: ConvertOptions, size: number): number {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } };
  const touchDevice = nav.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent) || (nav.maxTouchPoints > 1 && /Macintosh/.test(nav.userAgent));
  const cores = nav.hardwareConcurrency || 1;
  if (touchDevice || cores < 12 || (nav.deviceMemory !== undefined && nav.deviceMemory < 8)) return 0;
  if (o.saveMemory || o.direction === "light" || size < 1_000_000 || size > 300_000_000) return 0;
  return cores >= 16 ? 4 : 3;
}

/** One conversion at a time; cancel() terminates the worker (the only way to stop WASM mid-page). */
export class ConvertClient {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private pending: { jobId: string; resolve: (r: Raw) => void; reject: (e: Error & { code?: string }) => void; onProgress: (p: Progress) => void } | null = null;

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
      else if (m.type === "error") {
        const p = this.pending; this.pending = null;
        // after an engine failure (typically out of memory) the WASM module is unusable or full:
        // the next file gets a fresh worker instead of failing too
        if (m.code === "internal") { w.terminate(); if (this.worker === w) { this.worker = null; this.ready = null; } }
        p.reject(Object.assign(new Error(m.message), { code: m.code }));
      }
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

  private run(msg: ToConvertWorker, onProgress: (p: Progress) => void) {
    return new Promise<Raw>((resolve, reject) => {
      const mine = { jobId: msg.jobId, resolve, reject, onProgress };
      this.pending = mine;
      // transfer the input: the worker owns it from now on (avoids a second copy of large files)
      this.ensure().then((w) => { if (this.pending === mine) w.postMessage(msg, [msg.bytes]); });
    });
  }

  async convert(jobId: string, bytes: ArrayBuffer, options: ConvertOptions, onProgress: (p: Progress) => void) {
    const r = await this.run({ type: "convert", jobId, bytes, options: { ...options, helpers: helperCount(options, bytes.byteLength) } }, onProgress);
    return { kind: r.kind, output: r.output, report: r.report! };
  }

  /** Converted PDFs and pictures as one PDF, in the given order. */
  async merge(jobId: string, parts: MergePart[], options: Pick<ConvertOptions, "outputPassword" | "compress">, onProgress: (p: Progress) => void) {
    return (await this.run({ type: "merge", jobId, bytes: new ArrayBuffer(0), parts, options }, onProgress)).output;
  }

  /** Lay the text found by OCR over the pages of a converted PDF. */
  async addText(jobId: string, bytes: ArrayBuffer, layers: TextLayer[], options: ConvertOptions) {
    return (await this.run({ type: "add-text", jobId, bytes, layers, options: { outputPassword: options.outputPassword, compress: options.compress } }, () => {})).output;
  }

  cancel() {
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    const p = this.pending; this.pending = null;
    p?.reject(Object.assign(new Error("Conversion cancelled."), { code: "cancelled" }));
  }
}

export interface Rendered { png: ArrayBuffer; width: number; height: number; pageType?: string }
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

  private started = false; // the present worker has loaded
  private failures = 0; // workers in a row that could not even start (offline, their file is gone)
  private retry: ReturnType<typeof setTimeout> | null = null; // the next try

  private start() {
    this.started = false;
    const w = new Worker(new URL("../worker/render.worker.ts", import.meta.url), { type: "module" });
    let markReady!: () => void;
    this.ready = new Promise<void>((r) => (markReady = r));
    w.onmessage = (ev: MessageEvent<FromRenderWorker>) => {
      const m = ev.data;
      if (m.type === "ready") { this.started = true; this.failures = 0; markReady(); return; }
      const key = m.type === "opened" ? "open:" + m.key : "key" in m && m.reqId === undefined ? "open:" + m.key : m.reqId!;
      const waiter = this.waiting.get(key);
      if (!waiter) return;
      this.waiting.delete(key);
      if (m.type !== "render-error") { waiter.resolve(m); return; }
      waiter.reject(Object.assign(new Error(m.message), { fatal: m.fatal }));
      if (m.fatal) this.restart(w, true); // out of memory: the engine cannot be used any more
    };
    // a crashed worker (e.g. out of memory) would leave every request waiting forever: fail them and start over
    w.onerror = (ev) => { ev.preventDefault(); this.restart(w); };
    this.worker = w;
  }

  /** @param told the request that ended the worker has been answered; otherwise it was the oldest one, since they are handled in order */
  private restart(w: Worker, told = false) {
    if (this.worker !== w) return;
    w.terminate();
    const waiters = [...this.waiting.values()], loaded = this.started;
    this.waiting.clear();
    this.opened.clear();
    waiters.forEach((x, k) => x.reject(Object.assign(new Error("The preview stopped unexpectedly."), { fatal: loaded && !told && k === 0 })));
    if (loaded) { this.start(); this.onRestart?.(); return; }
    // it could not even start: trying again at once would fail again, without end
    this.retry = setTimeout(() => { this.retry = null; this.start(); this.onRestart?.(); }, Math.min(60_000, 5000 * 2 ** this.failures++));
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
        if (this.retry) { reject(new Error("The preview could not be started.")); return; }
        this.waiting.set("open:" + key, { resolve, reject });
        const copy = typeof bytes === "function" ? data : data.slice(0);
        this.post({ type: "open", key, bytes: copy, password }, [copy]);
      });
    })();
    entry.result = result;
    result.catch(() => { if (this.opened.get(key) === entry) this.opened.delete(key); });
    return result;
  }

  private request<T>(make: (reqId: number) => ToRenderWorker, transfer: Transferable[] = []) {
    const reqId = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      if (this.retry) { reject(new Error("The preview could not be started.")); return; }
      this.waiting.set(reqId, { resolve, reject });
      this.post(make(reqId), transfer);
    });
  }
  render(key: string, page: number, width: number, rotate = 0) {
    return this.request<Rendered>((reqId) => ({ type: "render", reqId, key, page, width, rotate }));
  }
  // Live conversions take up to seconds each: one runs, and only the newest one waits. Otherwise a few
  // theme changes in a row would hold up everything that is asked for after them.
  private liveRunning = false;
  private liveNext: { run: () => Promise<unknown>; drop: () => void } | null = null;
  private newest<T>(run: () => Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      this.liveNext?.drop();
      this.liveNext = { run: () => run().then(resolve, reject), drop: () => reject(new Error("Superseded")) };
      void this.pump();
    });
  }
  private async pump() {
    if (this.liveRunning) return;
    this.liveRunning = true;
    while (this.liveNext) { const n = this.liveNext; this.liveNext = null; await n.run(); }
    this.liveRunning = false;
  }

  /** A page of an open original as it will look with these settings. */
  live(key: string, page: number, width: number, options: ConvertOptions, settingsKey: string) {
    return this.newest(() => this.request<Rendered>((reqId) => ({ type: "live", reqId, key, page, width, options, settingsKey })));
  }
  /** The whole file converted, for formats that the page draws itself. */
  async liveFile(bytes: ArrayBuffer, options: ConvertOptions) {
    return (await this.newest(() => this.request<{ bytes: ArrayBuffer }>((reqId) => ({ type: "live-file", reqId, bytes, options }), [bytes]))).bytes;
  }
  search(key: string, text: string) {
    return this.request<{ hits: Hit[]; more: boolean }>((reqId) => ({ type: "search", reqId, key, text }));
  }

  close(key: string) {
    this.opened.delete(key);
    this.post({ type: "close", key });
  }

  dispose() { if (this.retry) clearTimeout(this.retry); this.onRestart = null; this.worker.terminate(); this.waiting.clear(); this.opened.clear(); }

  /** Free every open document except the given ones (keeps the worker's memory to one file). */
  closeAllExcept(keep: string[]) {
    for (const key of [...this.opened.keys()]) if (!keep.includes(key)) this.close(key);
  }
}
