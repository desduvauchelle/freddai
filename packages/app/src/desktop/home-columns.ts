import { createHomeViewOption } from "./home-view-store";

/** Project cards per row on the dashboard. "auto" keeps the responsive auto-fill grid. */
export type HomeColumns = "auto" | 2 | 3 | 4 | 5 | 6;
export const HOME_COLUMNS_KEY = "freddai.home.columns";
export const HOME_COLUMNS_OPTIONS: readonly HomeColumns[] = ["auto", 2, 3, 4, 5, 6];
/** Narrowest a card may get before the grid drops columns (px). */
export const HOME_COLUMN_MIN_WIDTH = 180;
/** Must match `.home-tiles { gap }` in home.css. */
export const HOME_GRID_GAP = 8;

/** Anything missing, unknown or malformed falls back to "auto" (today's layout). */
export const clampColumns = (value: unknown): HomeColumns =>
  typeof value === "number" && Number.isInteger(value) && value >= 2 && value <= 6 ? (value as HomeColumns) : "auto";

const columnsOption = createHomeViewOption<HomeColumns>(HOME_COLUMNS_KEY, clampColumns);
export const readColumns = columnsOption.read;
/** Shared store: the titlebar menu and the dashboard see the same value. */
export const useHomeColumns = columnsOption.use;

/**
 * N equal columns filling the width, but never narrower than HOME_COLUMN_MIN_WIDTH: auto-fill with a per-column
 * minimum of one Nth of the row (less half a pixel so rounding cannot drop a column), floored at the minimum.
 */
export function columnsTemplate(columns: HomeColumns): string | undefined {
  if (columns === "auto") return undefined;
  return `repeat(auto-fill, minmax(max(${HOME_COLUMN_MIN_WIDTH}px, calc((100% - ${(columns - 1) * HOME_GRID_GAP}px) / ${columns} - 0.5px)), 1fr))`;
}
