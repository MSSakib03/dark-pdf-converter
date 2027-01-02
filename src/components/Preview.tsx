import { useEffect, useRef, useState } from "react";
import { defaultPageMode, type Area, type ConvertOptions, type CoverMode, type Hit, type PageEdit, type PageEdits, type PageMode } from "../lib/protocol";
import { absentPages, hasPages, kindOf, type Job } from "../lib/jobs";
import { formatPages, latinDigits, parsePages } from "../lib/ranges";
import { decodeText } from "../engine/css.js";
import type { RenderClient } from "../lib/workers";
import { Compare } from "./Compare";
import { DocxView } from "./DocxView";
import { FrameView } from "./FrameView";
import { pptxToHtml, xlsxToHtml } from "../lib/officePreview";
import { Icon } from "./Icon";
import { PasswordForm, Segmented } from "./ui";

const ZOOMS = [1, 1.25, 1.5, 2, 3, 4];
const MODES: { id: PageMode; label: string; title: string }[] = [
  { id: "auto", label: "Auto", title: "Detect automatically" },
  { id: "keep", label: "Keep", title: "Leave unchanged (e.g. covers, photos)" },
  { id: "invert", label: "Invert", title: "Force full dark conversion" },
];

interface Props {
  job: Job | null; renderer: RenderClient | null; renderGen: number; cover: CoverMode;
  options: ConvertOptions | null; look: string; current: boolean; // current: the result was made with these settings
  paused: boolean; // memory saver: nothing is kept open while the file is converted
  onPageModes: (modes: Record<number, PageMode> | undefined) => void; onLocked: (id: string) => void; onPassword: (pw: string) => void;
  onPageEdits: (edits: PageEdits | undefined) => void;
}

export function Preview(p: Props) {
  const { job, renderer } = p;
  if (!job) {
    return (
      // beside the settings (tablet/desktop) the empty state fills the visible height, so it sits in the middle
      <div className="card md:min-h-[calc(100dvh-7rem)] grid place-items-center !p-5 sm:!p-10">
        <div className="w-full max-w-xl">
          {/* a white page and the same page in the dark: what the app does, without words */}
          <div className="flex items-end gap-3" aria-hidden="true">
            {[["#f4f1ea", "#2b2823", "#c9c2b4", "#3b6fb5"], ["#262626", "#f6f6f6", "#5a5a5a", "#6ca9f5"]].map(([paper, ink, rule, link], k) => (
              <div key={paper} className={`w-16 sm:w-28 aspect-[3/4] rounded-[3px] p-2 sm:p-3 flex flex-col gap-1 sm:gap-1.5 shadow-xl ${k ? "ring-1 ring-white/10 -ml-5 sm:-ml-8 mb-2 sm:mb-3 rotate-[4deg]" : "-rotate-[3deg]"}`} style={{ background: paper }}>
                <span className="h-1.5 w-3/5 rounded-full" style={{ background: ink }} />
                {[1, 0.9, 0.95, 0.6].map((w, i) => <span key={i} className="h-[3px] rounded-full" style={{ background: rule, width: `${w * 100}%` }} />)}
                <span className="h-[3px] w-2/5 rounded-full" style={{ background: link }} />
                <span className="mt-auto h-4 sm:h-7 rounded-sm" style={{ background: "linear-gradient(to top, #5f7355 0 38%, #d2a86a 38% 100%)" }} />
              </div>
            ))}
          </div>
          <h2 className="mt-5 sm:mt-7 font-display text-[24px] sm:text-[34px] leading-[1.1] tracking-[-0.01em]">Read documents comfortably at night</h2>
          <p className="mt-2.5 sm:mt-3 max-w-md text-sm sm:text-[15px] text-zinc-400 leading-relaxed">
            Add a PDF, Office file, e-book or picture. The page you look at is shown here in dark before anything is converted.
          </p>
          <dl className="mt-5 sm:mt-7 grid gap-x-6 gap-y-3 sm:grid-cols-3 border-t border-line pt-4 sm:pt-5 text-[13px]">
            {[["Text stays text", "Selectable and searchable, links keep working."], ["Photos keep their colours", "Only paper, diagrams and ink change."], ["Scans come out clean", "Yellowed paper becomes an even dark page."]].map(([t, d]) => (
              <div key={t}><dt className="font-medium text-zinc-200">{t}</dt><dd className="mt-1 text-zinc-400 leading-relaxed">{d}</dd></div>
            ))}
          </dl>
        </div>
      </div>
    );
  }
  const kind = kindOf(job.file);
  if (job.status === "password") {
    return (
      <Note title="Password-protected PDF" lock>
        <p>Enter the password to preview and convert this file. It is only used on this device.</p>
        <div className="mt-4 max-w-sm mx-auto"><PasswordForm key={job.id} fileName={`${job.file.name} (preview)`} onPassword={p.onPassword} /></div>
        {job.error?.includes("incorrect") && <p className="mt-2 text-xs text-amber-300" role="status">{job.error}</p>}
      </Note>
    );
  }
  if (p.paused) return <Note title="Preview paused"><p>Large file: the preview is closed during the conversion to save memory.</p></Note>;
  if (kind === "docx" && renderer && p.options) return <DocxView key={job.id} job={job} renderer={renderer} options={p.options} optionsKey={p.look} current={p.current} renderGen={p.renderGen} />;
  if (!hasPages(kind) && renderer && p.options) {
    const common = { job, renderer, options: p.options, optionsKey: p.look, current: p.current, renderGen: p.renderGen };
    if (kind === "html") {
      const plain = !/\.(html?|xhtml)$/i.test(job.file.name); // text and Markdown: the original is shown as typed
      const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return <FrameView key={job.id} {...common} title="Text document" print note="The file becomes a dark web page that keeps the text as text. “Save as PDF” opens the print dialog of the browser, where a PDF can be saved."
        toHtml={(bytes, side) => { const text = decodeText(bytes, side === "dark" || !plain); return side === "original" && plain ? `<!DOCTYPE html><meta charset="utf-8"><pre style="font:14px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;margin:16px">${escape(text)}</pre>` : text; }} />;
    }
    if (kind === "xlsx") return <FrameView key={job.id} {...common} title="Excel workbook" toHtml={xlsxToHtml} note="A simple view of the colours: number formats, column widths, charts and pictures are not shown. The converted file keeps values, formulas and formatting." />;
    if (kind === "pptx") return <FrameView key={job.id} {...common} title="PowerPoint presentation" toHtml={pptxToHtml} note="A simple view of the slides: fonts, effects, charts and exact text positions differ. The converted file keeps the layout and stays editable." />;
  }
  if (!hasPages(kind)) {
    const pptx = kind === "pptx";
    return (
      <Note title={pptx ? "PowerPoint presentation" : "Excel workbook"}>
        <p>There is no preview for this format. The file is converted to a <b>dark {kind.toUpperCase()}</b>: colours change, {pptx ? "the slides keep their layout and stay editable" : "values, formulas and formatting stay"}.</p>
        {job.status === "done" && <p className="mt-3 text-emerald-300">Done — use the download button next to the file.</p>}
      </Note>
    );
  }
  return <Pages key={job.id} {...p} job={job} />;
}

