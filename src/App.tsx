import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { zip } from "fflate";
import { THEMES, DEFAULT_THEME_ID } from "./engine/themes.js";
import { contrast, hexToRgb } from "./engine/color.js";
import { ConvertClient, RenderClient, type ConvertResult } from "./lib/workers";
import { defaultPageMode, type ThemeColors, type PageMode, type CoverMode } from "./lib/protocol";
import { Compare } from "./components/Compare";
import { DropZone } from "./components/DropZone";
import { Icon } from "./components/Icon";
import { filesFromDrop } from "./lib/files";

type Status = "queued" | "converting" | "done" | "error" | "password";
interface Job {
  id: string;
  file: File;
  status: Status;
  progress?: { page: number; total: number; stage: string };
  result?: ConvertResult;
  resultThemeKey?: string;
  error?: string;
  password?: string;
  pageModes?: Record<number, PageMode>; // 1-based page -> manual mode
  downloaded?: boolean; // the current result was saved (no "leave page?" warning for it)
}

let jobSeq = 0; // job ids (crypto.randomUUID() is missing on plain-HTTP origins, e.g. testing over a LAN)
const REPO_URL = "https://github.com/MSSakib03/dark-pdf-converter";
const MAX_BYTES = 300 * 1024 * 1024;
const fmtSize = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
const isDocx = (f: File) => /\.docx$/i.test(f.name);
const outName = (f: File, kind: "pdf" | "docx") => f.name.replace(/\.(pdf|docx)$/i, "") + `-dark.${kind}`;
const MIME = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } as const;
const PASSWORD_MESSAGE = "This PDF is password-protected. Enter the password to convert it.";
const COVER_MODES: { id: CoverMode; label: string; hint: string }[] = [
  { id: "convert", label: "Convert", hint: "The cover is converted like every other page." },
  { id: "keep-front", label: "Keep front", hint: "The first page (front cover) stays exactly as it is." },
  { id: "keep-both", label: "Keep both", hint: "The first and last pages (front and back cover) stay as they are." },
];
const loadSetting = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
  try { const v = localStorage.getItem(key); return allowed.includes(v as T) ? (v as T) : fallback; } catch { return fallback; }
};
const saveSetting = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } };
const validThemeId = (id: string | null) => (id === "custom" || THEMES.some((t) => t.id === id) ? id! : DEFAULT_THEME_ID);
/** A job needs (re)conversion when it was never converted, failed, or was converted with other settings. */
const needsWork = (j: Job, key: string) => j.status === "queued" || j.status === "error" || (j.status === "done" && j.resultThemeKey !== key);

/** "a.pdf", "a.pdf" -> "a.pdf", "a (2).pdf": ZIP entries must have distinct names. */
function uniqueName(name: string, used: Set<string>) {
  let out = name;
  for (let k = 2; used.has(out.toLowerCase()); k++) out = name.replace(/(\.[^.]+)?$/, ` (${k})$1`);
  used.add(out.toLowerCase());
  return out;
}

