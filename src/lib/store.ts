// The file list and the results, kept in this browser (IndexedDB) so that they survive a reload.
// Passwords are never stored, and neither are results of password-protected files.
import type { Job, ConvertResult } from "./jobs";
import type { PageEdits, PageMode } from "./protocol";

const DB = "dark-pdf", STORE = "jobs", MAX_AGE = 7 * 24 * 3600 * 1000;
interface Row { id: string; time: number; file: Blob; name: string; type: string; lastModified: number; pageModes?: Record<number, PageMode>; pageEdits?: PageEdits; result?: ConvertResult; resultKey?: string; resultAt?: number; downloaded?: boolean }

let opening: Promise<IDBDatabase> | null = null;
const open = () => (opening ??= new Promise<IDBDatabase>((ok, fail) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "id" });
  r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); opening = null; }; ok(r.result); };
  r.onerror = () => { opening = null; fail(r.error); };
}));
async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  return new Promise((ok, fail) => {
    const t = db.transaction(STORE, mode), req = run(t.objectStore(STORE));
    t.oncomplete = () => ok(req ? req.result : undefined);
    t.onerror = t.onabort = () => fail(t.error);
  });
}

const times = new Map<string, number>(); // when a file was added: the order of the list

export async function saveJob(j: Job): Promise<void> {
  const time = times.get(j.id) ?? Date.now() + times.size / 1000;
  times.set(j.id, time);
  const keep = j.result && !j.password;
  const row: Row = { id: j.id, time, file: j.file, name: j.file.name, type: j.file.type, lastModified: j.file.lastModified, pageModes: j.pageModes, pageEdits: j.pageEdits, result: keep ? j.result : undefined, resultKey: keep ? j.resultKey : undefined, resultAt: keep ? j.resultAt : undefined, downloaded: j.downloaded };
  await tx("readwrite", (s) => {
    // another tab may have converted the file later: its result stays (its key tells whether it is still up to date)
    const old = s.get(j.id) as IDBRequest<Row | undefined>;
    old.onsuccess = () => { const o = old.result; s.put(!j.password && o?.result && (!keep || (o.resultAt ?? 0) > (j.resultAt ?? 0)) ? { ...row, result: o.result, resultKey: o.resultKey, resultAt: o.resultAt, downloaded: o.downloaded } : row); };
  });
}

/** What other tabs have to know about the shared list. */
export type StoreNews = { removed: string } | { cleared: true } | { remember: boolean };
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("dark-pdf-store");
export const tellTabs = (news: StoreNews) => channel?.postMessage(news);
export function onNews(fn: (news: StoreNews) => void) {
  const on = (e: MessageEvent<StoreNews>) => fn(e.data);
  channel?.addEventListener("message", on);
  return () => channel?.removeEventListener("message", on);
}
export const deleteJob = (id: string) => tx("readwrite", (s) => s.delete(id));
export const deleteAll = () => tx("readwrite", (s) => s.clear());

/** The stored files, oldest first. Entries older than a week are deleted. */
export async function loadJobs(): Promise<Job[]> {
  const rows = ((await tx("readonly", (s) => s.getAll() as IDBRequest<Row[]>)) ?? []).sort((a, b) => a.time - b.time);
  const fresh = rows.filter((r) => Date.now() - r.time < MAX_AGE);
  for (const r of rows) if (!fresh.includes(r)) void deleteJob(r.id).catch(() => {});
  return fresh.map((r) => {
    times.set(r.id, r.time);
    return { id: r.id, file: new File([r.file], r.name, { type: r.type, lastModified: r.lastModified }), status: r.result ? "done" : "queued", pageModes: r.pageModes, pageEdits: r.pageEdits, result: r.result, resultKey: r.resultKey, resultAt: r.resultAt, downloaded: r.downloaded, stored: !!r.result };
  });
}
