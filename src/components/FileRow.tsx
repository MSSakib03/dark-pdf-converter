import { useState } from "react";
import { download, fmtSize, kindOf, MIME, outName, type Job } from "../lib/jobs";
import { Icon } from "./Icon";

// the colour of the corner of the file tag: the colours people know these formats by
const TAG = { pdf: "#e5604d", docx: "#5b9bd8", pptx: "#e08a4a", xlsx: "#5fae7a", epub: "#a58bd6", png: "#9a948a", jpg: "#9a948a", html: "#57b0a6" };

export function FileRow({ job, active, outdated, large, saver, onSelect, onRemove, onPassword, onDownloaded, onRetry }: {
  job: Job; active: boolean; outdated: boolean; large: boolean; saver: boolean; onSelect: () => void; onRemove: () => void; onPassword: (pw: string) => void; onDownloaded: () => void; onRetry: () => void;
}) {
  const [pw, setPw] = useState("");
  const p = job.progress, r = job.result, kind = kindOf(job.file);
  const pct = p && p.total ? Math.max(0, Math.round(((p.page - 1) / p.total) * 100)) : 0;
  return (
    <li className={`relative rounded-lg pl-3 pr-1.5 py-2 transition-colors ${active ? "bg-raised ring-1 ring-line" : "hover:bg-white/[0.035]"}`}>
      {active && <span aria-hidden="true" className="absolute left-0 top-2.5 bottom-2.5 w-[3px] rounded-full bg-amber-300" />}
      <div className="flex items-center gap-3">
        <button onClick={onSelect} className="flex items-center gap-3 min-w-0 flex-1 text-left" aria-current={active ? "true" : undefined}>
          <span className="sr-only">Preview </span>
          <span className="shrink-0 grid place-items-end w-9 h-10 rounded-[5px] rounded-tr-[11px] bg-black/30 ring-1 ring-line border-t-2 pb-1 pr-1 font-mono text-[9px] font-semibold tracking-wide text-zinc-300" style={{ borderTopColor: TAG[kind] }}>{kind === "html" ? (/\.(md|markdown)$/i.test(job.file.name) ? "MD" : /\.(txt|text)$/i.test(job.file.name) ? "TXT" : "HTML") : kind.toUpperCase()}</span>
          <span className="min-w-0">
            <span className={`block text-[13.5px] truncate ${active ? "text-zinc-100 font-medium" : "text-zinc-200"}`}>{job.file.name}</span>
            <span className="block text-xs text-zinc-400 tabular-nums truncate">
              {fmtSize(job.file.size)}
              {job.status === "done" && r && <> → {fmtSize(r.output.size)} · {r.report.pages ? `${r.report.pages} ${kind === "pptx" ? "slide" : "page"}${r.report.pages === 1 ? "" : "s"} · ` : ""}{(r.report.ms / 1000).toFixed(1)}s{outdated ? " · settings changed" : ""}</>}
              {job.status === "queued" && " · ready"}
              {job.status === "converting" && p && ` · ${p.stage}${p.total ? ` ${p.page}/${p.total}` : ""}`}
            </span>
          </span>
        </button>
        {job.status !== "converting" && r && (
          <button onClick={() => { download(r.output, outName(job.file, r.kind, r.report.light), MIME[r.kind]); onDownloaded(); }}
            className={`btn-icon ${outdated ? "text-zinc-400" : "text-amber-300"}`}
            aria-label={`Download ${outName(job.file, r.kind, r.report.light)}${outdated ? " (made with the previous settings)" : ""}`}
            title={outdated ? "Download the version made with the previous settings" : "Download"}><Icon name="download" className="size-4.5" /></button>
        )}
        {job.status !== "converting" && <button onClick={onRemove} className="btn-icon text-zinc-400" aria-label={`Remove ${job.file.name}`} title="Remove"><Icon name="x" className="size-4" /></button>}
      </div>
      {job.status === "converting" && (
        <div className="mt-2 mr-1.5 h-[3px] rounded-full bg-white/10 overflow-hidden" role="progressbar" aria-label={`Converting ${job.file.name}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-amber-300 transition-all duration-300" style={{ width: `${Math.max(4, pct)}%` }} />
        </div>
      )}
      {large && job.status !== "done" && (
        <p className="mt-2 text-xs text-amber-300">This is a large file for this device and may run out of memory. {saver ? "Memory saver will be used." : kind === "pdf" ? "Turn on Memory saver if it fails." : ""} Closing other tabs and apps helps.</p>
      )}
      {job.status === "error" && (
        <p className="mt-2 text-xs text-rose-300" role="status">{job.error} <button type="button" onClick={onRetry} className="underline text-zinc-200 hover:text-white">Try again</button></p>
      )}
      {r?.report.warnings?.map((w) => <p key={w} className="mt-2 text-xs text-amber-300">{w}</p>)}
      {job.status === "done" && r?.report.ocrFailed && !outdated && <button type="button" onClick={onRetry} className="mt-1 text-xs underline text-zinc-200 hover:text-white">Try text recognition again</button>}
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
