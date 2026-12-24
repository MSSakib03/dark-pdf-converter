import { useState } from "react";
import { THEMES } from "../engine/themes.js";
import { adjustTheme, contrast, hexToRgb } from "../engine/color.js";
import { DEFAULTS, themeColors, type CustomTheme, type Settings } from "../lib/settings";
import type { CoverMode } from "../lib/protocol";
import { Icon } from "./Icon";
import { radioKeys, Segmented, Slider } from "./ui";

const COVER_MODES: { id: CoverMode; label: string; hint: string }[] = [
  { id: "convert", label: "Convert", hint: "The cover is converted like every other page." },
  { id: "keep-front", label: "Keep front", hint: "The first page (front cover) stays exactly as it is." },
  { id: "keep-both", label: "Keep both", hint: "The first and last pages (front and back cover) stay as they are." },
];
const hint = "mt-2 text-xs text-zinc-400 leading-relaxed";

export function SettingsPanel({ settings: s, set, password, onPassword }: {
  settings: Settings; set: (p: Partial<Settings>) => void; password: string; onPassword: (v: string) => void;
}) {
  const [showPw, setShowPw] = useState(false);
  // saved themes and the draft are kept: only the choices go back to how the app starts
  const reset: Partial<Settings> = { ...DEFAULTS, custom: s.custom, saved: s.saved };
  const changed = (Object.keys(reset) as (keyof Settings)[]).some((k) => reset[k] !== s[k]);
  const builtIn = THEMES.find((t) => t.id === s.themeId);
  const own = s.saved.find((t) => t.id === s.themeId);
  const colors = adjustTheme(themeColors(s)) as { bg: string; text: string };
  const ratio = contrast(hexToRgb(colors.text), hexToRgb(colors.bg));
  // editing works on the draft ("custom") or directly on a saved theme
  const edited: CustomTheme | null = own ?? (s.themeId === "custom" ? s.custom : null);
  const edit = (patch: Partial<CustomTheme>) => (own ? set({ saved: s.saved.map((t) => (t.id === own.id ? { ...t, ...patch } : t)) }) : set({ custom: { ...s.custom, ...patch } }));
  const save = () => {
    const id = `my-${Date.now().toString(36)}`;
    set({ saved: [...s.saved, { ...s.custom, id, name: s.custom.name.trim() || `My theme ${s.saved.length + 1}` }], themeId: id, custom: { ...s.custom, name: "" } });
  };
  const swatch = (t: { id: string; name: string; bg: string; text: string; link: string; note?: string }) => (
    <button key={t.id} type="button" role="radio" aria-checked={s.themeId === t.id} aria-label={t.name} title={t.note ? `${t.name} — ${t.note}` : t.name} onClick={() => set({ themeId: t.id })}
      className={`swatch ${s.themeId === t.id ? "ring-2 ring-amber-300" : "ring-1 ring-white/10 hover:ring-white/30"}`} style={{ background: t.bg }}>
      <span className="text-[13px] font-semibold" style={{ color: t.text }}>Aa</span>
      <span className="absolute bottom-1 left-1.5 right-1.5 h-1 rounded-full" style={{ background: t.link }} />
    </button>
  );

  return (
    <>
      <div className="card">
        <div className="flex items-center justify-between mb-3">
          <h2 className="section-title">Theme</h2>
          <span className={`text-xs ${ratio >= 7 ? "text-emerald-300" : ratio >= 4.5 ? "text-zinc-400" : "text-amber-300"}`} title="Text contrast (WCAG)">Contrast {ratio.toFixed(1)}:1</span>
        </div>
        <div className="grid grid-cols-6 sm:grid-cols-8 md:grid-cols-5 lg:grid-cols-6 gap-2" role="radiogroup" onKeyDown={radioKeys} aria-label="Dark theme">
          {THEMES.map(swatch)}
          {s.saved.map(swatch)}
          <button type="button" role="radio" aria-checked={s.themeId === "custom"} onClick={() => set({ themeId: "custom" })} title="New custom theme" aria-label="New custom theme"
            className={`swatch ${s.themeId === "custom" ? "ring-2 ring-amber-300" : "ring-1 ring-white/10 hover:ring-white/30"}`} style={{ background: s.custom.bg }}>
            <Icon name="palette" className="size-4" style={{ color: s.custom.text }} />
          </button>
        </div>
        <p className="mt-2 text-sm text-zinc-300">{builtIn?.name ?? own?.name ?? "Custom"}{builtIn?.note && <span className="text-zinc-400"> — {builtIn.note}</span>}</p>
        {edited && (
          <div className="mt-3 flex flex-col gap-3">
            <div className="grid grid-cols-3 gap-2">
              {([["bg", "Page"], ["text", "Text"], ["link", "Links"]] as const).map(([k, label]) => (
                <label key={k} className="field !px-2.5">{label}<input type="color" value={edited[k]} onChange={(e) => edit({ [k]: e.target.value.toUpperCase() })} /></label>
              ))}
            </div>
            <div className="flex gap-2">
              <input className="input flex-1 min-w-0" value={edited.name} maxLength={40} onChange={(e) => edit({ name: e.target.value })} placeholder="Theme name" aria-label="Theme name"
                onKeyDown={(e) => { if (e.key === "Enter" && !own) save(); }} />
              {own
                ? <button type="button" className="btn-secondary !h-10 text-xs" onClick={() => { if (window.confirm(`Delete the theme "${own.name}"?`)) set({ saved: s.saved.filter((t) => t.id !== own.id), themeId: "custom", custom: { ...own, id: "custom", name: "" } }); }}>Delete</button>
                : <button type="button" className="btn-secondary !h-10 text-xs" onClick={save}>Save theme</button>}
            </div>
          </div>
        )}
        <div className="mt-4 flex flex-col gap-2">
          <Slider label="Brightness" value={s.brightness} min={-100} max={100} onChange={(brightness) => set({ brightness })} />
          <Slider label="Contrast" value={s.contrast} min={-100} max={100} onChange={(contrast) => set({ contrast })} />
          <Slider label="Photo brightness" value={s.photoDim} min={30} max={100} unit="%" onChange={(photoDim) => set({ photoDim })} />
          {(s.brightness !== 0 || s.contrast !== 0 || s.photoDim !== 100) && <button type="button" className="btn-ghost text-xs self-end" onClick={() => set({ brightness: 0, contrast: 0, photoDim: 100 })}>Reset sliders</button>}
        </div>
      </div>

      <div className="card flex flex-col gap-4">
        <div>
          <h2 className="section-title mb-2.5">Direction <span className="font-normal text-zinc-400">(PDF)</span></h2>
          <Segmented label="Direction" value={s.direction} onChange={(direction) => set({ direction })} options={[{ id: "dark", label: "Make dark" }, { id: "light", label: "Make light" }]} />
          <p className={hint}>{s.direction === "dark" ? "Pages get the colours of the chosen theme." : "For printing: dark pages of a PDF become white with dark text, photos stay as they are. The theme is not used."}</p>
        </div>
        <div>
          <h2 className="section-title mb-2.5">Images</h2>
          <Segmented label="Image handling" value={s.imageMode} onChange={(imageMode) => set({ imageMode })} options={[{ id: "smart", label: "Smart" }, { id: "keep", label: "Keep original" }]} />
          <p className={hint}>{s.imageMode === "smart" ? "Diagrams and white backgrounds inside images turn dark; photos stay as they are." : "Images are left untouched (like Microsoft Word)."}</p>
        </div>
        <div>
          <h2 className="section-title mb-2.5">Cover <span className="font-normal text-zinc-400">(PDF)</span></h2>
          <Segmented label="Cover pages" value={s.cover} onChange={(cover) => set({ cover })} options={COVER_MODES} />
          <p className={hint}>{COVER_MODES.find((c) => c.id === s.cover)?.hint} You can still choose any page's mode in the preview.</p>
        </div>
      </div>

      <div className="card flex flex-col gap-4">
        <div>
          <h2 className="section-title mb-2.5">Searchable text for scans <span className="font-normal text-zinc-400">(PDF, OCR)</span></h2>
          <Segmented label="Text recognition" value={s.ocr} onChange={(ocr) => set({ ocr })}
            options={[{ id: "off", label: "Off" }, { id: "ben+eng", label: "Both", title: "Bangla and English" }, { id: "ben", label: "Bangla" }, { id: "eng", label: "English" }]} />
          <p className={hint}>{s.ocr === "off" ? "Text in scanned pages is a picture. Turn this on to search and copy it."
            : "Scanned pages get hidden text that can be searched and copied. This takes several seconds per page; recognised text may contain mistakes. The first use downloads about 8 MB."}</p>
        </div>
        <div>
          <h2 className="section-title mb-2.5">File size <span className="font-normal text-zinc-400">(PDF)</span></h2>
          <Segmented label="File size" value={s.compress} onChange={(compress) => set({ compress })} options={[{ id: "off", label: "Original" }, { id: "balanced", label: "Smaller" }, { id: "small", label: "Smallest" }]} />
          <p className={hint}>{s.compress === "off" ? "Images keep their full resolution." : s.compress === "balanced" ? "Images are reduced to 150 dpi: sharp on screens." : "Images are reduced to 100 dpi: visibly softer when zoomed in."}</p>
        </div>
        <div>
          <h2 className="section-title mb-2.5">Password <span className="font-normal text-zinc-400">(PDF)</span></h2>
          <Segmented label="Password of the dark PDF" value={s.passwordMode} onChange={(passwordMode) => set({ passwordMode })} options={[{ id: "none", label: "None" }, { id: "same", label: "As original" }, { id: "new", label: "New" }]} />
          {s.passwordMode === "new" && (
            <div className="mt-2 flex gap-2">
              <input type={showPw ? "text" : "password"} value={password} onChange={(e) => onPassword(e.target.value)} className="input flex-1 min-w-0" placeholder="Password for the dark PDF" aria-label="Password for the dark PDF" autoComplete="new-password" />
              <button type="button" className="btn-secondary !h-10 text-xs" aria-pressed={showPw} onClick={() => setShowPw(!showPw)}>{showPw ? "Hide" : "Show"}</button>
            </div>
          )}
          <p className={hint}>{s.passwordMode === "none" ? "The dark PDF opens without a password." : s.passwordMode === "same" ? "PDFs that you unlock with a password get the same one again."
            : "Needed to open the dark PDF. It is not saved anywhere: without it the file cannot be opened."}</p>
          {s.passwordMode === "new" && password.includes(",") && <p className="mt-1 text-xs text-amber-300">The password cannot contain a comma.</p>}
        </div>
        <div>
          <h2 className="section-title mb-2.5">Memory saver <span className="font-normal text-zinc-400">(PDF)</span></h2>
          <Segmented label="Memory saver" value={s.memory} onChange={(memory) => set({ memory })} options={[{ id: "auto", label: "Large files" }, { id: "on", label: "Always" }, { id: "off", label: "Never" }]} />
          <p className={hint}>Uses less memory, so that large files work on phones. Very large images are reduced a little.</p>
        </div>
        <label className="flex items-start gap-3 text-sm text-zinc-300">
          <input type="checkbox" checked={s.remember} onChange={(e) => set({ remember: e.target.checked })} className="mt-0.5 size-4 accent-amber-300" />
          <span>Remember files on this device<span className="block text-xs text-zinc-400 leading-relaxed">The list and the results are still here after a refresh, for up to 7 days. Turn it off on a shared computer.</span></span>
        </label>
        {changed && <button type="button" className="btn-ghost text-xs self-start" onClick={() => set(reset)}>Reset all settings</button>}
      </div>
    </>
  );
}
