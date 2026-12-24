import { useEffect, useRef, useState } from "react";
import { defaultPageMode, type ConvertOptions, type CoverMode, type Hit, type PageMode } from "../lib/protocol";
import { hasPages, kindOf, type Job } from "../lib/jobs";
import { formatPages, parsePages } from "../lib/ranges";
import type { RenderClient } from "../lib/workers";
import { Compare } from "./Compare";
import { DocxView } from "./DocxView";
import { Icon } from "./Icon";
import { Segmented } from "./ui";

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
  onPageModes: (modes: Record<number, PageMode> | undefined) => void; onLocked: (id: string) => void;
}

export function Preview(p: Props) {
  const { job, renderer } = p;
  if (!job) {
    return (
      // beside the settings (tablet/desktop) the empty state fills the visible height, so it sits in the middle
      <div className="card min-h-[260px] md:min-h-[calc(100dvh-7.5rem)] grid place-items-center text-center">
        <div className="max-w-sm">
          <Icon name="moon" className="size-10 mx-auto text-amber-300/80" />
          <h2 className="mt-3 text-lg font-semibold">Read documents comfortably at night</h2>
          <p className="mt-2 text-sm text-zinc-400 leading-relaxed">
            Add a PDF, Office file, e-book or picture. Text stays selectable, links keep working, photos keep
            their colours, and scanned pages get a clean dark background.
          </p>
        </div>
      </div>
    );
  }
  const kind = kindOf(job.file);
  if (job.status === "password") {
    return (
      <Note title="Password-protected PDF" lock>
        <p>Enter the password next to the file to preview and convert it. The password is only used on this device.</p>
      </Note>
    );
  }
  if (p.paused) return <Note title="Preview paused"><p>Large file: the preview is closed during the conversion to save memory.</p></Note>;
  if (kind === "docx" && renderer && p.options) return <DocxView key={job.id} job={job} renderer={renderer} options={p.options} optionsKey={p.look} current={p.current} />;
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
    <div className="card text-sm text-zinc-300 leading-relaxed">
      <h2 className="section-title mb-2 flex items-center gap-2">{lock && <Icon name="lock" className="size-4 text-amber-300" />}{title}</h2>
      {children}
    </div>
  );
}

interface Shot { page: number; url: string; ratio: number; type?: string; live?: boolean }

