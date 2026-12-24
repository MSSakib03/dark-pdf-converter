import { useEffect, useRef, useState } from "react";
import type { Job } from "../lib/jobs";
import type { ConvertOptions } from "../lib/protocol";
import type { RenderClient } from "../lib/workers";
import { adjustTheme } from "../engine/color.js";
import { Segmented } from "./ui";

const MAX = 25 * 1024 * 1024; // the page draws the whole document at once

/** Word document drawn by docx-preview: close to Word, but not exact (fonts, page breaks). */
export function DocxView({ job, renderer, options, optionsKey, current }: { job: Job; renderer: RenderClient; options: ConvertOptions; optionsKey: string; current: boolean }) {
  const [side, setSide] = useState<"dark" | "original">("dark");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const host = useRef<HTMLDivElement>(null);
  const tooLarge = job.file.size > MAX;
  const result = current ? job.result?.output : undefined;
  const opts = useRef(options);
  opts.current = options;

  useEffect(() => {
    let alive = true;
    if (tooLarge || job.status === "converting") return;
    setState("loading");
    const run = async () => {
      await new Promise((r) => setTimeout(r, side === "dark" && !result ? 350 : 0)); // sliders being moved
      if (!alive) return;
      const data = side === "original" ? await job.file.arrayBuffer() : result ? await result.arrayBuffer() : await renderer.liveFile(await job.file.arrayBuffer(), opts.current);
      const { renderAsync } = await import("docx-preview");
      if (!alive) return;
      const body = document.createElement("div"), styles = document.createElement("div");
      await renderAsync(data, body, styles, { inWrapper: false, renderAltChunks: false, renderComments: false, className: "docx" });
      if (!alive || !host.current) return;
      const bg = side === "dark" ? (adjustTheme(opts.current.theme) as { bg: string }).bg : "#fff";
      const own = document.createElement("style");
      // the library does not draw the page colour
      own.textContent = `:host{display:block} section.docx{background:${bg} !important;color:${side === "dark" ? opts.current.theme.text : "#000"};margin:0 auto 12px;box-shadow:0 2px 12px #0008;overflow:hidden}`;
      // a shadow root: the document's styles and the app's do not affect each other
      const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" });
      root.replaceChildren(styles, own, body);
      const page = body.querySelector<HTMLElement>("section");
      const fit = () => { if (page && host.current) (body.style as CSSStyleDeclaration & { zoom: string }).zoom = String(Math.min(1, host.current.clientWidth / (page.offsetWidth || 1))); };
      fit();
      setState("ready");
    };
    run().catch(() => { if (alive) setState("error"); });
    return () => { alive = false; };
  }, [job.id, side, result, result ? "" : optionsKey, tooLarge, job.status === "converting"]);

  return (
    <div className="card p-0 overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-white/5">
        <h2 className="section-title">Word document</h2>
        <Segmented label="Version shown" value={side} onChange={setSide} className="ml-auto min-w-[13rem]" options={[{ id: "dark", label: job.result && current ? "Dark" : "Dark preview" }, { id: "original", label: "Original" }]} />
      </div>
      {tooLarge ? <p className="p-4 text-sm text-zinc-400">This document is too large to preview here. It can still be converted.</p> : (
        <>
          <div className="bg-[#0b0c0e] p-3 sm:p-5 max-h-[calc(100dvh-14rem)] min-h-64 overflow-auto"
            onClick={(e) => { if ((e.nativeEvent.composedPath()[0] as HTMLElement).closest?.("a")) e.preventDefault(); }}>
            {state === "error" && <p className="text-sm text-rose-300">This document cannot be previewed. It can still be converted.</p>}
            {state === "loading" && <div className="h-64 rounded bg-white/[0.03] motion-safe:animate-pulse" />}
            <div ref={host} className={state === "ready" ? "" : "invisible h-0 overflow-hidden"} />
          </div>
          <p className="px-4 py-3 text-xs text-zinc-400 leading-relaxed border-t border-white/5">An approximate view: fonts and page breaks can differ from Word. The converted file keeps the original layout. For a dark PDF, save the document as PDF in Word and add that PDF here.</p>
        </>
      )}
    </div>
  );
}
