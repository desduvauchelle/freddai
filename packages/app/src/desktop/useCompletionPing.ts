import { useEffect, useRef, useState } from "react";

export const COMPLETION_PING_MS = 2500;
type Row = { id: string; status: string };
const inProgress = (s: string | undefined) => s === "running" || s === "starting";

/** Ids that moved from in-progress to done between two snapshots. `prev === null` is the first snapshot: never pings. Unseen threads never ping. */
export function diffCompletions(prev: ReadonlyMap<string, string> | null, next: readonly Row[]): string[] {
  if (!prev) return [];
  return next.filter(t => t.status === "done" && inProgress(prev.get(t.id))).map(t => t.id);
}

/** Pure expiry: drops entries older than `ttl` at `now`. Returns the same map when nothing expired. */
export function expireCompletions(map: ReadonlyMap<string, number>, now: number, ttl = COMPLETION_PING_MS): Map<string, number> {
  const kept = new Map([...map].filter(([, at]) => now - at < ttl));
  return kept.size === map.size ? (map as Map<string, number>) : kept;
}

/** Tracks threads that just finished (raw status running/starting -> done). Entries expire after 2.5s. No pings on first snapshot. */
export function useCompletionPing(threads: readonly Row[] | undefined): ReadonlyMap<string, number> {
  const prev = useRef<Map<string, string> | null>(null);
  const [justCompleted, setJustCompleted] = useState<ReadonlyMap<string, number>>(() => new Map());
  useEffect(() => {
    if (!threads) return;
    const ids = diffCompletions(prev.current, threads);
    prev.current = new Map(threads.map(t => [t.id, t.status]));
    if (!ids.length) return;
    const at = Date.now();
    setJustCompleted(m => { const n = new Map(m); for (const id of ids) n.set(id, at); return n; });
  }, [threads]);
  useEffect(() => {
    if (!justCompleted.size) return;
    const oldest = Math.min(...justCompleted.values());
    const timer = setTimeout(() => setJustCompleted(m => expireCompletions(m, Date.now())), Math.max(0, oldest + COMPLETION_PING_MS - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [justCompleted]);
  return justCompleted;
}