function Note({ title, lock, children }: { title: string; lock?: boolean; children: React.ReactNode }) {
  return (
    <div className="card md:min-h-[calc(100dvh-7rem)] grid place-items-center text-center text-sm text-zinc-300 leading-relaxed sm:!p-6">
      <div className="w-full max-w-md py-4">
        {lock && <span className="mx-auto mb-4 grid place-items-center size-12 rounded-full bg-amber-300/10"><Icon name="lock" className="size-5 text-amber-300" /></span>}
        <h2 className="font-display text-xl text-zinc-100 mb-2">{title}</h2>
        {children}
      </div>
    </div>
  );
}

const Sep = () => <span aria-hidden="true" className="hidden @2xl:block mx-1 h-5 w-px bg-line" />;

interface Shot { page: number; rot: number; url: string; ratio: number; type?: string; live?: boolean }

// kept while the preview is closed: the page of every file, and what ended the preview worker, with the width it was
// drawn at (0: opening the file), which is not tried again at that size or a larger one
const lastPage = new Map<string, number>(), failedPages = new Map<string, number>(), failedLivePages = new Map<string, number>();

/** Pages of a PDF, e-book or picture: original beside the result, or a live preview of the settings. */
function Pages({ job, renderer, renderGen, cover: coverSetting, options, look, current, onPageModes, onPageEdits, onLocked }: Props & { job: Job }) {
  const isPdf = kindOf(job.file) === "pdf";
  const cover = isPdf ? coverSetting : "convert"; // pictures and e-books have no cover to keep
  const [page, setPage] = useState(() => lastPage.get(job.id) ?? 0);
  useEffect(() => { lastPage.set(job.id, page); }, [job.id, page]);
  const [pageInput, setPageInput] = useState(String(page + 1));
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [boxW, setBoxW] = useState(0); // preview width, in steps of 160 px (re-render after resizes)
  const [count, setCount] = useState(0);
  const [openedKey, setOpenedKey] = useState(""); // set once the documents are open in the worker
  const [before, setBefore] = useState<Shot | null>(null);
  const [after, setAfter] = useState<Shot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [liveErr, setLiveErr] = useState(false);
  const [making, setMaking] = useState(false); // the converted side is being drawn
  const [locked, setLocked] = useState(false); // the file needs a password
  const [thumbs, setThumbs] = useState(false);
  const [finding, setFinding] = useState(false);
  const [found, setFound] = useState<{ text: string; hits: Hit[]; more: boolean; at: number } | null>(null);
  const box = useRef<HTMLDivElement>(null), bars = useRef<HTMLDivElement>(null);
  const [barsH, setBarsH] = useState(106); // height of the rows above the page: the page gets the rest of the screen
  const opts = useRef(options);
  opts.current = options;
  const failedLive = useRef(failedLivePages), failed = useRef(failedPages);
  const tooMuch = (map: Map<string, number>, id: string, w: number) => (map.get(id) ?? Infinity) <= w;
  const keyA = job.id + ":orig";
  const keyB = job.result && current ? job.id + ":dark:" + job.resultKey : "";
  const shownB = keyB && !failed.current.has(keyB) ? keyB : ""; // the converted file, when it can be opened here
  const ready = openedKey === keyA + "|" + keyB;
  const pageMode: PageMode = job.pageModes?.[page + 1] ?? defaultPageMode(page + 1, count, cover);
  const pageType = keyB ? job.result?.report.pageReports?.find((r) => r.page === page + 1)?.type : after?.page === page ? after.type : undefined;
  const width = Math.min(4096, Math.round((boxW || 800) * Math.min(2, window.devicePixelRatio || 1) * zoom));
  // changes to single pages: turned, left out, areas kept as in the original
  const edits = job.pageEdits ?? {}, edit: PageEdit = edits[page + 1] ?? {};
  const rot = edit.rotate ?? 0, gone = !!edit.remove;
  const removedPages = Object.keys(edits).map(Number).filter((n) => edits[n].remove).sort((a, b) => a - b);
  const absent = keyB ? absentPages(edits, job.result?.report) : removedPages, lost = !gone && absent.includes(page + 1); // lost: missing in a damaged file
  const resultIndex = page - absent.filter((n) => n < page + 1).length; // the converted file does not have these pages
  const [drawing, setDrawing] = useState(false);
  const [draft, setDraft] = useState<Area | null>(null);
  const drawStart = useRef<[number, number] | null>(null);
  const changeEdits = (pages: number[], change: (e: PageEdit) => PageEdit) => {
    const next: PageEdits = { ...edits };
    for (const n of pages) {
      const e = change({ ...(next[n] ?? {}) });
      if (!e.remove) delete e.remove;
      if (!e.rotate) delete e.rotate;
      if (!e.keep?.length) delete e.keep;
      if (Object.keys(e).length) next[n] = e; else delete next[n];
    }
    onPageEdits(Object.keys(next).length ? next : undefined);
  };
  /** Leave pages out, or (only) keep just these. */
  const removePages = (pages: number[], only: boolean) => {
    const next: PageEdits = {};
    for (let n = 1; n <= count; n++) {
      const e: PageEdit = { ...(edits[n] ?? {}) }, out = only ? !pages.includes(n) : !!e.remove || pages.includes(n);
      if (out) e.remove = true; else delete e.remove;
      if (Object.keys(e).length) next[n] = e;
    }
    onPageEdits(Object.keys(next).length ? next : undefined);
  };
  /** The edits without the removals (turned pages and kept areas stay). */
  const restored = () => {
    const next: PageEdits = {};
    for (const [n, e] of Object.entries(edits)) { const { remove: _gone, ...rest } = e; if (Object.keys(rest).length) next[Number(n)] = rest; }
    return Object.keys(next).length ? next : undefined;
  };
  // an area is stored for the page as it is in the file; the preview shows the page turned
  // (turned as the picture that is shown now: after "Turn this page" the new one takes a moment)
  const corners = (a: Area, f: (x: number, y: number) => number[]): Area => { const [p, q] = f(a[0], a[1]), [r, s] = f(a[2], a[3]); return [Math.min(p, r), Math.min(q, s), Math.max(p, r), Math.max(q, s)]; };
  const shownRot = before?.page === page ? before.rot : rot;
  const toStored = (a: Area, r = shownRot) => corners(a, (u, v) => (r === 90 ? [v, 1 - u] : r === 180 ? [1 - u, 1 - v] : r === 270 ? [1 - v, u] : [u, v]));
  const toShown = (a: Area, r = shownRot) => corners(a, (x, y) => (r === 90 ? [1 - y, x] : r === 180 ? [1 - x, 1 - y] : r === 270 ? [y, 1 - x] : [x, y]));
  useEffect(() => { setDrawing(false); setDraft(null); }, [page]);
  // the tools for many pages at once: open when asked for, and while such choices exist
  const [bulk, setBulk] = useState<boolean | null>(null);
  const bulkOpen = bulk ?? (removedPages.length > 0 || Object.keys(job.pageModes ?? {}).length > 0);

  useEffect(() => { setPageInput(String(page + 1)); }, [page]);
  const goTo = (n: number) => { if (count) setPage(Math.min(count - 1, Math.max(0, n))); };
  // ←/→ and PageUp/PageDown turn pages, unless the keys are meant for a field, the slider or a radio group
  useEffect(() => {
    if (!count) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault(); setFinding(true);
        document.querySelector<HTMLInputElement>("#find-text")?.select(); // open already: type the next search
        return;
      }
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, button[role], [contenteditable]")) return;
      const d = ({ ArrowLeft: -1, PageUp: -1, ArrowRight: 1, PageDown: 1 } as Record<string, number>)[e.key];
      if (d && (zoom === 1 || e.key.startsWith("Page"))) { e.preventDefault(); setPage((n) => Math.min(count - 1, Math.max(0, n + d))); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count, finding, zoom]);
  // the rendered width follows the preview width (window resize, phone rotation, expand)
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setBoxW(Math.ceil(el.clientWidth / 160) * 160));
    ro.observe(el);
    const rows = new ResizeObserver(() => { if (bars.current) setBarsH(Math.round(bars.current.offsetHeight)); });
    if (bars.current) rows.observe(bars.current);
    // Ctrl + wheel (also a trackpad pinch) zooms the page instead of the whole site
    const onWheel = (e: WheelEvent) => { if (e.ctrlKey) { e.preventDefault(); setZoom((z) => step(z, e.deltaY < 0 ? 1 : -1)); } };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => { ro.disconnect(); rows.disconnect(); el.removeEventListener("wheel", onWheel); };
  }, []);
  // object URLs are freed when they are replaced or the preview goes away
  useEffect(() => () => { if (before) URL.revokeObjectURL(before.url); }, [before]);
  useEffect(() => () => { if (after) URL.revokeObjectURL(after.url); }, [after]);

  // open documents in the preview worker (only the shown file stays open there)
  useEffect(() => {
    let alive = true;
    setErr(null);
    setOpenedKey("");
    if (!renderer) return;
    renderer.closeAllExcept(keyB ? [keyA, keyB] : [keyA]);
    if (failed.current.has(keyA)) { setErr("This file cannot be previewed on this device."); return; }
    const note = (on: boolean) => { try { if (on) sessionStorage.setItem("opening", job.id); else sessionStorage.removeItem("opening"); } catch { /* no storage */ } };
    let openingB = false;
    note(true); // see App: a file that ends the browser tab is not opened again by itself
    (async () => {
      try {
        const { pageCount } = await renderer.open(keyA, () => job.file.arrayBuffer(), job.password);
        const out = job.result?.output;
        openingB = true;
        if (keyB && out && !failed.current.has(keyB)) await renderer.open(keyB, () => out.arrayBuffer(), opts.current?.outputPassword);
        if (alive) { setCount(pageCount); setOpenedKey(keyA + "|" + keyB); }
      } catch (e) {
        if ((e as { fatal?: boolean }).fatal) failed.current.set(openingB ? keyB : keyA, 0);
        if (!alive) return;
        if ((e as Error).message === "Password required" && !job.password) setLocked(true);
        else setErr("This file cannot be previewed.");
      }
    })();
    return () => { alive = false; note(false); };
  }, [keyA, keyB, job.password, renderer, renderGen]);
  // asked for once a conversion that was started meanwhile is over (it asks for the password itself, unless it is cancelled)
  useEffect(() => { if (locked && !job.password && job.status !== "converting") { setLocked(false); onLocked(job.id); } }, [locked, job.password, job.status]);
  useEffect(() => () => renderer?.closeAllExcept([]), [renderer]);

  // the original page
  useEffect(() => {
    let alive = true;
    if (!renderer || !count || !ready) return;
    (async () => {
      if (tooMuch(failed.current, `${keyA}|${page}`, width)) { setErr("This page needs more memory than this device has for the preview."); return; }
      // pages flipped quickly: only the page the user stops on is rendered (the worker renders in order)
      await new Promise((r) => setTimeout(r, 120));
      if (!alive) return;
      try {
        const a = await renderer.render(keyA, page, width, rot);
        try { sessionStorage.removeItem("opening"); } catch { /* no storage */ }
        if (alive) { setErr(null); setBefore({ page, rot, url: toUrl(a.png), ratio: a.height / a.width }); }
      } catch (e) {
        if ((e as { fatal?: boolean }).fatal) failed.current.set(`${keyA}|${page}`, width);
        if (alive) setErr("This page could not be rendered.");
      }
    })();
    return () => { alive = false; };
  }, [openedKey, page, count, renderer, width, rot]);

  // the converted page: from the result, or made on the spot with the settings of this moment
  useEffect(() => {
    let alive = true;
    if (!renderer || !count || !ready) return;
    const id = keyB ? `${keyB}|${page}` : `${keyA}|${look}|${page}`;
    setLiveErr(false);
    if (gone || lost) { setMaking(false); setAfter(null); return; } // a removed page has no converted side
    if (tooMuch(failedLive.current, id, width) || (keyB && !shownB) || (!keyB && !opts.current)) { setMaking(false); setLiveErr(true); setAfter(null); return; }
    setMaking(true);
    (async () => {
      await new Promise((r) => setTimeout(r, keyB ? 130 : 300)); // sliders being moved
      if (!alive) return;
      try {
        const b = keyB ? await renderer.render(keyB, resultIndex, width) : await renderer.live(keyA, page, width, opts.current!, look);
        if (alive) setMaking(false);
        if (alive) setAfter({ page, rot, url: toUrl(b.png), ratio: b.height / b.width, type: b.pageType, live: !keyB });
      } catch (e) {
        if ((e as { fatal?: boolean }).fatal) failedLive.current.set(id, width);
        if (alive) { setMaking(false); setLiveErr(true); setAfter(null); }
      }
    })();
    return () => { alive = false; };
  }, [openedKey, page, count, renderer, width, keyB ? "" : look, gone, lost, resultIndex, rot]);

  /** Give pages a mode; what a page would get anyway is not stored (no "settings changed" for nothing). */
  const setModes = (pages: number[], mode: PageMode) => {
    const modes = { ...(job.pageModes ?? {}) };
    for (const n of pages) if (mode === defaultPageMode(n, count, cover)) delete modes[n]; else modes[n] = mode;
    onPageModes(Object.keys(modes).length ? modes : undefined);
  };

  /** The whole converted PDF in the browser's own viewer (text selection, printing). */
  const openResult = () => {
    if (!job.result) return;
    const url = URL.createObjectURL(new Blob([job.result.output], { type: "application/pdf" }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  };

  const search = async (text: string) => {
    if (!renderer || !ready || !text.trim()) { setFound(null); return; }
    try {
      // the converted file also has the text found by OCR
      const key = shownB || keyA, r = await renderer.search(key, text.trim());
      if (key === keyB && absent.length) { // the converted file does not have all pages: back to the numbers of the original
        const left = [...Array(count).keys()].filter((n) => !absent.includes(n + 1));
        for (const h of r.hits) h.page = left[h.page] ?? h.page;
      }
      // places are kept for the page as it is in the file, like kept areas; pages of the converted file are already turned
      if (key === keyB) for (const h of r.hits) h.rects = h.rects.map(([x, y, w, hh]) => { const [a, b, c, d] = toStored([x, y, x + w, y + hh], edits[h.page + 1]?.rotate ?? 0); return [a, b, c - a, d - b]; });
      const at = r.hits.findIndex((h) => h.page >= page);
      setFound({ text, ...r, at: Math.max(0, at) });
      if (r.hits.length) setPage(r.hits[Math.max(0, at)].page);
    } catch { setFound(null); }
  };
  // another document is searched now (converted meanwhile, with the text of its scans): the hits are those of the old one
  useEffect(() => { setFound(null); }, [shownB || keyA]);
  const moveHit = (d: number) => {
    if (!found?.hits.length) return;
    const at = (found.at + d + found.hits.length) % found.hits.length;
    setFound({ ...found, at });
    setPage(found.hits[at].page);
  };
  // bring the current hit into view when zoomed in
  useEffect(() => { box.current?.querySelector("[data-hit]")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [found, before, zoom]);

  const box4 = ([x0, y0, x1, y1]: Area) => ({ left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${(x1 - x0) * 100}%`, height: `${(y1 - y0) * 100}%` });
  const both = before && after && after.page === before.page && after.rot === before.rot;
  const ratio = before?.ratio ?? 1.4;
  const style = { aspectRatio: `1 / ${ratio}`, width: `calc(${expanded ? "100%" : `min(100%, var(--fit-h) / ${ratio})`} * ${zoom})` };
  const marks = found && before ? found.hits.flatMap((h, i) => (h.page !== before.page ? [] : h.rects.map(([x, y, w, hh]) => toShown([x, y, x + w, y + hh], before.rot)).map((a, k) => (
    <span key={`${i}-${k}`} data-hit={i === found.at && k === 0 ? "" : undefined} className={`absolute rounded-sm ${i === found.at ? "bg-orange-400/50 ring-2 ring-orange-400" : "bg-yellow-300/40"}`}
      style={box4(a)} />)))) : null;

  const point = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  };
  const overlay = (
    <>
      {(edit.keep ?? []).map((a, k) => <span key={`keep-${k}`} className="absolute border-2 border-dashed border-emerald-300 bg-emerald-300/10 pointer-events-none" style={box4(toShown(a))} />)}
      {draft && <span className="absolute border-2 border-emerald-300 bg-emerald-300/20 pointer-events-none" style={box4(draft)} />}
      {drawing && (
        <div className="absolute inset-0 z-10 cursor-crosshair touch-none" aria-label="Draw the area to keep"
          onPointerDown={(e) => { e.stopPropagation(); const p = point(e); drawStart.current = p; setDraft([p[0], p[1], p[0], p[1]]); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the drag still works inside the page */ } }}
          onPointerMove={(e) => { const s = drawStart.current; if (!s) return; const p = point(e); setDraft([Math.min(s[0], p[0]), Math.min(s[1], p[1]), Math.max(s[0], p[0]), Math.max(s[1], p[1])]); }}
          onPointerUp={(e) => {
            e.stopPropagation();
            const s = drawStart.current, p = point(e);
            drawStart.current = null; setDraft(null);
            if (!s || Math.abs(p[0] - s[0]) < 0.02 || Math.abs(p[1] - s[1]) < 0.02) return; // a tap, not a box
            const area = toStored([Math.min(s[0], p[0]), Math.min(s[1], p[1]), Math.max(s[0], p[0]), Math.max(s[1], p[1])]);
            changeEdits([page + 1], (x) => ({ ...x, keep: [...(x.keep ?? []), area].slice(-20) }));
            setDrawing(false);
          }}
          onPointerCancel={() => { drawStart.current = null; setDraft(null); }} />
      )}
    </>
  );

  return (
    <div className="card page-card @container p-0 overflow-hidden" style={{ "--bars": `${barsH}px` } as React.CSSProperties}>
      <div ref={bars}>
      {/* phones: the title and the page numbers share the first row, the tools take the second */}
      <div className="flex flex-wrap items-center gap-x-2 pl-4 sm:pl-5 pr-2 py-1 min-h-12 border-b border-line">
        <h2 className="section-title truncate flex-1 @2xl:flex-none">{keyB ? "Before / After" : "Live preview"}</h2>
        <span className="hidden @3xl:block min-w-0 max-w-[14rem] truncate text-xs text-zinc-500">{job.file.name}</span>
        {count > 0 && (
          <div className="order-3 @2xl:order-2 w-full @2xl:w-auto -ml-2.5 @2xl:ml-auto flex items-center justify-between @2xl:justify-end gap-0.5">
            {count > 1 && <button className="btn-icon" onClick={() => setThumbs(!thumbs)} aria-pressed={thumbs} aria-label="Page thumbnails" title="Page thumbnails"><Icon name="pages" className="size-4" /></button>}
            <button className="btn-icon" onClick={() => { setFinding(!finding); setFound(null); }} aria-pressed={finding} aria-label="Search" title="Search (Ctrl+F)"><Icon name="search" className="size-4" /></button>
            <Sep />
            <button className="btn-icon" disabled={zoom <= 1} onClick={() => setZoom(step(zoom, -1))} aria-label="Zoom out" title="Zoom out"><Icon name="zoom-out" className="size-4" /></button>
            <button className="text-xs text-zinc-300 tabular-nums w-11 h-10 rounded-md hover:bg-white/[0.06]" onClick={() => setZoom(1)} aria-label={`Zoom ${Math.round(zoom * 100)} %, reset`} title="Reset zoom">{Math.round(zoom * 100)}%</button>
            <button className="btn-icon" disabled={zoom >= 4} onClick={() => setZoom(step(zoom, 1))} aria-label="Zoom in" title="Zoom in"><Icon name="zoom-in" className="size-4" /></button>
            <button className="btn-icon hidden sm:grid" onClick={() => setExpanded((x) => !x)} aria-pressed={expanded} aria-label={expanded ? "Fit page to screen" : "Full width"} title={expanded ? "Fit page to screen" : "Full width"}>
              <Icon name={expanded ? "shrink" : "expand"} className="size-4" />
            </button>
            {job.result?.kind === "pdf" && keyB && <button className="btn-icon" onClick={openResult} aria-label="Open the converted PDF in a new tab" title="Open the converted PDF in a new tab"><Icon name="external" className="size-4" /></button>}
          </div>
        )}
        {count > 0 && (
          <div className="order-2 @2xl:order-3 flex items-center">
            <Sep />
            <span className="flex items-center gap-0.5">
              <button className="btn-icon" disabled={page <= 0} onClick={() => goTo(page - 1)} aria-label="Previous page"><Icon name="chevron-left" className="size-4" /></button>
              <form className="flex items-center gap-1 text-xs text-zinc-400 tabular-nums" onSubmit={(e) => { e.preventDefault(); const n = parseInt(pageInput, 10); if (n) goTo(n - 1); setPageInput(String(n ? Math.min(count, Math.max(1, n)) : page + 1)); }}>
                <input value={pageInput} onChange={(e) => setPageInput(latinDigits(e.target.value).replace(/\D/g, ""))} onBlur={() => { const n = parseInt(pageInput, 10); if (n) goTo(n - 1); setPageInput(String(n ? Math.min(count, Math.max(1, n)) : page + 1)); }}
                  inputMode="numeric" aria-label={`Page number, 1 to ${count}`} className="input h-8 w-12 px-1 text-center text-xs" />
                <span aria-hidden="true">/ {count}</span>
              </form>
              <button className="btn-icon" disabled={page >= count - 1} onClick={() => goTo(page + 1)} aria-label="Next page"><Icon name="chevron-right" className="size-4" /></button>
            </span>
          </div>
        )}
      </div>
      {finding && <SearchBar found={found} onSearch={search} onMove={moveHit} onClose={() => { setFinding(false); setFound(null); }} scanned={!keyB} />}
      {count > 0 && kindOf(job.file) !== "epub" && (
        <div className="flex flex-wrap items-center gap-x-2 sm:gap-x-3 gap-y-1 pl-4 pr-2 sm:px-5 py-2 border-b border-line bg-black/15">
          <span className="eyebrow hidden sm:inline">{isPdf ? `Page ${page + 1}` : "This picture"}</span>
          <Segmented label={`Conversion for page ${page + 1}`} value={pageMode} onChange={(m) => setModes([page + 1], m)} options={MODES} className="flex-1 basis-40 sm:flex-none sm:basis-auto sm:min-w-[13rem]" />
          {isPdf && (
            <span className="flex items-center gap-0.5">
              <button className="btn-icon" onClick={() => changeEdits([page + 1], (x) => ({ ...x, rotate: ((x.rotate ?? 0) + 90) % 360 }))} aria-label={`Turn page ${page + 1} a quarter to the right`} title="Turn this page"><Icon name="rotate" className="size-4" /></button>
              <button className="btn-icon" disabled={gone} aria-pressed={drawing} onClick={() => setDrawing(!drawing)} aria-label="Keep an area of this page as it is" title="Keep an area as it is: draw a box on the page"><Icon name="area" className="size-4" /></button>
              {count > 1 && <button className="btn-icon" aria-pressed={gone} disabled={!gone && removedPages.length >= count - 1} onClick={() => changeEdits([page + 1], (x) => ({ ...x, remove: !x.remove }))}
                aria-label={gone ? `Put page ${page + 1} back` : `Leave page ${page + 1} out`} title={gone ? "Put this page back" : "Leave this page out of the converted file"}><Icon name="trash" className="size-4" /></button>}
            </span>
          )}
          {!!edit.keep?.length && <button type="button" className="btn-ghost text-xs" onClick={() => changeEdits([page + 1], (x) => ({ ...x, keep: [] }))}>Clear {edit.keep.length === 1 ? "kept area" : `${edit.keep.length} kept areas`}</button>}
          {pageType && <span className="text-xs text-zinc-400 py-1.5">Detected: {pageType}</span>}
          {isPdf && count > 1 && (
            <button type="button" className="btn-ghost text-xs ml-auto" aria-expanded={bulkOpen} onClick={() => setBulk(!bulkOpen)}>
              Several pages <Icon name="chevron-right" className={`size-3.5 transition-transform ${bulkOpen ? "rotate-90" : ""}`} />
            </button>
          )}
        </div>
      )}
      {count > 1 && isPdf && bulkOpen && (
        <div className="px-4 sm:px-5 py-2.5 border-b border-line bg-black/15">
          <BulkModes count={count} modes={job.pageModes} removed={removedPages} onApply={setModes}
            onRemove={removePages} onReset={() => { onPageModes(undefined); onPageEdits(restored()); }} />
        </div>
      )}
      {drawing && <p className="px-4 sm:px-5 py-2 text-xs text-emerald-300 border-b border-line" role="status">Draw a box around the part that should stay as in the original (a photo, a chart, a stamp).</p>}
      {thumbs && renderer && ready && <Thumbnails key={removedPages.length ? keyA : shownB || keyA} count={count} page={page} docKey={removedPages.length ? keyA : shownB || keyA} renderer={renderer} modes={job.pageModes} edits={edits} turn={!!removedPages.length || !shownB} failed={failed.current} onPick={goTo} />}
      </div>
      {/* a page of a scan can take seconds: the old one stays, with a sign that the new one is on its way */}
      <div className="relative h-0 z-10" aria-hidden="true">{!err && (making || (before && (before.page !== page || before.rot !== rot))) && <div className="drawing" />}</div>
      <div ref={box} className="bg-[#0a0908] p-2.5 sm:p-6 overflow-auto" style={zoom > 1 ? { maxHeight: "var(--zoom-h)" } : undefined}>
        {err && <div className="grid place-items-center min-h-[40dvh] text-center"><div><Icon name="file" className="mx-auto size-8 text-zinc-600" /><p className="mt-3 text-sm text-rose-300">{err}</p>{job.status === "error" && <p className="mt-1 max-w-sm text-xs text-zinc-400">{job.error}</p>}</div></div>}
        {!err && before && (both && !gone && !lost ? <Compare before={before.url} after={after.url} style={style} pan={zoom > 1 && !drawing} live={after.live} light={!!job.result?.report.light}>{marks}{overlay}</Compare>
          : <div className="relative mx-auto rounded-[3px] shadow-2xl ring-1 ring-white/10 overflow-hidden" style={style}><img src={before.url} alt={`Page ${before.page + 1}`} className="size-full" />{marks}{!gone && overlay}
            {gone && <div className="absolute inset-0 grid place-items-center bg-black/75 p-4 text-center text-sm text-zinc-200">This page is left out of the converted file.</div>}
            {lost && <div className="absolute inset-0 grid place-items-center bg-black/75 p-4 text-center text-sm text-zinc-200">This page is missing in the damaged file, so the converted file does not have it.</div>}</div>)}
        {!err && !before && <div className="aspect-[3/4] max-h-[70vh] mx-auto rounded bg-white/[0.03] motion-safe:animate-pulse" />}
        {keyB && liveErr && !gone && !lost && before && <p className="mt-3 text-center text-xs text-zinc-400">The converted page cannot be shown on this device. The file itself is complete: download it to see it.</p>}
        {!keyB && before && zoom === 1 && <p className="mt-3 text-center text-xs text-zinc-400">{liveErr ? "This page cannot be previewed in dark." : job.result ? <>These settings are not in the converted file yet. Press <b>Convert</b> to update it.</> : <>Shows the chosen settings. Press <b>Convert</b> to make the file.</>}</p>}
      </div>
    </div>
  );
}

const toUrl = (png: ArrayBuffer) => URL.createObjectURL(new Blob([png], { type: "image/png" }));
const step = (z: number, d: number) => ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.findIndex((v) => v >= z) + d))];

function SearchBar({ found, onSearch, onMove, onClose, scanned }: { found: { text: string; hits: Hit[]; more: boolean; at: number } | null; onSearch: (t: string) => Promise<void>; onMove: (d: number) => void; onClose: () => void; scanned: boolean }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form className="flex flex-wrap items-center gap-2 px-4 sm:px-5 py-2 border-b border-line bg-black/15" onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}
      onSubmit={async (e) => { e.preventDefault(); if (found?.hits.length && found.text === text) { onMove(1); return; } setBusy(true); try { await onSearch(text); } finally { setBusy(false); } }}>
      <input id="find-text" autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Find in document" aria-label="Find in document" className="input h-9 w-full @lg:w-auto @lg:flex-1 @lg:min-w-40" />
      <button className="btn-secondary !h-9 text-xs" disabled={!text.trim() || busy}>{busy ? "Searching…" : found && found.text === text && found.hits.length ? "Next" : "Find"}</button>
      <button type="button" className="btn-icon !size-9" disabled={!found?.hits.length} onClick={() => onMove(-1)} aria-label="Previous match"><Icon name="chevron-left" className="size-4" /></button>
      <button type="button" className="btn-icon !size-9" disabled={!found?.hits.length} onClick={() => onMove(1)} aria-label="Next match"><Icon name="chevron-right" className="size-4" /></button>
      <span className="text-xs text-zinc-400" role="status">{found && found.text === text ? (found.hits.length ? `${found.at + 1} of ${found.hits.length}${found.more ? "+" : ""}` : `Not found${scanned ? " (scanned pages need text recognition first)" : ""}`) : ""}</span>
      <button type="button" className="btn-icon !size-9 ml-auto" onClick={onClose} aria-label="Close search"><Icon name="x" className="size-4" /></button>
    </form>
  );
}

/** One mode for many pages: "1-5, 10". */
function BulkModes({ count, modes, removed, onApply, onRemove, onReset }: { count: number; modes?: Record<number, PageMode>; removed: number[]; onApply: (pages: number[], m: PageMode) => void; onRemove: (pages: number[], only: boolean) => void; onReset: () => void }) {
  const [text, setText] = useState("");
  const pages = parsePages(text, count);
  const chosen = (m: PageMode) => Object.keys(modes ?? {}).map(Number).filter((n) => modes![n] === m).sort((a, b) => a - b);
  const summary = [...MODES.map((m) => [m.label, chosen(m.id)] as const), ["Left out", removed] as const].filter(([, l]) => l.length).map(([label, l]) => `${label}: ${formatPages(l)}`).join(" · ");
  const leavesSome = !!pages && [...Array(count).keys()].some((k) => !pages.includes(k + 1) && !removed.includes(k + 1)); // never every page
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="eyebrow">Pages</span>
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="1-5, 10" aria-label={`Pages to change, 1 to ${count}, for example 1-5, 10`} aria-invalid={!!text.trim() && !pages} className={`input h-9 w-28 ${text.trim() && !pages ? "ring-rose-400" : ""}`} />
      <div className="flex rounded-lg bg-black/30 p-0.5 ring-1 ring-line">
        {MODES.map((m) => <button key={m.id} type="button" disabled={!pages} title={m.title} onClick={() => onApply(pages!, m.id)} className="h-8 px-2.5 rounded-md text-xs text-zinc-300 hover:bg-raised disabled:opacity-40">{m.label}</button>)}
      </div>
      <div className="flex rounded-lg bg-black/30 p-0.5 ring-1 ring-line">
        <button type="button" disabled={!pages || !leavesSome} title="Leave these pages out of the converted file" onClick={() => onRemove(pages!, false)} className="h-8 px-2.5 rounded-md text-xs text-zinc-300 hover:bg-raised disabled:opacity-40">Leave out</button>
        <button type="button" disabled={!pages} title="Convert only these pages: all others are left out" onClick={() => onRemove(pages!, true)} className="h-8 px-2.5 rounded-md text-xs text-zinc-300 hover:bg-raised disabled:opacity-40">Only these</button>
      </div>
      {summary && <span className="text-xs text-zinc-400">{summary} <button type="button" className="underline hover:text-zinc-200" onClick={onReset}>Reset</button></span>}
    </div>
  );
}

function Thumbnails({ count, page, docKey, renderer, modes, edits, turn, failed, onPick }: { count: number; page: number; docKey: string; renderer: RenderClient; modes?: Record<number, PageMode>; edits: PageEdits; turn: boolean; failed: Map<string, number>; onPick: (n: number) => void }) {
  const strip = useRef<HTMLDivElement>(null);
  const [urls, setUrls] = useState<Record<number, string>>({});
  const all = useRef<string[]>([]);
  // rendered when they scroll into view, one at a time
  useEffect(() => {
    const root = strip.current;
    if (!root) return;
    let alive = true, busy = false;
    const wanted = new Set<number>(), done = new Set<number>();
    const work = async () => {
      if (busy) return;
      busy = true;
      while (alive && wanted.size) {
        const n = [...wanted][0];
        wanted.delete(n);
        if (failed.has(`${docKey}|${n}|thumb`)) continue;
        try {
          const r = await renderer.render(docKey, n, 160);
          if (!alive) break;
          const url = toUrl(r.png);
          all.current.push(url); done.add(n);
          setUrls((u) => ({ ...u, [n]: url }));
        } catch (e) { if ((e as { fatal?: boolean }).fatal) failed.set(`${docKey}|${n}|thumb`, 160); /* page without a picture */ }
      }
      busy = false;
    };
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) { const n = Number((e.target as HTMLElement).dataset.page); if (e.isIntersecting && !done.has(n)) wanted.add(n); else wanted.delete(n); }
      void work();
    }, { root, rootMargin: "0px 200px" });
    for (const el of root.children) io.observe(el);
    return () => { alive = false; io.disconnect(); for (const u of all.current.splice(0)) URL.revokeObjectURL(u); };
  }, [docKey, count, renderer]);
  // keep the current page visible (scrolls the strip only, not the site)
  useEffect(() => {
    const root = strip.current, el = root?.children[page] as HTMLElement | undefined;
    if (root && el && (el.offsetLeft < root.scrollLeft || el.offsetLeft + el.offsetWidth > root.scrollLeft + root.clientWidth)) root.scrollLeft = el.offsetLeft - root.clientWidth / 2 + el.offsetWidth / 2;
  }, [page]);
  return (
    <div ref={strip} className="relative flex gap-2 overflow-x-auto px-4 sm:px-5 py-3 border-b border-line bg-black/15" aria-label="Pages">
      {Array.from({ length: count }, (_, n) => {
        const e = edits[n + 1], out = !!e?.remove, deg = turn ? e?.rotate ?? 0 : 0; // the converted file is already turned
        const note = out ? "left out" : modes?.[n + 1] && modes[n + 1] !== "auto" ? modes[n + 1] : "";
        return (
          <button key={n} data-page={n} onClick={() => onPick(n)} aria-label={`Page ${n + 1}${note ? `, ${note}` : ""}`} aria-current={n === page ? "page" : undefined}
            className={`relative shrink-0 w-16 h-[5.5rem] rounded overflow-hidden bg-white/5 ${n === page ? "ring-2 ring-amber-300" : "ring-1 ring-white/10"}`}>
            {urls[n] && <img src={urls[n]} alt="" className={`absolute left-1/2 top-1/2 max-w-none object-contain ${deg % 180 ? "w-[5.5rem] h-16" : "w-16 h-[5.5rem]"} ${out ? "opacity-25" : ""}`} style={{ transform: `translate(-50%, -50%) rotate(${deg}deg)` }} />}
            <span className="absolute bottom-0 inset-x-0 bg-black/70 text-[10px] text-white">{n + 1}{note ? ` · ${note}` : ""}</span>
          </button>
        );
      })}
    </div>
  );
}
