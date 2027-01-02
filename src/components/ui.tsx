// Small building blocks shared by the settings and the preview.
import { useState } from "react";
import { Icon } from "./Icon";

/**
 * Arrow keys in a radio group (ARIA pattern): move to the previous/next option and select it.
 * Home/End go to the first/last option.
 */
export const radioKeys = (e: React.KeyboardEvent<HTMLElement>) => {
  const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const i = radios.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  const step = ({ ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 } as Record<string, number>)[e.key];
  const next = e.key === "Home" ? 0 : e.key === "End" ? radios.length - 1 : step ? (i + step + radios.length) % radios.length : -1;
  if (next < 0) return;
  e.preventDefault();
  radios[next].focus();
  radios[next].click();
};

export function Segmented<T extends string>({ label, value, options, onChange, className = "" }: {
  label: string; value: T; options: { id: T; label: string; title?: string }[]; onChange: (v: T) => void; className?: string;
}) {
  return (
    <div className={`seg ${className}`} style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }} role="radiogroup" onKeyDown={radioKeys} aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={value === o.id} title={o.title} onClick={() => onChange(o.id)} className={value === o.id ? "on" : ""}>{o.label}</button>
      ))}
    </div>
  );
}

export function Slider({ label, value, min, max, unit = "", onChange }: { label: string; value: number; min: number; max: number; unit?: string; onChange: (v: number) => void }) {
  return (
    <label className="grid grid-cols-[1fr_auto] items-baseline text-[13px] text-zinc-300">
      <span>{label}</span><span className="tabular-nums text-zinc-400">{value > 0 && min < 0 ? "+" : ""}{value}{unit}</span>
      <input type="range" min={min} max={max} step={5} value={value} onChange={(e) => onChange(Number(e.target.value))} className="range col-span-2"
        // a slider around zero is filled from the middle to the thumb
        style={{ "--from": `${(Math.min(value, min < 0 ? 0 : min) - min) / (max - min) * 100}%`, "--to": `${(Math.max(value, min < 0 ? 0 : min) - min) / (max - min) * 100}%` } as React.CSSProperties} />
    </label>
  );
}

/** The password of a locked PDF: next to the file, and in the preview of it. */
export function PasswordForm({ id, fileName, onPassword }: { id?: string; fileName: string; onPassword: (pw: string) => void }) {
  const [pw, setPw] = useState("");
  return (
    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (pw) onPassword(pw); }}>
      <input id={id} type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="PDF password" aria-label={`Password for ${fileName}`} className="input flex-1 min-w-0" autoComplete="off" />
      <button className="btn-secondary !h-10 text-xs" disabled={!pw}>Unlock</button>
    </form>
  );
}

const OPEN_KEY = "open-sections";
const readOpen = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}") ?? {}; } catch { return {}; } };

/** A part of the settings that opens and closes. Closed, it says what is chosen inside. */
export function Section({ id, title, summary, open: initially, children }: { id: string; title: string; summary?: string; open?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(() => readOpen()[id] ?? !!initially);
  return (
    // one name for all of them: opening a part closes the one that was open, so the panel stays short
    <details name="settings" open={open} className="border-t border-line first:border-t-0"
      onToggle={(e) => {
        const now = e.currentTarget.open;
        if (now === open) return;
        setOpen(now);
        try { localStorage.setItem(OPEN_KEY, JSON.stringify({ ...readOpen(), [id]: now })); } catch { /* not remembered */ }
      }}>
      <summary className="flex items-center gap-2 px-4 sm:px-5 h-12 select-none hover:bg-white/[0.025] focus-visible:-outline-offset-2">
        <Icon name="chevron-right" className="turn size-3.5 text-zinc-500 transition-transform" />
        <h2 className="section-title">{title}</h2>
        {!open && summary && <span className="ml-auto pl-3 truncate text-xs text-zinc-400">{summary}</span>}
      </summary>
      <div className="px-4 sm:px-5 pb-5 pt-1 flex flex-col gap-5">{children}</div>
    </details>
  );
}

/** One setting: its name, what it applies to, the control and a line of explanation. */
export function Setting({ name, scope, hint, children }: { name: string; scope?: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-medium text-zinc-200">{name}</h3>
        {scope && <span className="text-[11px] text-zinc-500">{scope}</span>}
      </div>
      {children}
      {hint && <p className="mt-2 text-xs text-zinc-400 leading-relaxed">{hint}</p>}
    </div>
  );
}
