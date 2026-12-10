import { useSyncExternalStore } from "react";

/** How many columns the Overview's project cards use at most. "auto" fits as many as the width allows. Remembered across launches. */
export const SCOUT_OVERVIEW_COLUMNS_KEY = "freddai.scout.overviewColumns";

export const COLUMN_CHOICES = [2, 3, 4, 5, 6] as const;
export type ColumnsPreference = "auto" | (typeof COLUMN_CHOICES)[number];

const parse = (raw: string | null): ColumnsPreference => {
  if (raw === null) return "auto";
  const n = Number(raw);
  return (COLUMN_CHOICES as readonly number[]).includes(n) && String(n) === raw ? (n as ColumnsPreference) : "auto";
};

/** Invalid, missing or unreadable stored values fall back to "auto". */
export function readColumnsPreference(storage: Pick<Storage, "getItem">): ColumnsPreference {
  try { return parse(storage.getItem(SCOUT_OVERVIEW_COLUMNS_KEY)); } catch { return "auto"; }
}

export function writeColumnsPreference(storage: Pick<Storage, "setItem">, value: ColumnsPreference): void {
  try { storage.setItem(SCOUT_OVERVIEW_COLUMNS_KEY, String(value)); } catch { /* storage unavailable: preference stays in memory */ }
}

export const OVERVIEW_COLUMNS_EVENT = "scout:overview-columns";

const readFromLocalStorage = (): ColumnsPreference => typeof localStorage === "undefined" ? "auto" : readColumnsPreference(localStorage);
const subscribeColumns = (cb: () => void) => {
  window.addEventListener(OVERVIEW_COLUMNS_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => { window.removeEventListener(OVERVIEW_COLUMNS_EVENT, cb); window.removeEventListener("storage", cb); };
};
const setColumns = (next: ColumnsPreference) => {
  if (typeof localStorage !== "undefined") writeColumnsPreference(localStorage, next);
  window.dispatchEvent(new Event(OVERVIEW_COLUMNS_EVENT));
};

/** The shared Overview columns preference: every consumer (the Overview grid, the titlebar menu) re-renders when any of them changes it. */
export function useOverviewColumns(): [ColumnsPreference, (next: ColumnsPreference) => void] {
  return [useSyncExternalStore(subscribeColumns, readFromLocalStorage, () => "auto" as ColumnsPreference), setColumns];
}
