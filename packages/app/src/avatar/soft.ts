import { parseHex, type RGB } from "./fur";
/** Soft avatar palette. Keys match Tamias' stored values (`triangle` is shown as "Wedge", `blob` as "Puddle"). */
export const SOFT_SHAPES = { pip: "Pip", cloud: "Cloud", pebble: "Pebble", shaggy: "Shaggy", oval: "Oval", triangle: "Wedge", bloom: "Bloom", blob: "Puddle" } as const;
export const SOFT_COLORS = {
  sky: ["Sky", "#b1dcf2", "#95cce7"], sage: ["Sage", "#c3d9bd", "#9fbd98"],
  lilac: ["Lilac", "#d5c7e8", "#b8a4d1"], peach: ["Peach", "#f0cbbb", "#dca98f"],
  butter: ["Butter", "#ede0ac", "#cfc084"], rose: ["Rose", "#e6c2ce", "#ca9eae"],
} as const;
export type SoftShape = keyof typeof SOFT_SHAPES;
export type SoftColor = keyof typeof SOFT_COLORS;
export const isSoftShape = (v: unknown): v is SoftShape => typeof v === "string" && Object.hasOwn(SOFT_SHAPES, v);
export const isSoftColor = (v: unknown): v is SoftColor => typeof v === "string" && Object.hasOwn(SOFT_COLORS, v);

const hueOf = ([r, g, b]: RGB): { h: number; s: number } => {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return { h: 0, s: 0 };
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: d / (1 - Math.abs(max + min - 255) / 255) / 255 };
};
/** The soft colour whose hue is closest to a project colour (the swatches are pastels, so lightness is ignored): the default when the user has not picked one. Greys and unparseable colours give sky. */
export function defaultSoftColorFor(color: string | null | undefined): SoftColor {
  const rgb = parseHex(color);
  if (!rgb) return "sky";
  const want = hueOf(rgb);
  if (want.s < 0.12) return "sky";
  let best: SoftColor = "sky", bestD = Infinity;
  for (const k of Object.keys(SOFT_COLORS) as SoftColor[]) {
    const sw = parseHex(SOFT_COLORS[k][1]);
    if (!sw) continue;
    const diff = Math.abs(hueOf(sw).h - want.h), d = Math.min(diff, 360 - diff);
    if (d < bestD) { best = k; bestD = d; }
  }
  return best;
}