/** Pages of a PDF, e-book or picture: original beside the result, or a live preview of the settings. */
function Pages({ job, renderer, renderGen, cover, options, look, current, onPageModes, onLocked }: Props & { job: Job }) {
  const isPdf = kindOf(job.file) === "pdf";
  const [page, setPage] = useState(0);
  const [pageInput, setPageInput] = useState("1");
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [boxW, setBoxW] = useState(0); // preview width, in steps of 160 px (re-render after resizes)
  const [count, setCount] = useState(0);
  const [openedKey, setOpenedKey] = useState(""); // set once the documents are open in the worker
  const [before, setBefore] = useState<Shot | null>(null);
  const [after, setAfter] = useState<Shot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [liveErr, setLiveErr] = useState(false);
  const [thumbs, setThumbs] = useState(false);
  const [finding, setFinding] = useState(false);
  const [found, setFound] = useState<{ text: string; hits: Hit[]; more: boolean; at: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const opts = useRef(options);
  opts.current = options;
  const failedLive = useRef(new Set<string>()); // settings and page that ended the preview worker: not tried again
  const keyA = job.id + ":orig";
  const keyB = job.result && current ? job.id + ":dark:" + job.resultKey : "";
  const ready = openedKey === keyA + "|" + keyB;
  const pageMode: PageMode = job.pageModes?.[page + 1] ?? defaultPageMode(page + 1, count, cover);
  const pageType = keyB ? job.result?.report.pageReports?.find((r) => r.page === page + 1)?.type : after?.page === page ? after.type : undefined;
  const width = Math.min(4096, Math.round((boxW || 800) * Math.min(2, window.devicePixelRatio || 1) * zoom));

  useEffect(() => { setPageInput(String(page + 1)); }, [page]);
  const goTo = (n: number) => { if (count) setPage(Math.min(count - 1, Math.max(0, n))); };
  // ←/→ and PageUp/PageDown turn pages, unless the keys are meant for a field, the slider or a radio group
  useEffect(() => {
    if (!count) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f" && !finding) { e.preventDefault(); setFinding(true); return; }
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
    // Ctrl + wheel (also a trackpad pinch) zooms the page instead of the whole site
    const onWheel = (e: WheelEvent) => { if (e.ctrlKey) { e.preventDefault(); setZoom((z) => step(z, e.deltaY < 0 ? 1 : -1)); } };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => { ro.disconnect(); el.removeEventListener("wheel", onWheel); };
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
    (async () => {
      try {
        const { pageCount } = await renderer.open(keyA, () => job.file.arrayBuffer(), job.password);
        const out = job.result?.output;
        if (keyB && out) await renderer.open(keyB, () => out.arrayBuffer(), opts.current?.outputPassword);
        if (alive) { setCount(pageCount); setOpenedKey(keyA + "|" + keyB); }
      } catch (e) {
        if (!alive) return;
        if ((e as Error).message === "Password required" && !job.password) onLocked(job.id);
        else setErr("This file cannot be previewed.");
      }
    })();
    return () => { alive = false; };
  }, [keyA, keyB, job.password, renderer, renderGen]);
  useEffect(() => () => renderer?.closeAllExcept([]), [renderer]);

  // the original page
  useEffect(() => {
    let alive = true;
    if (!renderer || !count || !ready) return;
    (async () => {
      // pages flipped quickly: only the page the user stops on is rendered (the worker renders in order)
      await new Promise((r) => setTimeout(r, 120));
      if (!alive) return;
      try {
        const a = await renderer.render(keyA, page, width);
        if (alive) { setErr(null); setBefore({ page, url: toUrl(a.png), ratio: a.height / a.width }); }
      } catch { if (alive) setErr("This page could not be rendered."); }
    })();
    return () => { alive = false; };
  }, [openedKey, page, count, renderer, width]);

  // the converted page: from the result, or made on the spot with the settings of this moment
  useEffect(() => {
    let alive = true;
    if (!renderer || !count || !ready) return;
    const id = `${look}|${page}`;
    setLiveErr(false);
    if (!keyB && (!opts.current || failedLive.current.has(id))) { setLiveErr(true); return; }
    (async () => {
      await new Promise((r) => setTimeout(r, keyB ? 130 : 300)); // sliders being moved
      if (!alive) return;
      try {
        const b = keyB ? await renderer.render(keyB, page, width) : await renderer.live(keyA, page, width, opts.current!, look);
        if (alive) setAfter({ page, url: toUrl(b.png), ratio: b.height / b.width, type: b.pageType, live: !keyB });
      } catch (e) {
        if ((e as { fatal?: boolean }).fatal) failedLive.current.add(id);
        if (alive) setLiveErr(true);
      }
    })();
    return () => { alive = false; };
  }, [openedKey, page, count, renderer, width, keyB ? "" : look]);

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
      const r = await renderer.search(keyB || keyA, text.trim());
      const at = r.hits.findIndex((h) => h.page >= page);
      setFound({ text, ...r, at: Math.max(0, at) });
      if (r.hits.length) setPage(r.hits[Math.max(0, at)].page);
    } catch { setFound(null); }
  };
  const moveHit = (d: number) => {
    if (!found?.hits.length) return;
    const at = (found.at + d + found.hits.length) % found.hits.length;
    setFound({ ...found, at });
    setPage(found.hits[at].page);
  };
  // bring the current hit into view when zoomed in
  useEffect(() => { box.current?.querySelector("[data-hit]")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [found, before, zoom]);

  const both = before && after && after.page === before.page;
  const ratio = before?.ratio ?? 1.4;
  const style = { aspectRatio: `1 / ${ratio}`, width: `calc(${expanded ? "100%" : `min(100%, var(--fit-h) / ${ratio})`} * ${zoom})` };
  const marks = found && before ? found.hits.flatMap((h, i) => (h.page !== before.page ? [] : h.rects.map(([x, y, w, hh], k) => (
    <span key={`${i}-${k}`} data-hit={i === found.at && k === 0 ? "" : undefined} className={`absolute rounded-sm ${i === found.at ? "bg-orange-400/50 ring-2 ring-orange-400" : "bg-yellow-300/40"}`}
      style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${hh * 100}%` }} />)))) : null;

  return (
    <div className="card p-0 overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 border-b border-white/5">
        <h2 className="section-title truncate">{keyB ? "Before / After" : "Live preview"}</h2>
        {count > 0 && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-0.5">
            {count > 1 && <button className="btn-icon" onClick={() => setThumbs(!thumbs)} aria-pressed={thumbs} aria-label="Page thumbnails" title="Page thumbnails"><Icon name="pages" className="size-4" /></button>}
            <button className="btn-icon" onClick={() => { setFinding(!finding); setFound(null); }} aria-pressed={finding} aria-label="Search" title="Search (Ctrl+F)"><Icon name="search" className="size-4" /></button>
            <button className="btn-icon" disabled={zoom <= 1} onClick={() => setZoom(step(zoom, -1))} aria-label="Zoom out" title="Zoom out"><Icon name="zoom-out" className="size-4" /></button>
            <button className="text-xs text-zinc-400 tabular-nums w-10 h-10 rounded-lg hover:bg-white/5" onClick={() => setZoom(1)} aria-label={`Zoom ${Math.round(zoom * 100)} %, reset`} title="Reset zoom">{Math.round(zoom * 100)}%</button>
            <button className="btn-icon" disabled={zoom >= 4} onClick={() => setZoom(step(zoom, 1))} aria-label="Zoom in" title="Zoom in"><Icon name="zoom-in" className="size-4" /></button>
            <button className="btn-icon hidden sm:grid" onClick={() => setExpanded((x) => !x)} aria-pressed={expanded} aria-label={expanded ? "Fit page to screen" : "Full width"} title={expanded ? "Fit page to screen" : "Full width"}>
              <Icon name={expanded ? "shrink" : "expand"} className="size-4" />
            </button>
            {job.result?.kind === "pdf" && keyB && <button className="btn-icon" onClick={openResult} aria-label="Open the dark PDF in a new tab" title="Open the dark PDF in a new tab"><Icon name="external" className="size-4" /></button>}
            <span className="flex items-center gap-0.5">
              <button className="btn-icon" disabled={page <= 0} onClick={() => goTo(page - 1)} aria-label="Previous page"><Icon name="chevron-left" className="size-4" /></button>
              <form className="flex items-center gap-1 text-xs text-zinc-400 tabular-nums" onSubmit={(e) => { e.preventDefault(); const n = parseInt(pageInput, 10); if (n) goTo(n - 1); else setPageInput(String(page + 1)); }}>
                <input value={pageInput} onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ""))} onBlur={() => { const n = parseInt(pageInput, 10); if (n) goTo(n - 1); else setPageInput(String(page + 1)); }}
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
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 border-b border-white/5">
          <span className="text-xs text-zinc-400">{isPdf ? "This page" : "This picture"}</span>
          <Segmented label={`Conversion for page ${page + 1}`} value={pageMode} onChange={(m) => setModes([page + 1], m)} options={MODES} className="min-w-[13rem]" />
          {isPdf && count > 1 && <BulkModes count={count} modes={job.pageModes} onApply={setModes} onReset={() => onPageModes(undefined)} />}
          {pageType && <span className="text-xs text-zinc-400">Detected: {pageType}</span>}
        </div>
      )}
      {thumbs && renderer && ready && <Thumbnails key={keyB || keyA} count={count} page={page} docKey={keyB || keyA} renderer={renderer} modes={job.pageModes} onPick={goTo} />}
      <div ref={box} className="bg-[#0b0c0e] p-3 sm:p-5 overflow-auto" style={zoom > 1 ? { maxHeight: "max(20rem, calc(100dvh - 15rem))" } : undefined}>
        {err && <p className="text-sm text-rose-300">{err}</p>}
        {!err && before && (both ? <Compare before={before.url} after={after.url} style={style} pan={zoom > 1} live={after.live}>{marks}</Compare>
          : <div className="relative mx-auto rounded shadow-2xl overflow-hidden" style={style}><img src={before.url} alt={`Page ${before.page + 1}`} className="size-full" />{marks}</div>)}
        {!err && !before && <div className="aspect-[3/4] max-h-[70vh] mx-auto rounded bg-white/[0.03] motion-safe:animate-pulse" />}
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
    <form className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-white/5" onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}
      onSubmit={async (e) => { e.preventDefault(); if (found && found.text === text) { onMove(1); return; } setBusy(true); try { await onSearch(text); } finally { setBusy(false); } }}>
      <input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Find in document" aria-label="Find in document" className="input h-9 flex-1 min-w-40" />
      <button className="btn-secondary !h-9 text-xs" disabled={!text.trim() || busy}>{busy ? "Searching…" : found && found.text === text && found.hits.length ? "Next" : "Find"}</button>
      <button type="button" className="btn-icon !size-9" disabled={!found?.hits.length} onClick={() => onMove(-1)} aria-label="Previous match"><Icon name="chevron-left" className="size-4" /></button>
      <button type="button" className="btn-icon !size-9" disabled={!found?.hits.length} onClick={() => onMove(1)} aria-label="Next match"><Icon name="chevron-right" className="size-4" /></button>
      <span className="text-xs text-zinc-400" role="status">{found && found.text === text ? (found.hits.length ? `${found.at + 1} of ${found.hits.length}${found.more ? "+" : ""}` : `Not found${scanned ? " (scanned pages need text recognition first)" : ""}`) : ""}</span>
      <button type="button" className="btn-icon !size-9 ml-auto" onClick={onClose} aria-label="Close search"><Icon name="x" className="size-4" /></button>
    </form>
  );
}

/** One mode for many pages: "1-5, 10". */
function BulkModes({ count, modes, onApply, onReset }: { count: number; modes?: Record<number, PageMode>; onApply: (pages: number[], m: PageMode) => void; onReset: () => void }) {
  const [text, setText] = useState("");
  const pages = parsePages(text, count);
  const chosen = (m: PageMode) => Object.keys(modes ?? {}).map(Number).filter((n) => modes![n] === m).sort((a, b) => a - b);
  const summary = MODES.map((m) => [m.label, chosen(m.id)] as const).filter(([, l]) => l.length).map(([label, l]) => `${label}: ${formatPages(l)}`).join(" · ");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-zinc-400">Pages</span>
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="1-5, 10" aria-label={`Pages to change, 1 to ${count}, for example 1-5, 10`} aria-invalid={!!text.trim() && !pages} className={`input h-9 w-28 ${text.trim() && !pages ? "ring-rose-400" : ""}`} />
      <div className="flex rounded-xl bg-white/[0.04] p-1">
        {MODES.map((m) => <button key={m.id} type="button" disabled={!pages} title={m.title} onClick={() => onApply(pages!, m.id)} className="h-8 px-2.5 rounded-lg text-xs text-zinc-300 hover:bg-white/10 disabled:opacity-40">{m.label}</button>)}
      </div>
      {summary && <span className="text-xs text-zinc-400">{summary} <button type="button" className="underline hover:text-zinc-200" onClick={onReset}>Reset</button></span>}
    </div>
  );
}

function Thumbnails({ count, page, docKey, renderer, modes, onPick }: { count: number; page: number; docKey: string; renderer: RenderClient; modes?: Record<number, PageMode>; onPick: (n: number) => void }) {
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
        try {
          const r = await renderer.render(docKey, n, 160);
          if (!alive) break;
          const url = toUrl(r.png);
          all.current.push(url); done.add(n);
          setUrls((u) => ({ ...u, [n]: url }));
        } catch { /* page without a picture */ }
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
    <div ref={strip} className="relative flex gap-2 overflow-x-auto px-4 py-3 border-b border-white/5" aria-label="Pages">
      {Array.from({ length: count }, (_, n) => (
        <button key={n} data-page={n} onClick={() => onPick(n)} aria-label={`Page ${n + 1}`} aria-current={n === page ? "page" : undefined}
          className={`relative shrink-0 w-16 h-[5.5rem] rounded overflow-hidden bg-white/5 ${n === page ? "ring-2 ring-amber-300" : "ring-1 ring-white/10"}`}>
          {urls[n] && <img src={urls[n]} alt="" className="size-full object-contain" />}
          <span className="absolute bottom-0 inset-x-0 bg-black/70 text-[10px] text-white">{n + 1}{modes?.[n + 1] && modes[n + 1] !== "auto" ? ` · ${modes[n + 1]}` : ""}</span>
        </button>
      ))}
    </div>
  );
}
