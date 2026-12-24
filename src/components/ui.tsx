// Small building blocks shared by the settings and the preview.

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
    <label className="block text-sm text-zinc-300">
      <span className="flex justify-between"><span>{label}</span><span className="tabular-nums text-zinc-400">{value > 0 && min < 0 ? "+" : ""}{value}{unit}</span></span>
      <input type="range" min={min} max={max} step={5} value={value} onChange={(e) => onChange(Number(e.target.value))} className="mt-1 w-full accent-amber-300 h-6" />
    </label>
  );
}
