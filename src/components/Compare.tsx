import { useRef, useState, type ReactNode } from "react";

/**
 * Before/after slider. Mouse: press anywhere and drag. Touch: a mostly horizontal drag (or a tap)
 * moves the divider, a vertical swipe scrolls the page as usual. Keyboard: arrows on the handle.
 * style: size of the page. pan: the page is zoomed in, so only the handle moves the divider and
 * everything else scrolls. children: drawn over the page (search hits).
 */
export function Compare({ before, after, style, pan = false, live = false, light = false, children }: { before: string; after: string; style: React.CSSProperties; pan?: boolean; live?: boolean; light?: boolean; children?: ReactNode }) {
  const [pos, setPos] = useState(50);
  const ref = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: number; x: number; y: number; dragging: boolean } | null>(null);
  const move = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos(Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100)));
  };
  return (
    <div
      ref={ref}
      className={`relative mx-auto select-none rounded-[3px] shadow-2xl ring-1 ring-white/10 overflow-hidden ${pan ? "" : "touch-pan-y"}`}
      style={style}
      onPointerDown={(e) => {
        const onHandle = !!(e.target as HTMLElement).closest("[role=slider]");
        if (pan && !onHandle) return;
        const dragging = e.pointerType === "mouse" || onHandle;
        gesture.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dragging };
        if (dragging) { e.currentTarget.setPointerCapture?.(e.pointerId); move(e.clientX); }
      }}
      onPointerMove={(e) => {
        const g = gesture.current;
        if (!g || g.id !== e.pointerId) return;
        if (!g.dragging) {
          const dx = Math.abs(e.clientX - g.x), dy = Math.abs(e.clientY - g.y);
          if (dx > 8 && dx > dy * 1.5) { g.dragging = true; e.currentTarget.setPointerCapture?.(e.pointerId); }
          else if (dy > 8) { gesture.current = null; return; } // a scroll: leave it to the browser
          else return;
        }
        move(e.clientX);
      }}
      onPointerUp={(e) => {
        const g = gesture.current;
        gesture.current = null;
        // a tap (no drag) puts the divider where it was tapped
        if (g && !g.dragging && Math.abs(e.clientX - g.x) < 8 && Math.abs(e.clientY - g.y) < 8) move(e.clientX);
      }}
      onPointerCancel={() => { gesture.current = null; }}
    >
      <img src={after} alt="Converted page" className="absolute inset-0 size-full" draggable={false} />
      <img src={before} alt="Original page" className="absolute inset-0 size-full" draggable={false} style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }} />
      {children}
      <div className="absolute inset-y-0 w-0.5 bg-amber-300 shadow-[0_0_0_1px_rgba(0,0,0,.4)]" style={{ left: `${pos}%` }}>
        <button
          aria-label="Before / after position" role="slider" aria-valuenow={Math.round(pos)} aria-valuetext={`${Math.round(pos)}% original`} aria-valuemin={0} aria-valuemax={100}
          onKeyDown={(e) => {
            const next = { ArrowLeft: pos - 5, ArrowDown: pos - 5, ArrowRight: pos + 5, ArrowUp: pos + 5, PageDown: pos - 25, PageUp: pos + 25, Home: 0, End: 100 }[e.key];
            if (next !== undefined) { e.preventDefault(); e.stopPropagation(); setPos(Math.min(100, Math.max(0, next))); }
          }}
          className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 size-9 rounded-full bg-amber-300 text-black grid place-items-center shadow-lg touch-none"
        >
          <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M9 6l-6 6 6 6M15 6l6 6-6 6" /></svg>
        </button>
      </div>
      {/* a label goes away with its side: it would name the other one */}
      <span className={`${pos < 12 ? "opacity-0" : ""} transition-opacity pointer-events-none absolute top-2 left-2 text-[10px] font-medium uppercase tracking-wider px-1.5 py-0.5 rounded-sm bg-black/65 text-white`}>Original</span>
      <span className={`${pos > 88 ? "opacity-0" : ""} transition-opacity pointer-events-none absolute top-2 right-2 text-[10px] font-medium uppercase tracking-wider px-1.5 py-0.5 rounded-sm bg-black/65 text-white`}>{live ? "Preview" : light ? "Light" : "Dark"}</span>
    </div>
  );
}
