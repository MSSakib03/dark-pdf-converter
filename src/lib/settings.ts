// Conversion settings: remembered in this browser, except the password for new files.
import { useEffect, useMemo, useState } from "react";
import { THEMES, DEFAULT_THEME_ID } from "../engine/themes.js";
import { largeFileLimit } from "./device";
import { hasPages, kindOf, type Job } from "./jobs";
import type { OcrLanguage } from "./ocr";
import type { Compression, ConvertOptions, CoverMode, ThemeColors } from "./protocol";

export interface CustomTheme { id: string; name: string; bg: string; text: string; link: string }
export type PasswordMode = "none" | "same" | "new";
export interface Settings {
  themeId: string; // a built-in theme, "custom" (the draft being edited) or a saved custom theme
  custom: CustomTheme;
  saved: CustomTheme[];
  imageMode: "smart" | "keep";
  direction: "dark" | "light"; // light: turn a dark PDF light again (not remembered)
  cover: CoverMode;
  brightness: number; contrast: number; // -100..100
  photoDim: number; // brightness of photos in percent, 30..100
  compress: Compression;
  ocr: "off" | OcrLanguage;
  memory: "auto" | "on" | "off";
  passwordMode: PasswordMode;
  remember: boolean; // keep files and results across reloads
}

export const DEFAULTS: Settings = {
  themeId: DEFAULT_THEME_ID, custom: { id: "custom", name: "", bg: "#1B1D22", text: "#E6E6E6", link: "#7CB7FF" }, saved: [],
  imageMode: "smart", cover: "convert", brightness: 0, contrast: 0, photoDim: 100, compress: "off", ocr: "off", memory: "auto", passwordMode: "none", remember: true, direction: "dark",
};
const HEX = /^#[0-9A-F]{6}$/i;
const theme = (v: any, d: CustomTheme): CustomTheme | null => (v && HEX.test(v.bg) && HEX.test(v.text)
  ? { id: String(v.id ?? d.id), name: String(v.name ?? "").slice(0, 40), bg: v.bg.toUpperCase(), text: v.text.toUpperCase(), link: HEX.test(v.link) ? v.link.toUpperCase() : d.link } : null);

function load(): Settings {
  const s = { ...DEFAULTS };
  try {
    const get = (k: string) => localStorage.getItem(k);
    const one = <T extends string>(v: unknown, allowed: readonly T[], d: T) => (allowed.includes(v as T) ? (v as T) : d);
    const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && v >= lo && v <= hi ? Math.round(v) : d);
    // themeId, imageMode, cover and customTheme are the keys of earlier versions
    const v = JSON.parse(get("settings") ?? "null") ?? { themeId: get("themeId"), imageMode: get("imageMode"), cover: get("cover"), custom: JSON.parse(get("customTheme") ?? "null") };
    s.custom = { ...(theme(v.custom, DEFAULTS.custom) ?? DEFAULTS.custom), id: "custom" };
    s.saved = (Array.isArray(v.saved) ? v.saved : []).map((t: unknown) => theme(t, DEFAULTS.custom)).filter((t: CustomTheme | null): t is CustomTheme => !!t && t.id.startsWith("my-")).slice(0, 50);
    s.themeId = one(v.themeId, ["custom", ...THEMES.map((t) => t.id), ...s.saved.map((t) => t.id)], DEFAULT_THEME_ID);
    s.imageMode = one(v.imageMode, ["smart", "keep"], "smart");
    s.cover = one(v.cover, ["convert", "keep-front", "keep-both"], "convert");
    s.brightness = num(v.brightness, -100, 100, 0); s.contrast = num(v.contrast, -100, 100, 0); s.photoDim = num(v.photoDim, 30, 100, 100);
    s.compress = one(v.compress, ["off", "balanced", "small"], "off");
    s.ocr = one(v.ocr, ["off", "ben+eng", "eng", "ben"], "off");
    s.memory = one(v.memory, ["auto", "on", "off"], "auto");
    s.passwordMode = one(v.passwordMode, ["none", "same"], "none"); // "new" would need the password
    s.remember = v.remember !== false;
  } catch { /* storage unavailable or invalid */ }
  return s;
}

/** Colours of the chosen theme with the slider settings. Built-in themes keep the hue of links. */
export function themeColors(s: Settings): ThemeColors {
  const own = s.themeId === "custom" ? s.custom : s.saved.find((t) => t.id === s.themeId);
  const t = own ?? THEMES.find((x) => x.id === s.themeId) ?? THEMES[0];
  return { bg: t.bg, text: t.text, ...(own ? { link: own.link } : {}), ...(s.brightness ? { brightness: s.brightness } : {}), ...(s.contrast ? { contrast: s.contrast } : {}) };
}

export const usesMemorySaver = (s: Settings, j: Job) => s.memory === "on" || (s.memory === "auto" && j.file.size > largeFileLimit());

/** Everything a conversion of this file needs. */
export function optionsFor(s: Settings, j: Job, newPassword: string): ConvertOptions {
  const o: ConvertOptions = { theme: themeColors(s), imageMode: s.imageMode, photoDim: s.photoDim / 100, pageModes: j.pageModes, compress: s.compress, fileName: j.file.name };
  if (kindOf(j.file) !== "pdf") return o;
  return { ...o, password: j.password, pageEdits: j.pageEdits, direction: s.direction, cover: s.cover, saveMemory: usesMemorySaver(s, j), findUnsearchable: s.ocr !== "off",
    outputPassword: s.passwordMode === "new" ? newPassword : s.passwordMode === "same" ? j.password : undefined };
}

/** The part of the settings that changes how pages look (for the live preview). */
export function lookKey(s: Settings, j: Job) {
  const kind = kindOf(j.file);
  return JSON.stringify([themeColors(s), s.imageMode, s.photoDim, hasPages(kind) ? j.pageModes ?? {} : 0, kind === "pdf" ? [s.cover, s.compress, usesMemorySaver(s, j), j.pageEdits ?? {}, s.direction] : kind === "jpg" ? s.compress : 0]);
}
/** All settings that matter for a file: its result is outdated when this changes. */
export function resultKey(s: Settings, j: Job, passwordRev: number) {
  const pdf = kindOf(j.file) === "pdf";
  return lookKey(s, j) + (pdf ? JSON.stringify([s.ocr, s.passwordMode === "new" ? "new" + passwordRev : s.passwordMode === "same" && j.password ? "same" : "none"]) : "");
}

export function useSettings() {
  const [settings, setSettings] = useState<Settings>(load);
  // only what is changed here is written: another tab may have changed the rest
  const set = useMemo(() => (patch: Partial<Settings>) => {
    setSettings((s) => ({ ...s, ...patch }));
    try { localStorage.setItem("settings", JSON.stringify({ ...load(), ...patch })); } catch { /* storage unavailable */ }
  }, []);
  // themes saved in another tab are offered here, too
  useEffect(() => {
    const on = (e: StorageEvent) => { if (e.key === "settings") { const { saved } = load(); setSettings((s) => ({ ...s, saved, themeId: s.themeId.startsWith("my-") && !saved.some((t) => t.id === s.themeId) ? DEFAULT_THEME_ID : s.themeId })); } };
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, []);
  /** For what another tab has changed and stored. */
  const adopt = useMemo(() => (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch })), []);
  return [settings, set, adopt] as const;
}
