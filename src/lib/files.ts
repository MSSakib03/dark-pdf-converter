// Files from a drop or paste. A dropped folder is read recursively (browsers only give the folder
// itself in dataTransfer.files); files of unsupported types in it are skipped.

type Entry = { isFile: boolean; isDirectory: boolean; name: string; file?: (ok: (f: File) => void, err: (e: unknown) => void) => void; createReader?: () => { readEntries: (ok: (e: Entry[]) => void, err: (e: unknown) => void) => void } };

import { isSupported } from "./jobs";

async function readEntry(entry: Entry, out: File[], depth: number): Promise<void> {
  if (entry.isFile && entry.file) {
    if (!isSupported(entry.name)) return;
    // a file that cannot be read (moved, no permission) does not cost the rest of the folder
    try { out.push(await new Promise<File>((ok, err) => entry.file!(ok, err))); } catch { /* skip it */ }
  } else if (entry.isDirectory && entry.createReader && depth < 8) {
    const reader = entry.createReader();
    // readEntries returns at most ~100 entries per call: read until it returns none
    for (;;) {
      let batch: Entry[];
      try { batch = await new Promise<Entry[]>((ok, err) => reader.readEntries(ok, err)); } catch { break; } // a folder that cannot be opened
      if (!batch.length) break;
      for (const e of batch) await readEntry(e, out, depth + 1);
    }
  }
}

/** All files of a drop, folders included. Falls back to dataTransfer.files where entries are unsupported. */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const items = [...dt.items].filter((i) => i.kind === "file");
  const entries = items.map((i) => (i as DataTransferItem & { webkitGetAsEntry?: () => Entry | null }).webkitGetAsEntry?.() ?? null);
  if (!entries.some((e) => e?.isDirectory)) return [...dt.files];
  const out: File[] = [];
  for (let k = 0; k < entries.length; k++) {
    const e = entries[k];
    if (e) { try { await readEntry(e, out, 0); } catch { /* unreadable entry: skip */ } }
    else { const f = items[k].getAsFile(); if (f) out.push(f); }
  }
  return out;
}
