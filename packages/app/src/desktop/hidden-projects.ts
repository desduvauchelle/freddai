import { useEffect, useState } from "react";

/** Per-workspace "show hidden projects" preference on the dashboard, keyed by dashboard group key (e.g. "workspace:<id>"). */
export const SHOW_HIDDEN_KEY = "freddai.home.showHiddenByWorkspace";

export function parseShownGroups(raw: string | null): string[] {
  if (raw == null) return [];
  try { const value: unknown = JSON.parse(raw); return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []; } catch { return []; }
}

export const toggleShownGroup = (shown: readonly string[], key: string): string[] => shown.includes(key) ? shown.filter(k => k !== key) : [...shown, key];

/** A hidden project's card is rendered in a group when the global toggle is on or that group's eye is on. */
export const showsHiddenIn = (showAll: boolean, shown: readonly string[], groupKey: string) => showAll || shown.includes(groupKey);

export function useShownHiddenGroups(): [string[], (key: string) => void] {
  const [shown, setShown] = useState<string[]>(() => { try { return parseShownGroups(localStorage.getItem(SHOW_HIDDEN_KEY)); } catch { return []; } });
  useEffect(() => { try { localStorage.setItem(SHOW_HIDDEN_KEY, JSON.stringify(shown)); } catch { /* storage unavailable: preference stays in memory */ } }, [shown]);
  return [shown, key => setShown(current => toggleShownGroup(current, key))];
}
