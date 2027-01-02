import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { zip } from "fflate";
import { ConvertClient, RenderClient } from "./lib/workers";
import { OcrClient } from "./lib/ocr";
import { largeFileLimit } from "./lib/device";
import { absentPages, isOtherPicture, download, extensionOf, fmtSize, isSupported, kindOf, MIME, newId, OTHER_PICTURE, outName, toPng, type Job } from "./lib/jobs";
import { lookKey, optionsFor, resultKey, usesMemorySaver, useSettings, type Settings } from "./lib/settings";
import { deleteAll, deleteJob, loadJobs, onNews, saveJob, tellTabs } from "./lib/store";
import { DropZone } from "./components/DropZone";
import { FileRow } from "./components/FileRow";
import { Icon } from "./components/Icon";
import { Preview } from "./components/Preview";
import { SettingsPanel } from "./components/SettingsPanel";
import { filesFromDrop } from "./lib/files";
import type { OcrLanguage } from "./lib/ocr";
import type { ConversionReport, ConvertOptions } from "./lib/protocol";

const REPO_URL = "https://github.com/MSSakib03/dark-pdf-converter";
const MAX_BYTES = 300 * 1024 * 1024;
const PASSWORD_MESSAGE = "This PDF is password-protected. Enter the password to convert it.";
/**
 * A job needs (re)conversion when it was never converted or was converted with other settings. A file that
 * failed is tried again when the settings change, or when the user asks for it ("Try again" on the file).
 */
const needsWork = (j: Job, key: string) => j.status === "queued" || (j.status === "error" && j.errorKey !== key) || (j.status === "done" && j.resultKey !== key);

/** "a.pdf", "a.pdf" -> "a.pdf", "a (2).pdf": ZIP entries must have distinct names. */
function uniqueName(name: string, used: Set<string>) {
  let out = name;
  for (let k = 2; used.has(out.toLowerCase()); k++) out = name.replace(/(\.[^.]+)?$/, ` (${k})$1`);
  used.add(out.toLowerCase());
  return out;
}

/** A few messages in full, the rest as a number: a dropped folder can have hundreds. */
const shortList = (all: string[]) => (all.length > 4 ? [...all.slice(0, 3), `${all.length - 3} more files were not added.`] : all).join(" ");

const zipAsync = (files: Record<string, Uint8Array>) =>
  new Promise<Uint8Array>((ok, fail) => zip(files, { level: 0 }, (err, data) => (err ? fail(err) : ok(data))));
const reduceMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
export default function App() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [settings, setSettings, adoptSettings] = useSettings();
  const [newPassword, setNewPassword] = useState(""); // for the dark PDFs; only in memory
  // changes with every new password, so that keys never hold the password; not from 0, since results of an
  // earlier visit are kept with their keys
  const [passwordRev, setPasswordRev] = useState(() => Date.now());
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [announce, setAnnounce] = useState(""); // screen-reader status (finished, failed, needs password)
  const [zipping, setZipping] = useState(false);
  const [merging, setMerging] = useState(false);
  const [undo, setUndo] = useState<{ job: Job; at: number } | null>(null); // the file that was just removed
  const [dragging, setDragging] = useState(false); // files are being dragged over the page
  const [finishedAway, setFinishedAway] = useState(false); // a run ended while the tab was in the background
  const [renderGen, setRenderGen] = useState(0); // bumps when the preview worker restarted after a crash
  const [appUpdate, setAppUpdate] = useState<ServiceWorker | null>(null); // a new version is ready (see main.tsx)
  const [replaced, setReplaced] = useState(false); // the new version was started in another tab: a reload is all it takes
  useEffect(() => {
    const on = (e: Event) => setAppUpdate((e as CustomEvent<ServiceWorker>).detail);
    const swapped = () => { if (leaving.current || !jobsRef.current.length) { leaving.current = true; location.reload(); } else setReplaced(true); };
    window.addEventListener("app-update", on);
    window.addEventListener("app-replaced", swapped);
    return () => { window.removeEventListener("app-update", on); window.removeEventListener("app-replaced", swapped); };
  }, []);
  const convert = useRef<ConvertClient>(null as unknown as ConvertClient);
  const render = useRef<RenderClient | null>(null);
  if (!convert.current) convert.current = new ConvertClient();
  const cancelRequested = useRef(false);
  const leaving = useRef(false); // the user already confirmed leaving (update): no second warning
  const previewRef = useRef<HTMLElement>(null);
  const running = useRef(false);
  const ocr = useRef<OcrClient>(null as unknown as OcrClient);
  if (!ocr.current) ocr.current = new OcrClient();
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const [autoRun, setAutoRun] = useState<string[]>([]); // jobs to convert as soon as possible
  // the running batch: files finished in it and the settings it uses (for "converting 2 of 3")
  const [runDone, setRunDone] = useState(0);
  const runSettings = useRef<{ settings: Settings; passwordRev: number; only?: string[]; tried: Set<string> } | null>(null);

  /** Settings fingerprint of a job: a finished job is outdated when this changes. */
  const jobKey = (j: Job, s = settings, rev = passwordRev) => resultKey(s, j, rev);
  const latest = useRef({ settings, newPassword, passwordRev });
  latest.current = { settings, newPassword, passwordRev };

  const update = (id: string, patch: Partial<Job>) => setJobs((js) => js.map((j) => (j.id === id ? { ...j, ...patch } : j)));

  // ---- files and results kept across reloads ----
  const storeOff = useRef(false); // storage is full or unavailable: stop trying
  const emptied = useRef(0); // how often the storage was emptied or a file taken out of it: what was being written then is gone, too
  const store = (id: string) => {
    if (!latest.current.settings.remember || storeOff.current) return;
    // after the state update that this call follows
    setTimeout(async () => {
      const j = jobsRef.current.find((x) => x.id === id), round = emptied.current;
      if (!j) return;
      try {
        await saveJob(j);
        const now = jobsRef.current.find((x) => x.id === id);
        if (!now) await deleteJob(id); // removed meanwhile
        else if (now.result && now.result === j.result && !j.password && round === emptied.current) update(id, { stored: true });
      } catch {
        if (storeOff.current) return;
        storeOff.current = true;
        setNotice("There is not enough browser storage to keep the files after a refresh. Converting still works; download the results before you leave.");
      }
    });
  };
  const loaded = useRef(false);
  const listLoaded = useRef<Promise<void> | null>(null); // files that are opened with the app wait for the stored list
  useEffect(() => {
    if (loaded.current || !latest.current.settings.remember) return;
    loaded.current = true;
    listLoaded.current = loadJobs().then((old) => {
      if (!old.length) return;
      setJobs((js) => [...old.filter((o) => !js.some((j) => j.id === o.id)), ...js]);
      // a file that made the browser give up while it was being opened is not opened again by itself
      let trouble: string | null = null;
      try { trouble = sessionStorage.getItem("opening"); sessionStorage.removeItem("opening"); } catch { /* no storage */ }
      setSelected((s) => s ?? old.find((o) => o.id !== trouble)?.id ?? null);
    }).catch(() => { /* private window or no storage */ });
  }, []);
  // a page that is left or reloaded did not make the browser give up (see above)
  useEffect(() => {
    const on = () => { try { sessionStorage.removeItem("opening"); } catch { /* no storage */ } };
    window.addEventListener("pagehide", on);
    return () => window.removeEventListener("pagehide", on);
  }, []);
  // the list is shared with other tabs of the app
  useEffect(() => onNews((news) => {
    if ("remember" in news) {
      adoptSettings({ remember: news.remember });
      latest.current.settings = { ...latest.current.settings, remember: news.remember };
      if (news.remember) for (const j of jobsRef.current) store(j.id);
    }
    if ("removed" in news || "cleared" in news || !news.remember) emptied.current++;
    if ("removed" in news || "cleared" in news || !news.remember) setJobs((js) => js.map((j) => (!("removed" in news) || j.id === news.removed ? { ...j, stored: false } : j)));
  }), []);
  const setSetting = (patch: Partial<Settings>) => {
    const switched = patch.remember !== undefined && patch.remember !== latest.current.settings.remember;
    setSettings(patch);
    if (switched) tellTabs({ remember: patch.remember! });
    if (patch.remember === false) { emptied.current++; void deleteAll().catch(() => {}); setJobs((js) => js.map((j) => ({ ...j, stored: false }))); }
    if (switched && patch.remember) { latest.current.settings = { ...latest.current.settings, remember: true }; for (const j of jobsRef.current) store(j.id); }
  };

  /** opened: files that were opened with the app or shared with it: the first one is shown, also when it is in the list already. */
  const addFiles = useCallback(async (given: File[], opened = false) => {
    if (!given.length) return; // e.g. a drop of text or of an empty folder
    if (opened) await listLoaded.current;
    const accepted: Job[] = [];
    const rejected: string[] = [];
    // pictures the engine cannot read (WebP, AVIF, GIF, BMP, HEIC) are decoded by the browser, if it can
    const files: File[] = [];
    for (const f of given) {
      if (!OTHER_PICTURE.test(f.name) && !(await isOtherPicture(f))) { files.push(f); continue; }
      try { files.push(await toPng(f)); }
      catch { rejected.push(`${f.name}: this browser cannot open this kind of picture${/\.hei[cf]$/i.test(f.name) ? " (HEIC opens in Safari; elsewhere, save it as JPG first)" : ""}.`); }
    }
    const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
    for (const f of files) {
      if (jobsRef.current.some((j) => same(j.file, f)) || accepted.some((j) => same(j.file, f))) { rejected.push(`${f.name} is already in the list.`); continue; }
      if (!isSupported(f.name)) { rejected.push(`${f.name}: this file type is not supported.`); continue; }
      if (f.size > MAX_BYTES) { rejected.push(`${f.name}: larger than ${fmtSize(MAX_BYTES)}.`); continue; }
      accepted.push({ id: newId(), file: f, status: "queued" });
    }
    setNotice(rejected.length ? shortList(rejected) : null);
    if (accepted.length) {
      convert.current.warmUp();
      setJobs((js) => [...js, ...accepted]);
      setSelected((s) => (opened ? accepted[0].id : s ?? accepted[0].id));
      for (const j of accepted) store(j.id);
    } else if (opened) { const there = jobsRef.current.find((j) => files.some((f) => same(j.file, f))); if (there) setSelected(there.id); }
  }, []);

  const addDropped = useCallback((dt: DataTransfer) => {
    const some = [...dt.items].some((i) => i.kind === "file"); // asked now: the list is empty after the event
    void filesFromDrop(dt).then((files) => { if (files.length) void addFiles(files); else if (some) setNotice("There are no files in this folder that can be converted."); });
  }, [addFiles]);

  // Files dropped anywhere on the page are added (instead of the browser opening them and leaving the app).
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    // dragover repeats while the files are over the page: the hint goes away shortly after the last one
    let hide = 0;
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); e.dataTransfer!.dropEffect = "copy";
      setDragging(true); clearTimeout(hide); hide = window.setTimeout(() => setDragging(false), 600); // some browsers repeat it only every 350 ms
    };
    const onDrop = (e: DragEvent) => {
      clearTimeout(hide); setDragging(false);
      if (!hasFiles(e) || e.defaultPrevented) return; // the drop zone handles its own drops
      e.preventDefault();
      addDropped(e.dataTransfer!);
    };
    const onLeave = (e: DragEvent) => { if (!e.relatedTarget) { clearTimeout(hide); setDragging(false); } }; // out of the window
    // Ctrl+V / Cmd+V with copied files (e.g. from the file manager)
    const onPaste = (e: ClipboardEvent) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    return () => { clearTimeout(hide); window.removeEventListener("dragover", onOver); window.removeEventListener("dragleave", onLeave); window.removeEventListener("drop", onDrop); window.removeEventListener("paste", onPaste); };
  }, [addFiles, addDropped]);

  // installed app opened with "Open with → Dark PDF" (manifest file_handlers)
  useEffect(() => {
    // files sent from the share menu of a phone: the service worker left them in a cache of this device
    if (new URLSearchParams(location.search).has("shared") && "caches" in window) {
      history.replaceState(null, "", location.pathname);
      void (async () => {
        try {
          const cache = await caches.open("darkpdf-shared"), files: File[] = [];
          for (const key of await cache.keys()) {
            const res = await cache.match(key);
            if (!res) continue;
            const name = decodeURIComponent(res.headers.get("X-Name") ?? "shared"), type = res.headers.get("Content-Type") ?? "", ext = isSupported(name) ? "" : extensionOf(type); // some apps share files without one
            files.push(new File([await res.blob()], name + ext, { type }));
          }
          await caches.delete("darkpdf-shared");
          void addFiles(files, true);
        } catch { /* nothing shared */ }
      })();
    }
    const lq = (window as unknown as { launchQueue?: { setConsumer: (f: (p: { files?: { getFile: () => Promise<File> }[] }) => void) => void } }).launchQueue;
    lq?.setConsumer(async (params) => { if (params.files?.length) addFiles(await Promise.all(params.files.map((h) => h.getFile())), true); });
  }, [addFiles]);

  /** Adds searchable text to the scanned pages; without it the converted file is still good. */
  const recognise = async (j: Job, output: ArrayBuffer, report: ConversionReport, options: ConvertOptions, language: OcrLanguage) => {
    const pages = report.unsearchable!, t0 = Date.now(), images = new RenderClient(), key = "ocr:" + j.id;
    try {
      const { pageCount } = await images.open(key, () => j.file.arrayBuffer(), j.password);
      if (cancelRequested.current) throw Object.assign(new Error("Conversion cancelled."), { code: "cancelled" }); // pressed while the file was opened
      if (!pageCount) return output;
      // about 300 dpi for A4, enough for small print
      const layers = await ocr.current.run(pages, language, async (p) => (await images.open(key, () => j.file.arrayBuffer(), j.password), await images.render(key, p - 1, 2400, j.pageEdits?.[p]?.rotate)).png,
        (done) => update(j.id, { progress: { page: done + 1 > pages.length ? pages.length : done + 1, total: pages.length, stage: "Reading text on page" } }));
      report.ocrFailed = ocr.current.failed > 0;
      if (ocr.current.failed) report.warnings.push(`${ocr.current.failed} of ${pages.length} scanned pages could not be read, so they are not searchable.`);
      if (!layers.length) { if (!ocr.current.failed) report.warnings.push("No readable text was found on the scanned pages."); return output; }
      // the converted file has no removed pages: later pages have moved up
      const removed = absentPages(j.pageEdits, report);
      const placed = layers.map((l) => ({ ...l, page: l.page - removed.filter((n) => n < l.page).length }));
      return await convert.current.addText(j.id, output.slice(0), placed, options);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "cancelled") throw e;
      report.ocrFailed = true;
      report.warnings.push(`The scanned pages are not searchable. ${err.message}`);
      return output;
    } finally { images.dispose(); report.ms += Date.now() - t0; }
  };

  /**
   * Converts every job that needs it, one at a time. Settings are fixed when the run starts;
   * files added (or unlocked) during the run are picked up, removed files are skipped.
   */
  const runQueue = async (only?: string[]) => {
    if (running.current) return;
    const { settings: runSettingsNow, newPassword: runPassword, passwordRev: runRev } = latest.current;
    const problem = runSettingsNow.passwordMode !== "new" ? null : !runPassword ? "Enter the password for the dark PDF first, or choose None."
      : runPassword.includes(",") ? "The password for the dark PDF cannot contain a comma." : null;
    const blocked = (x: Job) => !!problem && kindOf(x.file) === "pdf"; // never saved without the password that was asked for
    if (jobsRef.current.some((x) => (!only || only.includes(x.id)) && blocked(x) && needsWork(x, jobKey(x, runSettingsNow, runRev)))) { setNotice(problem); return; }
    running.current = true;
    startedAt.current = Date.now();
    setBusy(true);
    cancelRequested.current = false;
    const tried = new Set<string>();
    runSettings.current = { settings: runSettingsNow, passwordRev: runRev, only, tried: new Set() };
    setRunDone(0);
    try {
      while (!cancelRequested.current) {
        // a job is tried once per run and settings (a newly entered password counts as new settings)
        const attempt = (x: Job) => `${x.id}|${jobKey(x, runSettingsNow, runRev)}|${x.password ?? ""}`;
        const j = jobsRef.current.find((x) => (!only || only.includes(x.id)) && !blocked(x) && needsWork(x, jobKey(x, runSettingsNow, runRev)) && !tried.has(attempt(x)));
        if (!j) break;
        const key = jobKey(j, runSettingsNow, runRev);
        tried.add(attempt(j));
        runSettings.current.tried.add(j.id);
        setAutoRun((a) => (a.includes(j.id) ? a.filter((id) => id !== j.id) : a)); // picked up by this run: no second run for it
        // a cancelled job goes back to its previous state (a converted file keeps its last result, a
        // failed one its error)
        const restore = { status: j.status, error: j.error, progress: undefined };
        update(j.id, { status: "converting", progress: { page: 0, total: 0, stage: "Loading" }, error: undefined });
        try {
          const bytes = await j.file.arrayBuffer();
          if (cancelRequested.current) { update(j.id, restore); break; } // cancelled while reading
          const options = optionsFor(runSettingsNow, j, runPassword);
          const { kind, output, report } = await convert.current.convert(j.id, bytes, options, (p) => update(j.id, { progress: p }));
          const data = runSettingsNow.ocr !== "off" && report.unsearchable?.length && !cancelRequested.current ? await recognise(j, output, report, options, runSettingsNow.ocr) : output;
          if (cancelRequested.current) { update(j.id, restore); break; }
          update(j.id, { status: "done", result: { kind, output: new Blob([data]), report }, resultKey: key, resultAt: Date.now(), progress: undefined, downloaded: false, stored: false });
          store(j.id);
          setAnnounce(`${j.file.name} converted.`);
        } catch (e) {
          const err = e as Error & { code?: string };
          if (err.code === "password-required" || err.code === "password-wrong") { update(j.id, { status: "password", error: err.message, progress: undefined }); setAnnounce(`${j.file.name}: ${err.message}`); }
          else if (err.code === "cancelled") update(j.id, restore);
          else { update(j.id, { status: "error", error: err.message || "Conversion failed.", errorKey: key, progress: undefined }); setAnnounce(`${j.file.name} could not be converted.`); }
        }
        if (!cancelRequested.current) setRunDone((n) => n + 1);
      }
    } finally {
      running.current = false;
      setBusy(false);
      if (document.hidden && !cancelRequested.current) setFinishedAway(true);
    }
  };

  // after a password is entered, convert that file right away
  useEffect(() => { if (autoRun.length && !busy && !merging) { setAutoRun([]); void runQueue(autoRun); } });

  const unlock = (id: string, password: string) => { update(id, { password, status: "queued", error: undefined }); setAutoRun((a) => [...a, id]); };

  const startedAt = useRef(0), cancelledAt = useRef(0);
  const cancel = () => {
    if (Date.now() - startedAt.current < 500) return; // the second click of a double click on Convert, which was in this place
    setAutoRun([]);
    cancelledAt.current = Date.now();
    cancelRequested.current = true; ocr.current.cancel(); convert.current.cancel();
  };
  const remove = (id: string) => {
    const i = jobs.findIndex((j) => j.id === id);
    const rest = jobs.filter((j) => j.id !== id);
    setJobs((js) => js.filter((j) => j.id !== id));
    setUndo({ job: { ...jobs[i], stored: false }, at: i });
    void deleteJob(id).catch(() => {}); tellTabs({ removed: id });
    // keep a file selected: the next one, else the previous one
    setSelected((s) => (s === id ? (rest[Math.min(i, rest.length - 1)]?.id ?? null) : s));
  };
  // a click on the wrong cross costs nothing: the file, its result and its page choices come back
  useEffect(() => { if (!undo) return; const t = setTimeout(() => setUndo(null), 10_000); return () => clearTimeout(t); }, [undo]);
  const putBack = () => {
    if (!undo) return;
    const { job, at } = undo;
    setUndo(null);
    // added again by hand meanwhile: not twice
    if (!jobs.some((j) => j.file.name === job.file.name && j.file.size === job.file.size && j.file.lastModified === job.file.lastModified)) { setJobs((js) => [...js.slice(0, at), job, ...js.slice(at)]); setSelected(job.id); store(job.id); }
  };
  const current = (j: Job) => j.status === "done" && !!j.result && j.resultKey === jobKey(j);
  const downloadOne = (j: Job) => {
    if (!j.result) return;
    download(j.result.output, outName(j.file, j.result.kind, j.result.report.light), MIME[j.result.kind]);
    update(j.id, { downloaded: true }); store(j.id);
  };
  /** What the files are, for the name of a file made of them. */
  const tone = (list: Job[]) => { const light = list.filter((j) => j.result?.report.light).length; return !light ? "dark" : light === list.length ? "light" : "converted"; };
  /** ZIP of the up-to-date results (built in a worker by fflate, so the page stays responsive). */
  const downloadAll = async () => {
    const done = jobs.filter(current);
    const files: Record<string, Blob> = {};
    const used = new Set<string>();
    for (const j of done) files[uniqueName(outName(j.file, j.result!.kind, j.result!.report.light), used)] = j.result!.output;
    setZipping(true);
    try {
      const data: Record<string, Uint8Array> = {};
      for (const [name, blob] of Object.entries(files)) data[name] = new Uint8Array(await blob.arrayBuffer());
      download(await zipAsync(data), `${tone(done)}-documents.zip`, "application/zip");
      const ids = new Set(done.map((j) => j.id));
      setJobs((js) => js.map((j) => (ids.has(j.id) ? { ...j, downloaded: true } : j)));
      for (const id of ids) store(id);
    } catch { setNotice("The ZIP file could not be created. Download the files one by one."); }
    finally { setZipping(false); }
  };
  const clearAll = () => {
    if (jobs.some((j) => j.result && !j.downloaded) && !window.confirm("Remove all files? Converted files that were not downloaded will be lost.")) return;
    setJobs([]); setSelected(null); setNotice(null); setUndo(null);
    void deleteAll().catch(() => {}); tellTabs({ cleared: true });
  };

  const pendingCount = jobs.filter((j) => needsWork(j, jobKey(j))).length;
  const lockedCount = jobs.filter((j) => j.status === "password").length; // waiting for a password
  const doneCount = jobs.filter(current).length;
  const mergeable = (j: Job) => current(j) && /^(pdf|png|jpg)$/.test(j.result!.kind);
  const mergeCount = jobs.filter(mergeable).length;
  /** The converted PDFs and pictures as one PDF, in the order of the list. */
  const mergeAll = async () => {
    if (running.current) return;
    const wanted = settings.passwordMode === "new" ? newPassword : undefined;
    if (wanted === "" || wanted?.includes(",")) { setNotice(wanted ? "The password for the dark PDF cannot contain a comma." : "Enter the password for the dark PDF first, or choose None."); return; }
    const list = jobs.filter(mergeable), passwords = new Set<string>();
    running.current = true; // the converter does one thing at a time
    cancelRequested.current = false;
    setMerging(true); setNotice(null);
    try {
      const parts = await Promise.all(list.map(async (j) => ({ bytes: await j.result!.output.arrayBuffer(), kind: j.result!.kind as "pdf" | "png" | "jpg", name: j.file.name, password: optionsFor(settings, j, newPassword).outputPassword })));
      if (cancelRequested.current) return;
      for (const p of parts) if (p.password) passwords.add(p.password);
      // one password for all protected files: the merged PDF gets it, too
      const out = await convert.current.merge(`merge-${Date.now()}`, parts, { compress: settings.compress, outputPassword: wanted ?? (passwords.size === 1 ? [...passwords][0] : undefined) }, () => {});
      if (cancelRequested.current) return;
      download(new Uint8Array(out), `merged-${tone(list)}.pdf`, "application/pdf");
      const skipped = doneCount - list.length;
      const notes = [skipped ? `${skipped} converted ${skipped === 1 ? "file is" : "files are"} not in the merged PDF: only PDFs and pictures can be merged.` : "",
        passwords.size > 1 ? "The files have different passwords, so the merged PDF has none." : ""].filter(Boolean);
      setNotice(notes.length ? notes.join(" ") : null);
    } catch (e) { if ((e as { code?: string }).code !== "cancelled") setNotice((e as Error).message || "The files could not be merged."); }
    finally { running.current = false; setMerging(false); }
  };
  const outdatedCount = jobs.filter((j) => j.status === "done" && !current(j)).length;
  const unsaved = jobs.some((j) => j.result && !j.downloaded && !j.stored); // lost when the page is left
  const runningJob = jobs.find((j) => j.status === "converting") ?? null;
  // files of this batch: the finished ones, the one converting and those still waiting for it
  const rs = runSettings.current;
  const runWaiting = rs ? jobs.filter((j) => (!rs.only || rs.only.includes(j.id)) && !rs.tried.has(j.id) && needsWork(j, jobKey(j, rs.settings, rs.passwordRev))).length : 0;
  const runPct = runningJob?.progress?.total ? Math.max(0, Math.round(((runningJob.progress.page - 1) / runningJob.progress.total) * 100)) : 0;

  // leaving the page during a conversion, or with results that were never saved, loses them
  useEffect(() => {
    if (!busy && !merging && !unsaved) return;
    const onLeave = (e: BeforeUnloadEvent) => { if (leaving.current) return; e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [busy, merging, unsaved]);
  // progress in the tab title, for when the tab is in the background
  useEffect(() => {
    document.title = runningJob ? `${runPct}% · ${runningJob.file.name} — Dark PDF Converter` : finishedAway ? "✓ Finished — Dark PDF Converter" : "Dark PDF Converter";
  }, [runningJob?.id, runPct, finishedAway]);
  useEffect(() => {
    const seen = () => { if (!document.hidden) setFinishedAway(false); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  useEffect(() => { if (render.current) render.current.onRestart = () => setRenderGen((g) => g + 1); });
  const selectedJob = jobs.find((j) => j.id === selected) ?? null;
  if (!render.current && typeof Worker !== "undefined") render.current = new RenderClient();
  const options = useMemo(() => (selectedJob ? optionsFor(settings, selectedJob, newPassword) : null), [settings, selectedJob, newPassword]);

  // the one thing to do next: convert, cancel, or save what is converted
  const press = (act: () => void) => () => { if (Date.now() - cancelledAt.current >= 500) act(); }; // not the second click of a double click on Cancel, which was in this place
  const mainAction = busy || merging ? (
    <button onClick={cancel} className="btn-secondary flex-1"><Icon name="x" className="size-4" /> Cancel</button>
  ) : pendingCount === 0 && doneCount > 0 ? (
    // nothing is left to convert: the next step is to save it (a file that waits for its password does not hold up the others)
    <button onClick={press(() => (doneCount === 1 ? downloadOne(jobs.find(current)!) : void downloadAll()))} disabled={zipping} className="btn-primary flex-1">
      <Icon name="download" className="size-4" /> {zipping ? "Zipping…" : doneCount === 1 ? "Download" : `Download all (ZIP, ${doneCount})`}
    </button>
  ) : pendingCount === 0 && lockedCount > 0 ? (
    <button onClick={press(() => document.getElementById(`pw-${jobs.find((j) => j.status === "password")!.id}`)?.focus())} className="btn-secondary flex-1"><Icon name="lock" className="size-4" /> {lockedCount === 1 ? "Enter the password" : "Enter the passwords"}</button>
  ) : (
    <button onClick={press(() => void runQueue())} disabled={pendingCount === 0} className="btn-primary flex-1">
      <Icon name="moon" className="size-4" /> {pendingCount > 0 ? `Convert ${pendingCount === 1 ? "" : pendingCount + " files"}`.trim() : "Nothing to convert"}
    </button>
  );
  const runP = runningJob?.progress;
  const runLine = runningJob && <>
    <span className="truncate text-zinc-200">{runningJob.file.name}</span>
    <span className="ml-auto shrink-0 tabular-nums">{runP ? `${runP.stage}${runP.total ? ` ${runP.page}/${runP.total}` : ""}` : ""}{runWaiting > 0 ? ` · ${runWaiting} waiting` : ""}</span>
  </>;
  const outdatedNote = `${outdatedCount === 1 ? "1 file was" : `${outdatedCount} files were`} converted with other settings. Press Convert to update.`;
  const lockedNote = `${lockedCount === 1 ? "1 file is" : `${lockedCount} files are`} waiting for a password.`;
  const note = outdatedCount > 0 ? outdatedNote : lockedCount > 0 && doneCount > 0 ? lockedNote : null;
  const credits = <>
    Everything runs in your browser with WebAssembly. No uploads, no tracking. Free and open source (AGPL-3.0) ·{" "}
    <a className="underline hover:text-zinc-300" href={__COMMIT__ ? `${REPO_URL}/tree/${__COMMIT__}` : REPO_URL} target="_blank" rel="noreferrer">Source code</a> ·{" "}
    <a className="underline hover:text-zinc-300" href={`${import.meta.env.BASE_URL}licenses.txt`} target="_blank" rel="noreferrer">Licences</a>
  </>;

  return (
    <div className="min-h-dvh md:h-dvh md:overflow-hidden flex flex-col">
      <header className="border-b border-line bg-desk/90 backdrop-blur sticky top-0 z-20 pt-[env(safe-area-inset-top)]">
        <div className="mx-auto max-w-[96rem] px-[max(1rem,env(safe-area-inset-left))] h-14 flex items-center gap-3">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-7" />
          <h1 className="font-display text-[19px] leading-none tracking-[-0.01em] whitespace-nowrap">Dark PDF <span className="text-zinc-400">Converter</span></h1>
          <p className="hidden lg:block pl-3 ml-1 border-l border-line text-[13px] text-zinc-400 truncate">Documents in dark mode, with the text still text</p>
          <p className="ml-auto hidden sm:flex items-center gap-1.5 text-[13px] text-zinc-400 whitespace-nowrap">
            <Icon name="lock" className="size-3.5 text-emerald-300" /> Files never leave your device
          </p>
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="btn-icon ml-auto sm:ml-1" aria-label="Source code on GitHub" title="Source code on GitHub">
            <Icon name="github" className="size-5" />
          </a>
        </div>
      </header>

      {(appUpdate || replaced) && (
        <div className="bg-amber-300/10 text-amber-200 text-sm" role="status">
          <div className="mx-auto max-w-[96rem] px-[max(1rem,env(safe-area-inset-left))] py-2 flex items-center gap-3">
            <p className="flex-1">A new version of Dark PDF Converter is ready.</p>
            <button className="btn-ghost text-amber-200 font-medium" disabled={busy || merging} title={busy || merging ? "Available when the conversion has finished" : undefined}
              onClick={() => { if (!unsaved || window.confirm("Reload now? Converted files that were not downloaded will be lost.")) { leaving.current = true; if (replaced || !appUpdate) location.reload(); else appUpdate.postMessage("skip-waiting"); } }}>
              Update
            </button>
            <button className="btn-icon size-8" onClick={() => { setAppUpdate(null); setReplaced(false); }} aria-label="Later"><Icon name="x" className="size-4" /></button>
          </div>
        </div>
      )}

      {/* phone: one column that scrolls — files, preview, settings. From tablets up the page does not scroll:
          the side panel and the preview scroll on their own, and the next step stays pinned under the panel */}
      <main className="mx-auto w-full max-w-[96rem] px-[max(1rem,env(safe-area-inset-left))] py-4 flex flex-col gap-4 flex-1 md:min-h-0 md:grid md:grid-rows-1 md:grid-cols-[minmax(0,320px)_minmax(0,1fr)] lg:grid-cols-[352px_minmax(0,1fr)]">
        <div className="contents md:flex md:flex-col md:gap-3 md:min-h-0">
          <div className="contents md:flex md:flex-col md:gap-4 md:flex-1 md:min-h-0 md:overflow-y-auto md:overscroll-contain side-scroll">
            <section className="max-md:order-1 flex flex-col gap-4 min-w-0" aria-label="Files">
              <DropZone onFiles={addFiles} onDropped={addDropped} compact={jobs.length > 0} />
              {notice && (
                <div role="alert" className="flex items-start gap-2 text-[13px] text-amber-200 bg-amber-300/[0.08] ring-1 ring-amber-300/20 rounded-lg pl-3 pr-1 py-1">
                  <p className="py-1 flex-1">{notice}</p>
                  <button onClick={() => setNotice(null)} className="btn-icon size-8 shrink-0" aria-label="Dismiss message"><Icon name="x" className="size-4" /></button>
                </div>
              )}
              {undo && (
                <div role="status" className="flex items-center gap-2 text-[13px] text-zinc-300 bg-panel ring-1 ring-line rounded-lg pl-3 pr-1 py-1">
                  <p className="flex-1 min-w-0 truncate">Removed <span className="text-zinc-100">{undo.job.file.name}</span></p>
                  <button onClick={putBack} className="btn-ghost text-amber-300 font-medium">Undo</button>
                </div>
              )}
              <p className="sr-only" role="status" aria-live="polite">{announce}</p>
    
              {/* the files and the Convert button come right after the drop zone: on a phone they were below
                  every setting, a long scroll away from where the files were added */}
              {jobs.length > 0 && (
                <div className="card !p-0 overflow-hidden">
                  <div className="flex items-center gap-2 pl-4 sm:pl-5 pr-2 h-12 border-b border-line">
                    <h2 className="section-title">Files</h2>
                    <span className="text-xs text-zinc-400 tabular-nums">{busy && runningJob ? `converting ${runDone + 1} of ${runDone + 1 + runWaiting}` : jobs.length}</span>
                    <div className="ml-auto flex items-center">
                      {doneCount > 1 && (pendingCount > 0 || busy) && (
                        <button onClick={downloadAll} disabled={zipping} className="btn-ghost text-xs disabled:opacity-50" title={outdatedCount ? "Only files converted with the current settings are included" : undefined}>
                          <Icon name="download" className="size-3.5" /> {zipping ? "Zipping…" : `All (ZIP, ${doneCount})`}
                        </button>
                      )}
                      {mergeCount > 1 && !busy && (
                        <button onClick={mergeAll} disabled={merging} className="btn-ghost text-xs disabled:opacity-50" title="One PDF from the converted PDFs and pictures, in this order">
                          <Icon name="merge" className="size-3.5" /> {merging ? "Merging…" : `Merge (${mergeCount})`}
                        </button>
                      )}
                      {!busy && !merging && <button onClick={clearAll} className="btn-ghost text-xs">Clear</button>}
                    </div>
                  </div>
                  {/* a long list scrolls by itself, so that the Convert button stays near */}
                  <ul className={`flex flex-col gap-0.5 p-2 ${jobs.length > 6 ? "max-h-[24rem] overflow-y-auto overscroll-contain" : ""}`}>
                    {jobs.map((j) => (
                      <FileRow key={j.id} job={j} active={j.id === selected} outdated={!!j.result && !current(j)} large={j.file.size > largeFileLimit()} saver={kindOf(j.file) === "pdf" && usesMemorySaver(settings, j)}
                        onSelect={() => {
                          setSelected(j.id);
                          // on narrow screens the preview sits below the file list: bring it into view
                          if (!window.matchMedia("(min-width: 768px)").matches) previewRef.current?.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
                        }} onRemove={() => remove(j.id)} onDownloaded={() => { update(j.id, { downloaded: true }); store(j.id); }}
                        onRetry={() => { update(j.id, { status: "queued", error: undefined, errorKey: undefined }); setAutoRun((a) => [...a, j.id]); }}
                        onPassword={(pw) => unlock(j.id, pw)} />
                    ))}
                  </ul>
                </div>
              )}
    
            </section>
            <section className="max-md:order-3 flex flex-col gap-4 min-w-0" aria-label="Settings">
              <SettingsPanel settings={settings} set={setSetting} password={newPassword} onPassword={(v) => { setNewPassword(v); setPasswordRev((n) => n + 1); }} />
            </section>
            <p className="hidden md:block px-1 pb-1 text-[11px] leading-relaxed text-zinc-500">{credits}</p>
          </div>
          {jobs.length > 0 && (
            <div className="hidden md:block card !p-3">
              {busy && runningJob ? <p className="mb-2.5 flex items-baseline gap-2 text-xs text-zinc-400" aria-hidden="true">{runLine}</p>
                : note ? <p className="mb-2.5 text-xs text-amber-300">{note}</p> : null}
              <div className="flex gap-2">{mainAction}</div>
            </div>
          )}
        </div>
        <section ref={previewRef} aria-label="Preview" className="max-md:order-2 min-w-0 scroll-mt-16 md:min-h-0 md:overflow-y-auto md:rounded-xl">
          <Preview job={selectedJob} renderer={render.current} renderGen={renderGen} cover={settings.cover} options={options}
            look={selectedJob ? lookKey(settings, selectedJob) : ""} current={!!selectedJob && current(selectedJob)}
            paused={selectedJob?.status === "converting" && kindOf(selectedJob.file) === "pdf" && usesMemorySaver(settings, selectedJob)}
            onPageModes={(pageModes) => { if (selectedJob) { update(selectedJob.id, { pageModes }); store(selectedJob.id); } }}
            onPageEdits={(pageEdits) => { if (selectedJob) { update(selectedJob.id, { pageEdits }); store(selectedJob.id); } }}
            onPassword={(pw) => { if (selectedJob) unlock(selectedJob.id, pw); }}
            onLocked={(id) => setJobs((js) => js.map((j) => (j.id === id && j.status === "queued" && !j.password ? { ...j, status: "password", error: PASSWORD_MESSAGE } : j)))} />
        </section>
      </main>

      {/* phones: the next step is always in reach of the thumb, wherever the page is scrolled to */}
      {jobs.length > 0 && (
        <div className="md:hidden fixed inset-x-0 bottom-0 z-30 border-t border-line bg-desk/95 backdrop-blur px-[max(1rem,env(safe-area-inset-left))] pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          {busy && runningJob ? <p className="mb-2 flex items-baseline gap-2 text-xs text-zinc-400" aria-hidden="true">{runLine}</p>
            : note ? <p className="mb-2 text-xs text-amber-300">{note}</p> : null}
          <div className="flex gap-2">{mainAction}</div>
        </div>
      )}

      {dragging && (
        <div className="fixed inset-0 z-40 pointer-events-none grid place-items-center bg-black/60 p-4" aria-hidden="true">
          <div className="rounded-xl border border-dashed border-amber-300 bg-panel px-10 py-7 text-center shadow-2xl">
            <Icon name="upload" className="size-7 mx-auto text-amber-300" />
            <p className="mt-3 font-display text-xl">Drop the files to add them</p>
          </div>
        </div>
      )}

      <footer className={`md:hidden border-t border-line text-xs leading-relaxed text-zinc-500 px-[max(1rem,env(safe-area-inset-left))] pt-4 ${jobs.length > 0 ? "pb-[calc(8.5rem+env(safe-area-inset-bottom))]" : "pb-[max(1rem,env(safe-area-inset-bottom))]"}`}>
        <p>{credits}</p>
      </footer>
    </div>
  );
}
