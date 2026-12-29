import { useEffect, useRef, useState } from "react";
import type { Job } from "../lib/jobs";
import type { ConvertOptions } from "../lib/protocol";
import type { RenderClient } from "../lib/workers";
import { adjustTheme } from "../engine/color.js";
import { Segmented } from "./ui";
import { Icon } from "./Icon";
import { printHtml, PRINT_CSS } from "../lib/print";

const MAX = 25 * 1024 * 1024; // the page draws the whole document at once

/** Word document drawn by docx-preview: close to Word, but not exact (fonts, page breaks). */
export function DocxView({ job, renderer, options, optionsKey, current, renderGen }: { job: Job; renderer: RenderClient; options: ConvertOptions; optionsKey: string; current: boolean; renderGen: number }) {
  const [side, setSide] = useState<"dark" | "original">("dark");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const host = useRef<HTMLDivElement>(null);
  const tooLarge = job.file.size > MAX;
  const result = current ? job.result?.output : undefined;
  const opts = useRef(options);
  opts.current = options;
  // when the preview worker is back after it could not be started: once more, unless this file was what ended it
  const [again, setAgain] = useState(0), retry = useRef(false);
  useEffect(() => { if (retry.current) { retry.current = false; setAgain((n) => n + 1); } }, [renderGen]);

  useEffect(() => {
    let alive = true, watch: ResizeObserver | null = null;
    if (tooLarge || job.status === "converting") return;
    setState("loading");
    const run = async () => {
      await new Promise((r) => setTimeout(r, side === "dark" && !result ? 350 : 0)); // sliders being moved
      if (!alive) return;
      const data = side === "original" ? await job.file.arrayBuffer() : result ? await result.arrayBuffer() : await renderer.liveFile(await job.file.arrayBuffer(), opts.current);
      const { renderAsync } = await import("docx-preview");
      if (!alive) return;
      const body = document.createElement("div"), styles = document.createElement("div");
      // pictures as data: addresses, which go away with the page (the library never frees blob: ones)
      await renderAsync(data, body, styles, { inWrapper: false, renderAltChunks: false, renderComments: false, className: "docx", useBase64URL: true });
      if (!alive || !host.current) return;
      const { bg, text } = side === "dark" ? (adjustTheme(opts.current.theme) as { bg: string; text: string }) : { bg: "#fff", text: "#000" };
      const own = document.createElement("style");
      // the library does not draw the page colour
      own.textContent = `:host{display:block;overflow:hidden} section.docx{background:${bg} !important;color:${text};margin:0 auto 12px;box-shadow:0 2px 12px #0008;overflow:hidden}`;
      // a shadow root: the document's styles and the app's do not affect each other
      const root = host.current.shadowRoot ?? host.current.attachShadow({ mode: "open" });
      root.replaceChildren(styles, own, body);
      const page = body.querySelector<HTMLElement>("section");
      // The page is scaled down to the width there is. A scaled box keeps the room of its full size, so
      // the host gets the scaled height. (CSS zoom left the page colour unpainted and the text cut off.)
      let lastWidth = -1;
      const fit = () => {
        const box = host.current;
        if (!page || !box || box.clientWidth === lastWidth || !box.clientWidth) return;
        lastWidth = box.clientWidth;
        const full = page.offsetWidth || 1, scale = Math.min(1, lastWidth / full);
        body.style.width = full + "px";
        body.style.transformOrigin = "0 0";
        body.style.transform = scale < 1 ? `scale(${scale})` : "";
        body.style.marginLeft = Math.max(0, (lastWidth - full * scale) / 2) + "px";
        box.style.height = Math.ceil(body.offsetHeight * scale) + "px";
      };
      setState("ready");
      watch = new ResizeObserver(fit); // also runs once now, when the host has been laid out
      watch.observe(host.current);
    };
    run().catch((e) => { if (alive) { retry.current = !(e as { fatal?: boolean }).fatal; setState("error"); } });
    return () => { alive = false; watch?.disconnect(); if (host.current) host.current.style.height = ""; };
  }, [job.id, side, result, result ? "" : optionsKey, tooLarge, job.status === "converting", again]);

  return (
    <div className="card p-0 overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 px-4 sm:px-5 py-2 min-h-12 border-b border-line">
        <h2 className="section-title flex-1 sm:flex-none">Word document</h2>
        {state === "ready" && (
          <button type="button" className="btn-secondary !h-9 text-xs sm:ml-auto" title="Opens the print dialog: choose “Save as PDF” there" onClick={() => {
            // the pages as they are drawn here, each on a sheet of its own size
            const root = host.current?.shadowRoot, page = root?.querySelector<HTMLElement>("section");
            if (!root || !page) return;
            const body = root.children[2] as HTMLElement, copy = body.cloneNode(true) as HTMLElement;
            copy.removeAttribute("style");
            const styles = [...root.querySelectorAll("style")].map((s) => s.outerHTML).join("");
            // a long document without page breaks is one tall block here: it is printed on sheets of the page size of the document
            const look = getComputedStyle(page), sheet = parseFloat(look.minHeight) || page.offsetHeight;
            printHtml(`<!DOCTYPE html><html><head><meta charset="utf-8"/>${styles}<style>${PRINT_CSS}@page{size:${page.offsetWidth}px ${sheet}px;margin:0}html,body{margin:0;background:${look.backgroundColor}}section.docx{margin:0 !important;box-shadow:none !important;break-after:page}</style></head><body>${copy.outerHTML}</body></html>`);
          }}><Icon name="print" className="size-4" /> Save as PDF</button>
        )}
        <Segmented label="Version shown" value={side} onChange={setSide} className={`${state === "ready" ? "" : "sm:ml-auto "}w-full sm:w-auto sm:min-w-[13rem]`} options={[{ id: "dark", label: job.result && current ? "Dark" : "Dark preview" }, { id: "original", label: "Original" }]} />
      </div>
      {tooLarge ? <p className="p-4 text-sm text-zinc-400">This document is too large to preview here. It can still be converted.</p> : (
        <>
          <div className="bg-[#0a0908] p-3 sm:p-5 max-h-[calc(100dvh-14rem)] min-h-64 overflow-auto"
            onClick={(e) => { if ((e.nativeEvent.composedPath()[0] as HTMLElement).closest?.("a")) e.preventDefault(); }}>
            {state === "error" && <p className="text-sm text-rose-300">This document cannot be previewed.{job.status === "error" ? "" : " It can still be converted."}</p>}
            {state === "loading" && <div className="h-64 rounded bg-white/[0.03] motion-safe:animate-pulse" />}
            <div ref={host} className={state === "ready" ? "" : "invisible h-0 overflow-hidden"} />
          </div>
          <p className="px-4 py-3 text-xs text-zinc-400 leading-relaxed border-t border-line">An approximate view: fonts and page breaks can differ from Word. The converted file keeps the original layout. For a dark PDF, press “Save as PDF” above (the print dialog of the browser opens), or save the document as PDF in Word and add that PDF here.</p>
        </>
      )}
    </div>
  );
}
