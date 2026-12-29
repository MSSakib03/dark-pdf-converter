import { useEffect, useRef, useState } from "react";
import type { Job } from "../lib/jobs";
import type { ConvertOptions } from "../lib/protocol";
import type { RenderClient } from "../lib/workers";
import { PRINT_CSS } from "../lib/print";
import { Icon } from "./Icon";
import { Segmented } from "./ui";

const MAX = 25 * 1024 * 1024;

/**
 * A file shown as a web page in a frame without scripts: text files, and simple views of Excel and
 * PowerPoint files. The dark side is the converted file, or a conversion made on the spot.
 */
export function FrameView({ job, renderer, options, optionsKey, current, renderGen, title, note, toHtml, print }: {
  job: Job; renderer: RenderClient; options: ConvertOptions; optionsKey: string; current: boolean; renderGen: number; title: string; note: string;
  toHtml: (bytes: Uint8Array, side: "dark" | "original") => string; print?: boolean;
}) {
  const [side, setSide] = useState<"dark" | "original">("dark");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [html, setHtml] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const tooLarge = job.file.size > MAX;
  const result = current ? job.result?.output : undefined;
  const opts = useRef(options);
  opts.current = options;
  // when the preview worker is back after it could not be started: once more, unless this file was what ended it
  const [again, setAgain] = useState(0), retry = useRef(false);
  useEffect(() => { if (retry.current) { retry.current = false; setAgain((n) => n + 1); } }, [renderGen]);

  useEffect(() => {
    let alive = true;
    if (tooLarge || job.status === "converting") return;
    setState("loading");
    (async () => {
      await new Promise((r) => setTimeout(r, side === "dark" && !result ? 350 : 0)); // sliders being moved
      if (!alive) return;
      const data = side === "original" ? await job.file.arrayBuffer() : result ? await result.arrayBuffer() : await renderer.liveFile(await job.file.arrayBuffer(), opts.current);
      if (!alive) return;
      setHtml(toHtml(new Uint8Array(data), side));
      setState("ready");
    })().catch((e) => { if (alive) { retry.current = !(e as { fatal?: boolean }).fatal; setState("error"); } });
    return () => { alive = false; };
  }, [job.id, side, result, result ? "" : optionsKey, tooLarge, job.status === "converting", again]);

  return (
    <div className="card p-0 overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 px-4 sm:px-5 py-2 min-h-12 border-b border-line">
        <h2 className="section-title flex-1 sm:flex-none">{title}</h2>
        <div className="contents sm:flex sm:ml-auto sm:items-center sm:gap-2">
          {print && state === "ready" && (
            <button type="button" className="btn-secondary !h-9 text-xs" title="Opens the print dialog: choose “Save as PDF” there" onClick={() => { const w = frame.current?.contentWindow; w?.focus(); w?.print(); }}>
              <Icon name="print" className="size-4" /> Save as PDF
            </button>
          )}
          <Segmented label="Version shown" value={side} onChange={setSide} className="w-full sm:w-auto sm:min-w-[13rem]" options={[{ id: "dark", label: job.result && current ? "Dark" : "Dark preview" }, { id: "original", label: "Original" }]} />
        </div>
      </div>
      {tooLarge ? <p className="p-4 text-sm text-zinc-400">This file is too large to preview here. It can still be converted.</p> : (
        <>
          <div className="bg-[#0a0908]">
            {state === "error" && <p className="p-4 text-sm text-rose-300">This file cannot be previewed.{job.status === "error" ? "" : " It can still be converted."}</p>}
            {state === "loading" && <div className="m-4 h-64 rounded bg-white/[0.03] motion-safe:animate-pulse" />}
            {/* no scripts run in the frame, and the page's rules keep it from loading anything from the internet */}
            {state === "ready" && <iframe ref={frame} title={`${title}: ${side === "dark" ? "dark version" : "original"}`} sandbox="allow-same-origin allow-modals" onLoad={(e) => {
                // a link would replace the preview: only those to a place on the page work, and they scroll to it
                const doc = e.currentTarget.contentDocument;
                doc?.addEventListener("click", (ev) => {
                  const href = (ev.target as Element | null)?.closest?.("a[href], area[href]")?.getAttribute("href");
                  if (href === undefined || href === null) return;
                  ev.preventDefault();
                  if (href.startsWith("#")) { let id = href.slice(1); try { id = decodeURIComponent(id); } catch { /* as it is */ } (doc.getElementById(id) ?? doc.getElementsByName(id)[0])?.scrollIntoView(); }
                });
              }} srcDoc={html + `<style>${PRINT_CSS}@page{margin:0}</style>`}
              className="block w-full h-[max(20rem,calc(100dvh-16rem))] border-0 bg-white" />}
          </div>
          <p className="px-4 py-3 text-xs text-zinc-400 leading-relaxed border-t border-line">{note}</p>
        </>
      )}
    </div>
  );
}
