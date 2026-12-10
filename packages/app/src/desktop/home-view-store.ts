import { useCallback, useSyncExternalStore } from "react";

const EVENT = "freddai:home-view-option";

/**
 * A persisted dashboard view option shared by every component that reads it (the titlebar's view-options menu and the dashboard itself).
 * Reads localStorage on every snapshot, keeps an in-memory copy when storage is unavailable, and notifies same-window subscribers.
 */
export function createHomeViewOption<T extends string | number | boolean>(key: string, parse: (raw: unknown) => T) {
  let memory: T | null = null;
  const read = (): T => {
    try { const raw = localStorage.getItem(key); return raw == null ? parse(undefined) : parse(JSON.parse(raw)); } catch { return memory ?? parse(undefined); }
  };
  const write = (value: T) => {
    const next = parse(value);
    try { localStorage.setItem(key, JSON.stringify(next)); memory = null; } catch { /* storage unavailable: preference lives for this session only */ memory = next; }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EVENT, { detail: key }));
  };
  const subscribe = (cb: () => void) => {
    if (typeof window === "undefined") return () => {};
    const onStorage = (e: StorageEvent) => { if (e.key === null || e.key === key) cb(); };
    window.addEventListener(EVENT, cb);
    window.addEventListener("storage", onStorage);
    return () => { window.removeEventListener(EVENT, cb); window.removeEventListener("storage", onStorage); };
  };
  const use = (): [T, (value: T) => void] => {
    const value = useSyncExternalStore(subscribe, read, () => parse(undefined));
    const set = useCallback((next: T) => write(next), []);
    return [value, set];
  };
  return { read, write, use };
}
