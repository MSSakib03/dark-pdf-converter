import { useState } from "react";
import { THEMES } from "../engine/themes.js";
import { adjustTheme, contrast, hexToRgb } from "../engine/color.js";
import { DEFAULTS, themeColors, type CustomTheme, type Settings } from "../lib/settings";
import type { CoverMode } from "../lib/protocol";
import { Icon } from "./Icon";
import { radioKeys, Section, Segmented, Setting, Slider } from "./ui";

const COVER_MODES: { id: CoverMode; label: string; hint: string }[] = [
  { id: "convert", label: "Convert", hint: "The cover is converted like every other page." },
  { id: "keep-front", label: "Keep front", hint: "The first page (front cover) stays exactly as it is." },
  { id: "keep-both", label: "Keep both", hint: "The first and last pages (front and back cover) stay as they are." },
];
// the rows of the theme picker
const FAMILIES = [["neutral", "Grey"], ["black", "Black"], ["warm", "Warm"], ["cool", "Cool"], ["light", "Paper"]] as const;
type Chip = { id: string; name: string; bg: string; text: string; link: string; note?: string };

export function SettingsPanel({ settings: s, set, password, onPassword }: {
  settings: Settings; set: (p: Partial<Settings>) => void; password: string; onPassword: (v: string) => void;
}) {
  const [showPw, setShowPw] = useState(false);
  const [tuning, setTuning] = useState(false);
  // saved themes and the draft are kept: only the choices go back to how the app starts
  const reset: Partial<Settings> = { ...DEFAULTS, custom: s.custom, saved: s.saved };
  const changed = (Object.keys(reset) as (keyof Settings)[]).some((k) => reset[k] !== s[k]);
  const builtIn = THEMES.find((t) => t.id === s.themeId);
  const own = s.saved.find((t) => t.id === s.themeId);
  const chosen = themeColors(s) as { bg: string; text: string; link?: string };
  const colors = adjustTheme(chosen) as { bg: string; text: string };
  const ratio = contrast(hexToRgb(colors.text), hexToRgb(colors.bg));
  const link = builtIn?.link ?? own?.link ?? s.custom.link;
  const name = builtIn?.name ?? own?.name ?? (s.custom.name.trim() || "Custom theme");
  const tuned = s.brightness !== 0 || s.contrast !== 0 || s.photoDim !== 100;
  // editing works on the draft ("custom") or directly on a saved theme
  const edited: CustomTheme | null = own ?? (s.themeId === "custom" ? s.custom : null);
  const edit = (patch: Partial<CustomTheme>) => (own ? set({ saved: s.saved.map((t) => (t.id === own.id ? { ...t, ...patch } : t)) }) : set({ custom: { ...s.custom, ...patch } }));
  const save = () => {
    const id = `my-${Date.now().toString(36)}`;
    set({ saved: [...s.saved, { ...s.custom, id, name: s.custom.name.trim() || `My theme ${s.saved.length + 1}` }], themeId: id, custom: { ...s.custom, name: "" } });
  };
  const chip = (t: Chip) => (
    <button key={t.id} type="button" role="radio" aria-checked={s.themeId === t.id} aria-label={t.name} title={t.note ? `${t.name} — ${t.note}` : t.name} onClick={() => set({ themeId: t.id })}
      className="chip" style={{ background: t.bg, color: t.text }}>A</button>
  );
  // a family of themes: a small name with its chips under it; families sit side by side and wrap
  const row = (label: string, chips: React.ReactNode) => (
    <div className="flex flex-col gap-1" key={label}>
      <span className="eyebrow !text-[10px]">{label}</span>
      <div className="flex flex-wrap gap-1">{chips}</div>
    </div>
  );
  const light = s.direction === "light";

  return (
    <div className="card !p-0 overflow-hidden">
      <Section id="theme" title="Theme" open summary={light ? "Not used when making light" : `${name}${tuned ? " · adjusted" : ""}`}>
        {/* the chosen colours as a piece of a page, with the sliders already applied */}
        <div className="rounded-lg px-3.5 py-3 ring-1 ring-white/10" style={{ background: colors.bg, color: colors.text }}>
          <div className="flex items-baseline justify-between gap-3">
            <p className="font-display text-lg leading-tight truncate">{name}</p>
            <span className="shrink-0 text-[11px] tabular-nums opacity-75" title="How strongly the text stands out from the page (WCAG contrast; 4.5 or more reads well)">
              <span className="sr-only">Contrast </span>{ratio.toFixed(1)}:1{ratio < 4.5 ? " · low" : ""}
            </span>
          </div>
          <p className="mt-1 text-[13px] leading-snug opacity-90">
            Body text looks like this, and <span className="underline underline-offset-2" style={{ color: link }}>links like this</span>.
          </p>
          {builtIn?.note && <p className="mt-1 text-[11px] opacity-60 truncate" title={builtIn.note}>{builtIn.note}</p>}
        </div>

        <div className="flex flex-wrap gap-x-4 gap-y-2.5" role="radiogroup" onKeyDown={radioKeys} aria-label="Theme">
          {FAMILIES.map(([id, label]) => row(label, THEMES.filter((t) => t.family === id).map(chip)))}
          {row("Yours", <>
            {s.saved.map(chip)}
            <button type="button" role="radio" aria-checked={s.themeId === "custom"} onClick={() => set({ themeId: "custom" })} title="Make your own theme" aria-label="New custom theme"
              className="chip !ring-0 border border-dashed border-white/25 text-zinc-300 hover:border-white/50" style={s.themeId === "custom" ? { background: s.custom.bg, color: s.custom.text } : undefined}>
              <Icon name={s.themeId === "custom" ? "palette" : "plus"} className="size-4" />
            </button>
          </>)}
        </div>

        {edited && (
          <div className="flex flex-col gap-2 rounded-lg bg-black/20 p-3 ring-1 ring-line">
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

        {/* the sliders are rarely needed: they stay folded away until asked for, or until one is moved */}
        <div className="flex flex-col gap-1.5 -mb-1">
          <div className="flex items-center justify-between gap-2 border-t border-line pt-2">
            <button type="button" className="flex items-center gap-1.5 py-1 text-[13px] text-zinc-300 hover:text-zinc-100" aria-expanded={tuning || tuned} onClick={() => setTuning(!(tuning || tuned))} disabled={tuned}>
              <Icon name="chevron-right" className={`size-3.5 text-zinc-500 transition-transform ${tuning || tuned ? "rotate-90" : ""}`} /> Brightness and contrast
            </button>
            {tuned && <button type="button" className="text-xs text-zinc-400 underline underline-offset-2 hover:text-zinc-200" onClick={() => { set({ brightness: 0, contrast: 0, photoDim: 100 }); setTuning(true); }}>Reset</button>}
          </div>
          {(tuning || tuned) && <>
          <Slider label="Brightness" value={s.brightness} min={-100} max={100} onChange={(brightness) => set({ brightness })} />
          <Slider label="Contrast" value={s.contrast} min={-100} max={100} onChange={(contrast) => set({ contrast })} />
          <Slider label="Photo brightness" value={s.photoDim} min={30} max={100} unit="%" onChange={(photoDim) => set({ photoDim })} />
          </>}
        </div>
      </Section>

      <Section id="pages" title="Pages and pictures" summary={[light ? "Make light" : null, s.imageMode === "smart" ? "Smart pictures" : "Pictures kept", s.cover === "convert" ? null : COVER_MODES.find((c) => c.id === s.cover)!.label.toLowerCase().replace("keep", "cover kept:")].filter(Boolean).join(" · ")}>
        <Setting name="Direction" scope="PDF" hint={light ? "For printing: dark pages of a PDF become white with dark text, photos stay as they are. The theme is not used." : "Pages get the colours of the chosen theme."}>
          <Segmented label="Direction" value={s.direction} onChange={(direction) => set({ direction })} options={[{ id: "dark", label: "Make dark" }, { id: "light", label: "Make light" }]} />
        </Setting>
        <Setting name="Pictures" hint={s.imageMode === "smart" ? "Diagrams and white backgrounds inside images turn dark; photos stay as they are." : "Images are left untouched (like Microsoft Word)."}>
          <Segmented label="Image handling" value={s.imageMode} onChange={(imageMode) => set({ imageMode })} options={[{ id: "smart", label: "Smart" }, { id: "keep", label: "Keep original" }]} />
        </Setting>
        <Setting name="Cover" scope="PDF" hint={<>{COVER_MODES.find((c) => c.id === s.cover)?.hint} You can still choose any page's mode in the preview.</>}>
          <Segmented label="Cover pages" value={s.cover} onChange={(cover) => set({ cover })} options={COVER_MODES} />
        </Setting>
      </Section>

      <Section id="output" title="Output file" summary={[s.ocr === "off" ? null : "Text recognition", s.compress === "off" ? null : s.compress === "balanced" ? "Smaller" : "Smallest", s.passwordMode === "none" ? null : "Password"].filter(Boolean).join(" · ") || "Full quality, no password"}>
        <Setting name="Searchable text for scans" scope="PDF · OCR" hint={s.ocr === "off" ? "Text in scanned pages is a picture. Turn this on to search and copy it."
          : "Scanned pages get hidden text that can be searched and copied. This takes several seconds per page; recognised text may contain mistakes. The first use downloads about 8 MB."}>
          <Segmented label="Text recognition" value={s.ocr} onChange={(ocr) => set({ ocr })}
            options={[{ id: "off", label: "Off" }, { id: "ben+eng", label: "Both", title: "Bangla and English" }, { id: "ben", label: "Bangla" }, { id: "eng", label: "English" }]} />
        </Setting>
        <Setting name="File size" scope="PDF" hint={s.compress === "off" ? "Images keep their full resolution." : s.compress === "balanced" ? "Images are reduced to 150 dpi: sharp on screens." : "Images are reduced to 100 dpi: visibly softer when zoomed in."}>
          <Segmented label="File size" value={s.compress} onChange={(compress) => set({ compress })} options={[{ id: "off", label: "Original" }, { id: "balanced", label: "Smaller" }, { id: "small", label: "Smallest" }]} />
        </Setting>
        <Setting name="Password" scope="PDF" hint={s.passwordMode === "none" ? "The converted PDF opens without a password." : s.passwordMode === "same" ? "PDFs that you unlock with a password get the same one again."
          : "Needed to open the converted PDF. It is not saved anywhere: without it the file cannot be opened."}>
          <Segmented label="Password of the dark PDF" value={s.passwordMode} onChange={(passwordMode) => set({ passwordMode })} options={[{ id: "none", label: "None" }, { id: "same", label: "As original" }, { id: "new", label: "New" }]} />
          {s.passwordMode === "new" && (
            <div className="mt-2 flex gap-2">
              <input type={showPw ? "text" : "password"} value={password} onChange={(e) => onPassword(e.target.value)} className="input flex-1 min-w-0" placeholder="Password for the dark PDF" aria-label="Password for the dark PDF" autoComplete="new-password" />
              <button type="button" className="btn-secondary !h-10 text-xs" aria-pressed={showPw} onClick={() => setShowPw(!showPw)}>{showPw ? "Hide" : "Show"}</button>
            </div>
          )}
          {s.passwordMode === "new" && password.includes(",") && <p className="mt-2 text-xs text-amber-300">The password cannot contain a comma.</p>}
        </Setting>
      </Section>

      <Section id="device" title="This device" summary={[s.memory === "auto" ? "Memory saver for large files" : s.memory === "on" ? "Memory saver on" : "Memory saver off", s.remember ? null : "files not remembered"].filter(Boolean).join(" · ")}>
        <Setting name="Memory saver" scope="PDF" hint="Uses less memory, so that large files work on phones. Very large images are reduced a little.">
          <Segmented label="Memory saver" value={s.memory} onChange={(memory) => set({ memory })} options={[{ id: "auto", label: "Large files" }, { id: "on", label: "Always" }, { id: "off", label: "Never" }]} />
        </Setting>
        <label className="flex items-start gap-3 text-[13px] text-zinc-200">
          <input type="checkbox" checked={s.remember} onChange={(e) => set({ remember: e.target.checked })} className="mt-0.5 size-4 accent-amber-300" />
          <span><span className="font-medium">Remember files on this device</span><span className="mt-1 block text-xs text-zinc-400 leading-relaxed">The list and the results are still here after a refresh, for up to 7 days. Turn it off on a shared computer.</span></span>
        </label>
      </Section>

      {changed && (
        <div className="border-t border-line px-4 sm:px-5 py-2.5">
          <button type="button" className="text-xs text-zinc-400 underline underline-offset-2 hover:text-zinc-200" onClick={() => set(reset)}>Reset all settings</button>
        </div>
      )}
    </div>
  );
}
