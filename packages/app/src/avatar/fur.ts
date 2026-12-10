/** Fur presets for the pixel mascot. The sprite art is palette-limited, so a recolour is an exact-match swap of the body family. Ported from Tamias (apps/web/src/lib/fur.ts). */
import sheetUrl from "../../../../assets/avatar/tamias_sheet.png?url";

export type Fur = "rust" | "golden" | "ash" | "cocoa" | "midnight";
export type RGB = readonly [number, number, number];
interface FurPreset { label: string; body: RGB; shade: RGB; dark: RGB }

const ORIGINAL = { body: [181, 98, 58], shade: [143, 74, 43], dark: [74, 46, 34] } as const satisfies Pick<FurPreset, "body" | "shade" | "dark">;

export const FUR_PRESETS: Record<Fur, FurPreset> = {
  rust: { label: "Rust", ...ORIGINAL },
  golden: { label: "Golden", body: [222, 163, 66], shade: [176, 121, 40], dark: [96, 64, 28] },
  ash: { label: "Ash", body: [150, 152, 162], shade: [108, 111, 124], dark: [52, 54, 66] },
  cocoa: { label: "Cocoa", body: [121, 78, 56], shade: [88, 54, 38], dark: [46, 28, 22] },
  midnight: { label: "Midnight", body: [70, 78, 120], shade: [46, 52, 88], dark: [24, 26, 48] },
};
export const FUR_ORDER: Fur[] = ["rust", "golden", "ash", "cocoa", "midnight"];
export const SHEET_URL: string = sheetUrl;

export function isFur(value: unknown): value is Fur {
  return typeof value === "string" && Object.hasOwn(FUR_PRESETS, value);
}
/** Parses `#rgb` / `#rrggbb`; anything else (css vars, names) is null. */
export function parseHex(value: string | null | undefined): RGB | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec((value ?? "").trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map(c => c + c).join("") : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
export function nearestOf<K extends string>(color: string | null | undefined, options: readonly (readonly [K, RGB])[], fallback: K): K {
  const rgb = parseHex(color);
  if (!rgb) return fallback;
  let best = fallback, bestD = Infinity;
  for (const [key, c] of options) {
    const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2;
    if (d < bestD) { best = key; bestD = d; }
  }
  return best;
}
/** The fur closest to a project colour: the default when the user has not picked one. Unparseable colours give rust. */
export function defaultFurFor(color: string | null | undefined): Fur {
  return nearestOf(color, FUR_ORDER.map(f => [f, FUR_PRESETS[f].body] as const), "rust");
}
export function furSwatch(fur: Fur): string {
  const [r, g, b] = FUR_PRESETS[fur].body;
  return `rgb(${r} ${g} ${b})`;
}

/** Swaps the original body/shade/dark colours for `fur`'s, in place (RGBA bytes; transparent pixels are skipped). */
export function recolorPixels(px: Uint8ClampedArray | Uint8Array, fur: Fur): void {
  const p = FUR_PRESETS[fur];
  const pairs: [RGB, RGB][] = [[ORIGINAL.body, p.body], [ORIGINAL.shade, p.shade], [ORIGINAL.dark, p.dark]];
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] === 0) continue;
    for (const [from, to] of pairs) {
      if (px[i] === from[0] && px[i + 1] === from[1] && px[i + 2] === from[2]) { px[i] = to[0]; px[i + 1] = to[1]; px[i + 2] = to[2]; break; }
    }
  }
}

const cache = new Map<Fur, Promise<string>>();
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load the avatar sheet (${src})`));
    img.src = src;
  });
}

/** Resolves to an object URL of the sheet recoloured for `fur` (cached per preset). Rust is the original file. */
export function furSheetUrl(fur: Fur): Promise<string> {
  if (fur === "rust") return Promise.resolve(SHEET_URL);
  const hit = cache.get(fur);
  if (hit) return hit;
  const job = (async () => {
    const img = await loadImage(SHEET_URL);
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D is unavailable; cannot recolour the avatar");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    recolorPixels(data.data, fur);
    ctx.putImageData(data, 0, 0);
    const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, "image/png"));
    if (!blob) throw new Error("Could not encode the recoloured avatar sheet");
    return URL.createObjectURL(blob);
  })();
  job.catch(err => { console.error("[avatar] fur recolour failed", fur, err); cache.delete(fur); });
  cache.set(fur, job);
  return job;
}