function download(data: ArrayBuffer | Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  // generous: slow devices (and iOS Safari) may still be reading the blob after several seconds
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
const zipAsync = (files: Record<string, Uint8Array>) =>
  new Promise<Uint8Array>((ok, fail) => zip(files, { level: 0 }, (err, data) => (err ? fail(err) : ok(data))));
const HEX = /^#[0-9A-F]{6}$/i;
const loadCustom = (): ThemeColors => {
  try {
    const v = JSON.parse(localStorage.getItem("customTheme") ?? "null");
    if (v && HEX.test(v.bg) && HEX.test(v.text)) return { bg: v.bg.toUpperCase(), text: v.text.toUpperCase() };
  } catch { /* storage unavailable or invalid */ }
  return { bg: "#1B1D22", text: "#E6E6E6" };
};
const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
/**
 * Arrow keys in a radio group (ARIA pattern): move to the previous/next option and select it.
 * Home/End go to the first/last option.
 */
const radioKeys = (e: React.KeyboardEvent<HTMLElement>) => {
  const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const i = radios.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  const step = ({ ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 } as Record<string, number>)[e.key];
  const next = e.key === "Home" ? 0 : e.key === "End" ? radios.length - 1 : step ? (i + step + radios.length) % radios.length : -1;
  if (next < 0) return;
  e.preventDefault();
  radios[next].focus();
  radios[next].click();
};

export default function App() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [themeId, setThemeId] = useState<string>(() => { try { return validThemeId(localStorage.getItem("themeId")); } catch { return DEFAULT_THEME_ID; } });
  const [custom, setCustom] = useState<ThemeColors>(loadCustom);
  const [imageMode, setImageMode] = useState<"smart" | "keep">(() => loadSetting("imageMode", ["smart", "keep"] as const, "smart"));
  const [cover, setCover] = useState<CoverMode>(() => loadSetting("cover", COVER_MODES.map((c) => c.id), "convert"));
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [announce, setAnnounce] = useState(""); // screen-reader status (finished, failed, needs password)
  const [zipping, setZipping] = useState(false);
  const [renderGen, setRenderGen] = useState(0); // bumps when the preview worker restarted after a crash
  const [appUpdate, setAppUpdate] = useState<ServiceWorker | null>(null); // a new version is ready (see main.tsx)
  useEffect(() => {
    const on = (e: Event) => setAppUpdate((e as CustomEvent<ServiceWorker>).detail);
    window.addEventListener("app-update", on);
    return () => window.removeEventListener("app-update", on);
  }, []);
  const convert = useRef<ConvertClient>(null as unknown as ConvertClient);
  const render = useRef<RenderClient | null>(null);
  if (!convert.current) convert.current = new ConvertClient();
  const cancelRequested = useRef(false);
  const leaving = useRef(false); // the user already confirmed leaving (update): no second warning
  const previewRef = useRef<HTMLElement>(null);
  const running = useRef(false);
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const [autoRun, setAutoRun] = useState<string | null>(null); // job to convert as soon as possible
  // the running batch: files finished in it and the settings it uses (for "converting 2 of 3")
  const [runDone, setRunDone] = useState(0);
  const runSettings = useRef<{ themeKey: string; cover: CoverMode; only?: string; tried: Set<string> } | null>(null);

  useEffect(() => { saveSetting("themeId", themeId); }, [themeId]);
  useEffect(() => { saveSetting("imageMode", imageMode); }, [imageMode]);
  useEffect(() => { saveSetting("cover", cover); }, [cover]);
  useEffect(() => { saveSetting("customTheme", JSON.stringify(custom)); }, [custom]);

  const theme: ThemeColors = useMemo(() => {
    if (themeId === "custom") return custom;
    const t = THEMES.find((x) => x.id === themeId) ?? THEMES[0];
    return { bg: t.bg, text: t.text };
  }, [themeId, custom]);
  const themeKey = `${theme.bg}|${theme.text}|${imageMode}`;
  /** Settings fingerprint of a job: a finished job is outdated when this changes. */
  // the cover setting only matters for PDFs: changing it must not mark DOCX results as outdated
  const jobKey = (j: Job, tk = themeKey, cv = cover) => `${tk}|${isDocx(j.file) ? "-" : cv}|${JSON.stringify(j.pageModes ?? {})}`;
  const settings = useRef({ theme, imageMode, themeKey, cover });
  settings.current = { theme, imageMode, themeKey, cover };

  const update = (id: string, patch: Partial<Job>) => setJobs((js) => js.map((j) => (j.id === id ? { ...j, ...patch } : j)));

  const addFiles = useCallback((files: File[]) => {
    if (!files.length) return; // e.g. a drop of text or of an empty folder
    const accepted: Job[] = [];
    const rejected: string[] = [];
    for (const f of files) {
      if (!/\.(pdf|docx)$/i.test(f.name)) { rejected.push(`${f.name}: only PDF and DOCX files are supported.`); continue; }
      if (f.size > MAX_BYTES) { rejected.push(`${f.name}: larger than ${fmtSize(MAX_BYTES)}.`); continue; }
      accepted.push({ id: `job-${++jobSeq}`, file: f, status: "queued" });
    }
    setNotice(rejected.length ? rejected.join(" ") : null);
    if (accepted.length) {
      convert.current.warmUp();
      setJobs((js) => [...js, ...accepted]);
      setSelected((s) => s ?? accepted[0].id);
    }
  }, []);

  // Files dropped anywhere on the page are added (instead of the browser opening them and leaving the app).
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const onOver = (e: DragEvent) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = "copy"; } };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e) || e.defaultPrevented) return; // the drop zone handles its own drops
      e.preventDefault();
      void filesFromDrop(e.dataTransfer!).then(addFiles);
    };
    // Ctrl+V / Cmd+V with copied files (e.g. from the file manager)
    const onPaste = (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    return () => { window.removeEventListener("dragover", onOver); window.removeEventListener("drop", onDrop); window.removeEventListener("paste", onPaste); };
  }, [addFiles]);

  // installed app opened with "Open with → Dark PDF" (manifest file_handlers)
  useEffect(() => {
    const lq = (window as unknown as { launchQueue?: { setConsumer: (f: (p: { files?: { getFile: () => Promise<File> }[] }) => void) => void } }).launchQueue;
    lq?.setConsumer(async (params) => { if (params.files?.length) addFiles(await Promise.all(params.files.map((h) => h.getFile()))); });
  }, [addFiles]);

  /**
   * Converts every job that needs it, one at a time. Settings are fixed when the run starts;
   * files added (or unlocked) during the run are picked up, removed files are skipped.
   */
  const runQueue = async (only?: string) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    cancelRequested.current = false;
    const { theme: runTheme, imageMode: runImageMode, themeKey: runThemeKey, cover: runCover } = settings.current;
    const tried = new Set<string>();
    runSettings.current = { themeKey: runThemeKey, cover: runCover, only, tried: new Set() };
    setRunDone(0);
    try {
      while (!cancelRequested.current) {
        // a job is tried once per run and settings (a newly entered password counts as new settings)
        const attempt = (x: Job) => `${x.id}|${jobKey(x, runThemeKey, runCover)}|${x.password ?? ""}`;
        const j = jobsRef.current.find((x) => (!only || x.id === only) && needsWork(x, jobKey(x, runThemeKey, runCover)) && !tried.has(attempt(x)));
        if (!j) break;
        const key = jobKey(j, runThemeKey, runCover);
        tried.add(attempt(j));
        runSettings.current.tried.add(j.id);
        setAutoRun((a) => (a === j.id ? null : a)); // picked up by this run: no second run for it
        // a cancelled job goes back to its previous state (a converted file keeps its last result, a
        // failed one its error)
        const restore = { status: j.status, error: j.error, progress: undefined };
        update(j.id, { status: "converting", progress: { page: 0, total: 0, stage: "Loading" }, error: undefined });
        try {
          const bytes = await j.file.arrayBuffer();
          if (cancelRequested.current) { update(j.id, restore); break; } // cancelled while reading
          const result = await convert.current.convert(j.id, j.file.name, bytes, runTheme, { imageMode: runImageMode, password: j.password, pageModes: j.pageModes, cover: runCover }, (p) => update(j.id, { progress: p }));
          update(j.id, { status: "done", result, resultThemeKey: key, progress: undefined, downloaded: false });
          setAnnounce(`${j.file.name} converted.`);
        } catch (e) {
          const err = e as Error & { code?: string };
          if (err.code === "password-required" || err.code === "password-wrong") { update(j.id, { status: "password", error: err.message, progress: undefined }); setAnnounce(`${j.file.name}: ${err.message}`); }
          else if (err.code === "cancelled") update(j.id, restore);
          else { update(j.id, { status: "error", error: err.message || "Conversion failed.", progress: undefined }); setAnnounce(`${j.file.name} could not be converted.`); }
        }
        if (!cancelRequested.current) setRunDone((n) => n + 1);
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  // after a password is entered, convert that file right away
  useEffect(() => { if (autoRun && !busy) { setAutoRun(null); void runQueue(autoRun); } });

  const cancel = () => { cancelRequested.current = true; convert.current.cancel(); };
  const remove = (id: string) => {
    const i = jobs.findIndex((j) => j.id === id);
    const rest = jobs.filter((j) => j.id !== id);
    setJobs(rest);
    // keep a file selected: the next one, else the previous one
    setSelected((s) => (s === id ? (rest[Math.min(i, rest.length - 1)]?.id ?? null) : s));
  };
  const current = (j: Job) => j.status === "done" && !!j.result && j.resultThemeKey === jobKey(j);
  /** ZIP of the up-to-date results (built in a worker by fflate, so the page stays responsive). */
  const downloadAll = async () => {
    const done = jobs.filter(current);
    const files: Record<string, Uint8Array> = {};
    const used = new Set<string>();
    for (const j of done) files[uniqueName(outName(j.file, j.result!.kind), used)] = new Uint8Array(j.result!.output);
    setZipping(true);
    try {
      download(await zipAsync(files), "dark-documents.zip", "application/zip");
      const ids = new Set(done.map((j) => j.id));
      setJobs((js) => js.map((j) => (ids.has(j.id) ? { ...j, downloaded: true } : j)));
    } catch { setNotice("The ZIP file could not be created. Download the files one by one."); }
    finally { setZipping(false); }
  };
  const clearAll = () => {
    if (jobs.some((j) => j.result && !j.downloaded) && !window.confirm("Remove all files? Converted files that were not downloaded will be lost.")) return;
    setJobs([]); setSelected(null); setNotice(null);
  };

  const pendingCount = jobs.filter((j) => needsWork(j, jobKey(j))).length;
  const lockedCount = jobs.filter((j) => j.status === "password").length; // waiting for a password
  const doneCount = jobs.filter(current).length;
  const outdatedCount = jobs.filter((j) => j.status === "done" && !current(j)).length;
  const unsaved = jobs.some((j) => j.result && !j.downloaded);
  const runningJob = jobs.find((j) => j.status === "converting") ?? null;
  // files of this batch: the finished ones, the one converting and those still waiting for it
  const rs = runSettings.current;
  const runWaiting = rs ? jobs.filter((j) => (!rs.only || j.id === rs.only) && !rs.tried.has(j.id) && needsWork(j, jobKey(j, rs.themeKey, rs.cover))).length : 0;
  const runPct = runningJob?.progress?.total ? Math.max(0, Math.round(((runningJob.progress.page - 1) / runningJob.progress.total) * 100)) : 0;

  // leaving the page during a conversion, or with results that were never saved, loses them
  useEffect(() => {
    if (!busy && !unsaved) return;
    const onLeave = (e: BeforeUnloadEvent) => { if (leaving.current) return; e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [busy, unsaved]);
  // progress in the tab title, for when the tab is in the background
  useEffect(() => {
    document.title = runningJob ? `${runPct}% · ${runningJob.file.name} — Dark PDF Converter` : "Dark PDF Converter";
  }, [runningJob?.id, runPct]);
  useEffect(() => { if (render.current) render.current.onRestart = () => setRenderGen((g) => g + 1); });
  const selectedJob = jobs.find((j) => j.id === selected) ?? null;
  if (!render.current && typeof Worker !== "undefined") render.current = new RenderClient();
  const ratio = contrast(hexToRgb(theme.text), hexToRgb(theme.bg));

  return (
    <div className="min-h-dvh flex flex-col">
      <header className="border-b border-white/5 bg-[#111214]/90 backdrop-blur sticky top-0 z-20 pt-[env(safe-area-inset-top)]">
        <div className="mx-auto max-w-7xl px-[max(1rem,env(safe-area-inset-left))] h-14 flex items-center gap-3">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-8" />
          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold leading-tight">Dark PDF Converter</h1>
            <p className="text-xs text-zinc-400 leading-tight truncate">PDF · Scanned PDF · DOCX → Dark Mode</p>
          </div>
          <span className="ml-auto hidden sm:inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 text-emerald-300 text-xs px-2.5 py-1">
            <Icon name="lock" className="size-3.5" /> Files never leave your device
          </span>
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="ml-auto sm:ml-2 p-2 rounded-lg hover:bg-white/5 text-zinc-300" aria-label="Source code on GitHub">
            <Icon name="github" className="size-5" />
          </a>
        </div>
      </header>

      {appUpdate && (
        <div className="bg-amber-300/10 text-amber-200 text-sm" role="status">
          <div className="mx-auto max-w-7xl px-[max(1rem,env(safe-area-inset-left))] py-2 flex items-center gap-3">
            <p className="flex-1">A new version of Dark PDF Converter is ready.</p>
            <button className="btn-ghost text-amber-200 font-medium" disabled={busy} title={busy ? "Available when the conversion has finished" : undefined}
              onClick={() => { if (!unsaved || window.confirm("Reload now? Converted files that were not downloaded will be lost.")) { leaving.current = true; appUpdate.postMessage("skip-waiting"); } }}>
              Update
            </button>
            <button className="btn-icon size-8" onClick={() => setAppUpdate(null)} aria-label="Later"><Icon name="x" className="size-4" /></button>
          </div>
        </div>
      )}

      {/* phone: one column; tablet (md): settings beside the preview; desktop (lg): wider settings column */}
      <main className="mx-auto w-full max-w-7xl px-[max(1rem,env(safe-area-inset-left))] py-4 sm:py-5 grid gap-4 sm:gap-5 md:grid-cols-[minmax(0,320px)_minmax(0,1fr)] lg:grid-cols-[400px_minmax(0,1fr)] flex-1">
        <section className="flex flex-col gap-5 min-w-0">
          <DropZone onFiles={addFiles} compact={jobs.length > 0} />
          {notice && (
            <div role="alert" className="flex items-start gap-2 text-sm text-amber-300 bg-amber-500/10 rounded-lg pl-3 pr-1 py-1">
              <p className="py-1 flex-1">{notice}</p>
              <button onClick={() => setNotice(null)} className="btn-icon size-8 shrink-0" aria-label="Dismiss message"><Icon name="x" className="size-4" /></button>
            </div>
          )}
          <p className="sr-only" role="status" aria-live="polite">{announce}</p>

          {/* the files and the Convert button come right after the drop zone: on a phone they were below
              every setting, a long scroll away from where the files were added */}
          {jobs.length > 0 && (
            <div className="card">
              <div className="flex items-center gap-2 mb-3">
                <h2 className="section-title">Files</h2>
                <span className="text-xs text-zinc-400">{busy && runningJob ? `converting ${runDone + 1} of ${runDone + 1 + runWaiting}` : jobs.length}</span>
                <div className="ml-auto flex items-center gap-1">
                  {doneCount > 1 && (
                    <button onClick={downloadAll} disabled={zipping} className="btn-ghost text-xs disabled:opacity-50" title={outdatedCount ? "Only files converted with the current settings are included" : undefined}>
                      <Icon name="download" className="size-3.5" /> {zipping ? "Zipping…" : `All (ZIP, ${doneCount})`}
                    </button>
                  )}
                  {!busy && <button onClick={clearAll} className="btn-ghost text-xs">Clear</button>}
                </div>
              </div>
              <ul className="flex flex-col gap-2">
                {jobs.map((j) => (
                  <FileRow key={j.id} job={j} active={j.id === selected} outdated={j.status === "done" && j.resultThemeKey !== jobKey(j)}
                    onSelect={() => {
                      setSelected(j.id);
                      // on narrow screens the preview sits below the file list: bring it into view
                      if (!window.matchMedia("(min-width: 768px)").matches) previewRef.current?.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
                    }} onRemove={() => remove(j.id)} onDownloaded={() => update(j.id, { downloaded: true })}
                    onPassword={(pw) => { update(j.id, { password: pw, status: "queued", error: undefined }); setAutoRun(j.id); }} />
                ))}
              </ul>
              {outdatedCount > 0 && !busy && <p className="mt-3 text-xs text-amber-300">{outdatedCount === 1 ? "1 file was" : `${outdatedCount} files were`} converted with other settings. Press Convert to update.</p>}
              <div className="mt-4 flex gap-2">
                {busy ? (
                  <button onClick={cancel} className="btn-secondary flex-1"><Icon name="x" className="size-4" /> Cancel</button>
                ) : (
                  <button onClick={() => runQueue()} disabled={pendingCount === 0} className="btn-primary flex-1">
                    <Icon name="moon" className="size-4" /> {pendingCount > 0 ? `Convert ${pendingCount === 1 ? "" : pendingCount + " files"}`.trim()
                      : lockedCount > 0 ? (lockedCount === 1 ? "Enter the password above" : "Enter the passwords above") : "All converted"}
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="card">
            <div className="flex items-center justify-between mb-3">
              <h2 className="section-title">Theme</h2>
              <span className={`text-xs ${ratio >= 7 ? "text-emerald-300" : ratio >= 4.5 ? "text-zinc-400" : "text-amber-300"}`} title="Text contrast (WCAG)">
                Contrast {ratio.toFixed(1)}:1
              </span>
            </div>
            <div className="grid grid-cols-6 sm:grid-cols-8 md:grid-cols-5 lg:grid-cols-6 gap-2" role="radiogroup" onKeyDown={radioKeys} aria-label="Dark theme">
              {THEMES.map((t) => (
                <button key={t.id} role="radio" aria-checked={themeId === t.id} aria-label={t.name} title={t.note ? `${t.name} — ${t.note}` : t.name} onClick={() => setThemeId(t.id)}
                  className={`swatch ${themeId === t.id ? "ring-2 ring-amber-300" : "ring-1 ring-white/10 hover:ring-white/30"}`} style={{ background: t.bg }}>
                  <span className="text-[13px] font-semibold" style={{ color: t.text }}>Aa</span>
                  <span className="absolute bottom-1 left-1.5 right-1.5 h-1 rounded-full" style={{ background: t.link }} />
                </button>
              ))}
              <button role="radio" aria-checked={themeId === "custom"} onClick={() => setThemeId("custom")} title="Custom colours" aria-label="Custom colours"
                className={`swatch ${themeId === "custom" ? "ring-2 ring-amber-300" : "ring-1 ring-white/10 hover:ring-white/30"}`} style={{ background: custom.bg }}>
                <Icon name="palette" className="size-4" style={{ color: custom.text }} />
              </button>
            </div>
            <p className="mt-2 text-sm text-zinc-300">{themeId === "custom" ? "Custom" : THEMES.find((t) => t.id === themeId)?.name}
              <span className="text-zinc-400">{themeId !== "custom" && THEMES.find((t) => t.id === themeId)?.note ? ` — ${THEMES.find((t) => t.id === themeId)?.note}` : ""}</span>
            </p>
            {themeId === "custom" && (
              <div className="mt-3 grid grid-cols-2 gap-3">
                <label className="field">Background<input type="color" value={custom.bg} onChange={(e) => setCustom({ ...custom, bg: e.target.value.toUpperCase() })} /></label>
                <label className="field">Text<input type="color" value={custom.text} onChange={(e) => setCustom({ ...custom, text: e.target.value.toUpperCase() })} /></label>
              </div>
            )}
          </div>

          <div className="card flex flex-col gap-4">
            <div>
              <h2 className="section-title mb-2.5">Images</h2>
              <div className="seg" role="radiogroup" onKeyDown={radioKeys} aria-label="Image handling">
                <button role="radio" aria-checked={imageMode === "smart"} onClick={() => setImageMode("smart")} className={imageMode === "smart" ? "on" : ""}>Smart</button>
                <button role="radio" aria-checked={imageMode === "keep"} onClick={() => setImageMode("keep")} className={imageMode === "keep" ? "on" : ""}>Keep original</button>
              </div>
              <p className="mt-2 text-xs text-zinc-400 leading-relaxed">
                {imageMode === "smart" ? "Diagrams and white backgrounds inside images turn dark; photos stay as they are." : "Images are left untouched (like Microsoft Word)."}
              </p>
            </div>
            <div>
              <h2 className="section-title mb-2.5">Cover <span className="font-normal text-zinc-400">(PDF)</span></h2>
              <div className="seg !grid-cols-3" role="radiogroup" onKeyDown={radioKeys} aria-label="Cover pages">
                {COVER_MODES.map((c) => (
                  <button key={c.id} role="radio" aria-checked={cover === c.id} onClick={() => setCover(c.id)} className={cover === c.id ? "on" : ""}>{c.label}</button>
                ))}
              </div>
              <p className="mt-2 text-xs text-zinc-400 leading-relaxed">{COVER_MODES.find((c) => c.id === cover)?.hint} You can still choose any page's mode in the preview.</p>
            </div>
          </div>

        </section>

        <section ref={previewRef} className="min-w-0 scroll-mt-16 md:sticky md:top-[4.75rem] md:self-start">
          <Preview job={selectedJob} renderer={render.current} renderGen={renderGen} cover={cover}
            onPageMode={(page, mode, isDefault) => {
              if (!selectedJob) return;
              // choosing what the page would get anyway is no change: no "settings changed" for nothing
              const modes = { ...(selectedJob.pageModes ?? {}) };
              if (isDefault) delete modes[page]; else modes[page] = mode;
              update(selectedJob.id, { pageModes: Object.keys(modes).length ? modes : undefined });
            }}
            onLocked={(id) => setJobs((js) => js.map((j) => (j.id === id && j.status === "queued" && !j.password ? { ...j, status: "password", error: PASSWORD_MESSAGE } : j)))} />
        </section>
      </main>

      <footer className="border-t border-white/5 text-xs text-zinc-400">
        <div className="mx-auto max-w-7xl px-[max(1rem,env(safe-area-inset-left))] pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] flex flex-col sm:flex-row gap-2 sm:items-center">
          <p>Everything runs locally in your browser with WebAssembly. No uploads, no tracking.</p>
          <p className="sm:ml-auto">Free & open source (AGPL-3.0) ·{" "}
            <a className="underline hover:text-zinc-300" href={__COMMIT__ ? `${REPO_URL}/tree/${__COMMIT__}` : REPO_URL} target="_blank" rel="noreferrer">Source code</a> ·{" "}
            <a className="underline hover:text-zinc-300" href={`${import.meta.env.BASE_URL}licenses.txt`} target="_blank" rel="noreferrer">Licences</a></p>
        </div>
      </footer>
    </div>
  );
}

function FileRow({ job, active, outdated, onSelect, onRemove, onPassword, onDownloaded }: {
  job: Job; active: boolean; outdated: boolean; onSelect: () => void; onRemove: () => void; onPassword: (pw: string) => void; onDownloaded: () => void;
}) {
  const [pw, setPw] = useState("");
  const p = job.progress;
  const pct = p && p.total ? Math.max(0, Math.round(((p.page - 1) / p.total) * 100)) : 0;
  return (
    <li className={`rounded-xl px-3 py-2.5 ${active ? "bg-white/[0.06] ring-1 ring-white/10" : "bg-white/[0.02] hover:bg-white/[0.04]"}`}>
      <div className="flex items-center gap-3">
        <button onClick={onSelect} className="flex items-center gap-3 min-w-0 flex-1 text-left" aria-current={active ? "true" : undefined}>
          <span className="sr-only">Preview </span>
          <span className={`shrink-0 grid place-items-center size-9 rounded-lg text-[10px] font-bold ${isDocx(job.file) ? "bg-sky-500/15 text-sky-300" : "bg-rose-500/15 text-rose-300"}`}>
            {isDocx(job.file) ? "DOCX" : "PDF"}
          </span>
          <span className="min-w-0">
            <span className="block text-sm truncate">{job.file.name}</span>
            <span className="block text-xs text-zinc-400">
              {fmtSize(job.file.size)}
              {job.status === "done" && job.result && <> · {job.result.report.pages ? `${job.result.report.pages} ${job.result.report.pages === 1 ? "page" : "pages"} · ` : ""}{(job.result.report.ms / 1000).toFixed(1)}s{outdated ? " · settings changed" : ""}</>}
              {job.status === "queued" && " · ready"}
              {job.status === "converting" && p && ` · ${p.stage}${p.total ? ` ${p.page}/${p.total}` : ""}`}
            </span>
          </span>
        </button>
        {job.status === "done" && job.result && (
          <button onClick={() => { download(job.result!.output, outName(job.file, job.result!.kind), MIME[job.result!.kind]); onDownloaded(); }}
            className={`btn-icon ${outdated ? "text-zinc-400" : "text-amber-300"}`}
            aria-label={`Download ${outName(job.file, job.result.kind)}${outdated ? " (made with the previous settings)" : ""}`}
            title={outdated ? "Download the version made with the previous settings" : "Download"}><Icon name="download" className="size-4.5" /></button>
        )}
        {job.status !== "converting" && <button onClick={onRemove} className="btn-icon text-zinc-400" aria-label={`Remove ${job.file.name}`} title="Remove"><Icon name="x" className="size-4" /></button>}
      </div>
      {job.status === "converting" && (
        <div className="mt-2 h-1.5 rounded-full bg-white/5 overflow-hidden" role="progressbar" aria-label={`Converting ${job.file.name}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-amber-300 transition-all duration-300" style={{ width: `${Math.max(4, pct)}%` }} />
        </div>
      )}
      {job.status === "error" && <p className="mt-2 text-xs text-rose-300">{job.error}</p>}
      {job.result?.report.warnings?.map((w) => <p key={w} className="mt-2 text-xs text-amber-300">{w}</p>)}
      {job.status === "password" && (
        <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (pw) onPassword(pw); }}>
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="PDF password" aria-label={`Password for ${job.file.name}`} className="input flex-1 min-w-0" autoComplete="off" />
          <button className="btn-secondary text-xs" disabled={!pw}>Unlock</button>
        </form>
      )}
      {job.status === "password" && <p className="mt-1 text-xs text-amber-300" role="status">{job.error}</p>}
    </li>
  );
}

function Preview({ job, renderer, renderGen, cover, onPageMode, onLocked }: {
  job: Job | null; renderer: RenderClient | null; renderGen: number; cover: CoverMode;
  onPageMode: (page: number, mode: PageMode, isDefault: boolean) => void; onLocked: (id: string) => void;
}) {
  const [page, setPage] = useState(0);
  const [pageInput, setPageInput] = useState("1");
  const [expanded, setExpanded] = useState(false);
  const [boxW, setBoxW] = useState(0); // preview width, in steps of 160 px (re-render after resizes)
  const [count, setCount] = useState(0);
  const [openedKey, setOpenedKey] = useState(""); // set once the documents are open in the worker
  const [imgs, setImgs] = useState<{ a?: string; b?: string; ratio?: number }>({});
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const keyA = job ? job.id + ":orig" : "";
  const keyB = job?.result?.kind === "pdf" ? job.id + ":dark:" + job.resultThemeKey : "";
  const locked = job?.status === "password";
  const pageMode: PageMode = job?.pageModes?.[page + 1] ?? defaultPageMode(page + 1, count, cover);
  const pageType = job?.result?.report.pageReports?.find((r) => r.page === page + 1)?.type;
  const modesChanged = !!job?.result && !(job.resultThemeKey ?? "").endsWith("|" + cover + "|" + JSON.stringify(job.pageModes ?? {}));

  // a different file: forget the previous file's pages
  useEffect(() => { setPage(0); setCount(0); setImgs({}); }, [job?.id]);
  useEffect(() => { setPageInput(String(page + 1)); }, [page]);
  const goTo = (p: number) => { if (count) setPage(Math.min(count - 1, Math.max(0, p))); };
  // ←/→ and PageUp/PageDown turn pages, unless the keys are meant for a field, the slider or a radio group
  useEffect(() => {
    if (!count) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, button[role], [contenteditable]")) return;
      const d = ({ ArrowLeft: -1, PageUp: -1, ArrowRight: 1, PageDown: 1 } as Record<string, number>)[e.key];
      if (d) { e.preventDefault(); setPage((p) => Math.min(count - 1, Math.max(0, p + d))); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [count]);
  // the rendered width follows the preview width (window resize, phone rotation, expand)
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setBoxW(Math.ceil(el.clientWidth / 160) * 160));
    ro.observe(el);
    return () => ro.disconnect();
  });
  // object URLs are freed when they are replaced or the preview goes away
  useEffect(() => () => { if (imgs.a) URL.revokeObjectURL(imgs.a); if (imgs.b) URL.revokeObjectURL(imgs.b); }, [imgs]);

  // open documents in the preview worker (only the shown file stays open there)
  useEffect(() => {
    let alive = true;
    setErr(null);
    setOpenedKey("");
    if (!renderer) return;
    if (!job || isDocx(job.file) || locked) { renderer.closeAllExcept([]); return; }
    renderer.closeAllExcept(keyB ? [keyA, keyB] : [keyA]);
    (async () => {
      try {
        const { pageCount } = await renderer.open(keyA, () => job.file.arrayBuffer(), job.password);
        if (keyB && job.result) await renderer.open(keyB, job.result.output);
        if (alive) { setCount(pageCount); setOpenedKey(keyA + "|" + keyB); }
      } catch (e) {
        if (!alive) return;
        if ((e as Error).message === "Password required" && !job.password) onLocked(job.id);
        else setErr("This file cannot be previewed.");
      }
    })();
    return () => { alive = false; };
  }, [keyA, keyB, job?.password, locked, renderer, renderGen]);

  // render current page
  useEffect(() => {
    let alive = true;
    if (!job || !renderer || isDocx(job.file) || !count || openedKey !== keyA + "|" + keyB) return;
    setErr(null);
    const width = Math.min(2400, Math.round((boxW || box.current?.clientWidth || 800) * Math.min(2, window.devicePixelRatio || 1)));
    (async () => {
      // pages flipped quickly: only the page the user stops on is rendered (the worker renders in order)
      await new Promise((r) => setTimeout(r, 120));
      if (!alive) return;
      const urls: string[] = [];
      const toUrl = (png: ArrayBuffer) => { const u = URL.createObjectURL(new Blob([png], { type: "image/png" })); urls.push(u); return u; };
      try {
        const a = await renderer.render(keyA, page, width);
        const ua = toUrl(a.png);
        const ub = keyB ? toUrl((await renderer.render(keyB, page, width)).png) : undefined;
        if (alive) setImgs({ a: ua, b: ub, ratio: a.height / a.width });
        else urls.forEach((u) => URL.revokeObjectURL(u));
      } catch {
        urls.forEach((u) => URL.revokeObjectURL(u));
        if (alive) setErr("This page could not be rendered.");
      }
    })();
    return () => { alive = false; };
  }, [openedKey, page, count, renderer, boxW]);

  /** The whole converted PDF in the browser's own viewer (zoom, search, text selection). */
  const openResult = () => {
    if (!job?.result) return;
    const url = URL.createObjectURL(new Blob([job.result.output], { type: "application/pdf" }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  };

  if (!job) {
    return (
      // beside the settings (tablet/desktop) the empty state fills the visible height, so it sits in the middle
      <div className="card min-h-[260px] md:min-h-[calc(100dvh-7.5rem)] grid place-items-center text-center">
        <div className="max-w-sm">
          <Icon name="moon" className="size-10 mx-auto text-amber-300/80" />
          <h2 className="mt-3 text-lg font-semibold">Read documents comfortably at night</h2>
          <p className="mt-2 text-sm text-zinc-400 leading-relaxed">
            Add a PDF or Word file. Text stays selectable, links keep working, photos keep their colours,
            and scanned pages get a clean dark background.
          </p>
        </div>
      </div>
    );
  }
  if (isDocx(job.file)) {
    return (
      <div className="card text-sm text-zinc-300 leading-relaxed">
        <h2 className="section-title mb-2">Word document</h2>
        <p>DOCX files are converted to a <b>dark DOCX</b>: colours change, the layout stays exactly as in Word. Open the result in Microsoft Word, LibreOffice or Google Docs.</p>
        <p className="mt-2 text-zinc-400">Want a dark PDF? In Word choose <i>File → Save as → PDF</i>, then add that PDF here.</p>
        {job.result && <p className="mt-3 text-emerald-300">Done — use the download button next to the file.</p>}
      </div>
    );
  }
  if (locked) {
    return (
      <div className="card text-sm text-zinc-300 leading-relaxed">
        <h2 className="section-title mb-2 flex items-center gap-2"><Icon name="lock" className="size-4 text-amber-300" /> Password-protected PDF</h2>
        <p>Enter the password next to the file to preview and convert it. The password is only used on this device.</p>
      </div>
    );
  }
  return (
    <div className="card p-0 overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-white/5">
        <h2 className="section-title truncate">{job.result ? "Before / After" : "Original"}</h2>
        {count > 0 && (
          <div className="ml-auto flex items-center gap-0.5">
            {job.result?.kind === "pdf" && <button className="btn-icon" onClick={openResult} aria-label="Open the dark PDF in a new tab" title="Open the dark PDF in a new tab"><Icon name="external" className="size-4" /></button>}
            <button className="btn-icon hidden sm:grid" onClick={() => setExpanded((x) => !x)} aria-pressed={expanded} aria-label={expanded ? "Fit page to screen" : "Full width"} title={expanded ? "Fit page to screen" : "Full width"}>
              <Icon name={expanded ? "shrink" : "expand"} className="size-4" />
            </button>
            <button className="btn-icon" disabled={page <= 0} onClick={() => goTo(page - 1)} aria-label="Previous page"><Icon name="chevron-left" className="size-4" /></button>
            <form className="flex items-center gap-1 text-xs text-zinc-400 tabular-nums" onSubmit={(e) => { e.preventDefault(); const n = parseInt(pageInput, 10); if (n) goTo(n - 1); else setPageInput(String(page + 1)); }}>
              <input value={pageInput} onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ""))} onBlur={() => { const n = parseInt(pageInput, 10); if (n) goTo(n - 1); else setPageInput(String(page + 1)); }}
                inputMode="numeric" aria-label={`Page number, 1 to ${count}`} className="input h-8 w-12 px-1 text-center text-xs" />
              <span aria-hidden="true">/ {count}</span>
            </form>
            <button className="btn-icon" disabled={page >= count - 1} onClick={() => goTo(page + 1)} aria-label="Next page"><Icon name="chevron-right" className="size-4" /></button>
          </div>
        )}
      </div>
      {count > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 border-b border-white/5">
          <span className="text-xs text-zinc-400">This page</span>
          <div className="seg !grid-cols-3 min-w-[15rem]" role="radiogroup" onKeyDown={radioKeys} aria-label={`Conversion for page ${page + 1}`}>
            {(["auto", "keep", "invert"] as const).map((m) => (
              <button key={m} role="radio" aria-checked={pageMode === m} onClick={() => onPageMode(page + 1, m, m === defaultPageMode(page + 1, count, cover))} className={pageMode === m ? "on" : ""}
                title={m === "auto" ? "Detect automatically" : m === "keep" ? "Leave this page unchanged (e.g. covers, photos)" : "Force full dark conversion"}>
                {m === "auto" ? "Auto" : m === "keep" ? "Keep" : "Invert"}
              </button>
            ))}
          </div>
          {pageType && <span className="text-xs text-zinc-400">Detected: {pageType}</span>}
          {modesChanged && <span className="text-xs text-amber-300">Press Convert to apply</span>}
        </div>
      )}
      <div ref={box} className="bg-[#0b0c0e] p-3 sm:p-5">
        {err && <p className="text-sm text-rose-300">{err}</p>}
        {!err && imgs.a && (imgs.b ? <Compare before={imgs.a} after={imgs.b} ratio={imgs.ratio ?? 1.4} fit={!expanded} />
          : <img src={imgs.a} alt={`Page ${page + 1}`} className="mx-auto max-w-full rounded shadow-2xl" style={expanded ? undefined : { maxHeight: "var(--fit-h)" }} />)}
        {!err && !imgs.a && <div className="aspect-[3/4] max-h-[70vh] mx-auto rounded bg-white/[0.03] motion-safe:animate-pulse" />}
        {!job.result && imgs.a && <p className="mt-3 text-center text-xs text-zinc-400">Press <b>Convert</b> to see the dark version.</p>}
      </div>
    </div>
  );
}
