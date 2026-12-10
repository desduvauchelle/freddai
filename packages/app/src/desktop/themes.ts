import { tweakcnThemes, type ThemePalette } from "./themes-tweakcn.generated";

export const THEME_STORAGE_KEY = "freddai.theme";
export type { ThemePalette };
type Palettes = { light: ThemePalette; dark: ThemePalette };
const pal = (background: string, sidebar: string, primary: string, secondary: string, accent: string, border: string): ThemePalette => ({ background, sidebar, primary, secondary, accent, border, charts: [] });
const defaultLight = pal("#fafafa", "#ffffff", "#393947", "#f0f0f3", "#e9e9ef", "#d8d8e0");
const porcelain = { id: "porcelain", name: "Porcelain", description: "Always light, with soft white surfaces", palette: { light: defaultLight, dark: defaultLight } } as const;
const parchmentLight = pal("#f5f1ea", "#ffffff", "#322c25", "#f0ebe3", "#ebe5dc", "#e4ded4");
const parchment = { id: "parchment", name: "Parchment", description: "Warm beige canvas with rounded white cards", palette: { light: parchmentLight, dark: parchmentLight } } as const;
export function isAlwaysLight(theme: string | undefined) {
  return theme === "porcelain" || theme === "parchment";
}
export const themes = [
  { id: "freddai", name: "Freddai", description: "The original Freddai palette", palette: { light: defaultLight, dark: pal("#18191c", "#1d1e22", "#e1e1e7", "#25262b", "#2d2e35", "#383940") } },
  { id: "neutral", name: "Neutral", description: "Clean neutral grays", palette: { light: defaultLight, dark: pal("#171717", "#1c1c1c", "#e5e5e5", "#262626", "#262626", "#404040") } },
  { id: "slate", name: "Slate", description: "Cool blue accents", palette: { light: pal("#f5f7fb", "#ffffff", "#1e40af", "#eaf0f8", "#dfe9f6", "#d8d8e0"), dark: pal("#0f172a", "#162033", "#93c5fd", "#1e293b", "#1e293b", "#334155") } },
  { id: "violet", name: "Violet", description: "Soft purple accents", palette: { light: pal("#faf7fd", "#ffffff", "#6d28a0", "#f0eaf7", "#e8def4", "#d8d8e0"), dark: pal("#1c1726", "#241e30", "#c4b5fd", "#30263f", "#30263f", "#49395e") } },
  { id: "rose", name: "Rose", description: "Warm rose accents", palette: { light: pal("#fdf7f8", "#ffffff", "#a32150", "#f8eaf0", "#f4dfe8", "#d8d8e0"), dark: pal("#24191d", "#2c2026", "#fda4af", "#38272f", "#38272f", "#543a46") } },
  { id: "green", name: "Green", description: "Fresh sage and green", palette: { light: pal("#f5faf7", "#ffffff", "#166534", "#e9f2ec", "#dcece2", "#d8d8e0"), dark: pal("#14201c", "#1b2922", "#86efac", "#24352d", "#24352d", "#364d40") } },
  porcelain,
  parchment,
  ...tweakcnThemes,
] as const satisfies readonly { id: string; name: string; description: string; palette: Palettes }[];
export type Theme = typeof themes[number]["id"];
export function isTheme(value: unknown): value is Theme {
  return themes.some(theme => theme.id === value);
}
export function readTheme(storage: Pick<Storage, "getItem">): Theme {
  try {
    const value = storage.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : "freddai";
  } catch {
    return "freddai";
  }
}
