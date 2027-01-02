import { useRef, useState } from "react";
import { Icon } from "./Icon";
import { ACCEPT } from "../lib/jobs";

const KINDS = ["PDF", "Scans", "Word", "PowerPoint", "Excel", "EPUB", "Pictures", "Text"];

/** Where files come in. With files in the list it is one slim row; before that it explains itself. */
export function DropZone({ onFiles, onDropped, compact }: { onFiles: (f: File[]) => void; onDropped: (dt: DataTransfer) => void; compact: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <div
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      // leaving into a child element (icon, button) is not leaving the zone
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={(e) => { e.preventDefault(); setOver(false); onDropped(e.dataTransfer); }}
      // the whole zone opens the file dialog; the button in it is for the keyboard, and its click arrives here, too
      onClick={() => input.current?.click()}
      className={`cursor-pointer rounded-xl border border-dashed transition-colors ${over ? "border-amber-300 bg-amber-300/[0.06]" : "border-white/15 bg-white/[0.015] hover:border-white/30 hover:bg-white/[0.03]"} ${compact ? "pl-4 pr-2 py-2" : "px-5 py-7"}`}
    >
      <input ref={input} type="file" accept={ACCEPT} multiple hidden onClick={(e) => e.stopPropagation()}
        onChange={(e) => { onFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
      {compact ? (
        <div className="flex items-center gap-3">
          <Icon name="upload" className="size-4 text-zinc-400" />
          <p className="flex-1 min-w-0 text-[13px] text-zinc-400 truncate"><span className="pointer-coarse:hidden">Drop more files here</span><span className="hidden pointer-coarse:inline">More documents or pictures</span></p>
          <button type="button" className="btn-secondary !h-9 text-[13px]"><Icon name="plus" className="size-4" /> Add files</button>
        </div>
      ) : (
        <div className="flex flex-col items-start gap-4">
          <div>
            <p className="font-display text-[22px] leading-tight"><span className="pointer-coarse:hidden">Drop your files here</span><span className="hidden pointer-coarse:inline">Choose your files</span></p>
            <p className="mt-1 text-[13px] text-zinc-400"><span className="pointer-coarse:hidden">Several at once, or a whole folder.</span><span className="hidden pointer-coarse:inline">Several at once.</span> Nothing is uploaded.</p>
          </div>
          <button type="button" className="btn-primary w-full sm:w-auto"><Icon name="upload" className="size-4" /> Choose files</button>
          <ul className="flex flex-wrap gap-x-2.5 gap-y-1 text-xs text-zinc-500" aria-label="Formats that can be converted">
            {KINDS.map((k, i) => <li key={k} className="flex items-center gap-2.5">{k}{i < KINDS.length - 1 && <span aria-hidden="true" className="size-[3px] rounded-full bg-zinc-600" />}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
