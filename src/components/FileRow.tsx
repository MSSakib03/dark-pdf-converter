import { useState } from "react";
import { download, fmtSize, kindOf, MIME, outName, type Job } from "../lib/jobs";
import { Icon } from "./Icon";

const BADGE = { pdf: "bg-rose-500/15 text-rose-300", docx: "bg-sky-500/15 text-sky-300", pptx: "bg-orange-500/15 text-orange-300", xlsx: "bg-emerald-500/15 text-emerald-300", epub: "bg-violet-500/15 text-violet-300", png: "bg-white/10 text-zinc-300", jpg: "bg-white/10 text-zinc-300", html: "bg-teal-500/15 text-teal-300" };

export function FileRow({ job, active, outdated, large, saver, onSelect, onRemove, onPassword, onDownloaded, onRetry }: {
  job: Job; active: boolean; outdated: boolean; large: boolean; saver: boolean; onSelect: () => void; onRemove: () => void; onPassword: (pw: string) => void; onDownloaded: () => void; onRetry: () => void;
}) {
  const [pw, setPw] = useState("");
  const p = job.progress, r = job.result, kind = kindOf(job.file);
  const pct = p && p.total ? Math.max(0, Math.round(((p.page - 1) / p.total) * 100)) : 0;
  return (
    <li className={`rounded-xl px-3 py-2.5 ${active ? "bg-white/[0.06] ring-1 ring-white/10" : "bg-white/[0.02] hover:bg-white/[0.04]"}`}>
      <div className="flex items-center gap-3">
        <button onClick={onSelect} className="flex items-center gap-3 min-w-0 flex-1 text-left" aria-current={active ? "true" : undefined}>
          <span className="sr-only">Preview </span>
          <span className={`shrink-0 grid place-items-center size-9 rounded-lg text-[10px] font-bold ${BADGE[kind]}`}>{kind === "html" ? (/\.(md|markdown)$/i.test(job.file.name) ? "MD" : /\.(txt|text)$/i.test(job.file.name) ? "TXT" : "HTML") : kind.toUpperCase()}</span>
          <span className="min-w-0">
            <span className="block text-sm truncate">{job.file.name}</span>
            <span className="block text-xs text-zinc-400">
              {fmtSize(job.file.size)}
              {job.status === "done" && r && <> → {fmtSize(r.output.size)} · {r.report.pages ? `${r.report.pages} ${kind === "pptx" ? "slide" : "page"}${r.report.pages === 1 ? "" : "s"} · ` : ""}{(r.report.ms / 1000).toFixed(1)}s{outdated ? " · settings changed" : ""}</>}
              {job.status === "queued" && " · ready"}
              {job.status === "converting" && p && ` · ${p.stage}${p.total ? ` ${p.page}/${p.total}` : ""}`}
            </span>
          </span>
        </button>
        {job.status === "done" && r && (
          <button onClick={() => { download(r.output, outName(job.file, r.kind, r.report.light), MIME[r.kind]); onDownloaded(); }}
            className={`btn-icon ${outdated ? "text-zinc-400" : "text-amber-300"}`}
            aria-label={`Download ${outName(job.file, r.kind, r.report.light)}${outdated ? " (made with the previous settings)" : ""}`}
            title={outdated ? "Download the version made with the previous settings" : "Download"}><Icon name="download" className="size-4.5" /></button>
        )}
        {job.status !== "converting" && <button onClick={onRemove} className="btn-icon text-zinc-400" aria-label={`Remove ${job.file.name}`} title="Remove"><Icon name="x" className="size-4" /></button>}
      </div>
      {job.status === "converting" && (
        <div className="mt-2 h-1.5 rounded-full bg-white/5 overflow-hidden" role="progressbar" aria-label={`Converting ${job.file.name}`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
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
