import type { Source } from "./types";

/** An inbox whose last good sync is older than this is reported as stale, never as "All clear". The pane syncs every 2 minutes while open. */
export const STALE_SYNC_MS = 6 * 60 * 60_000;

export type SyncHealth =
  | { kind: "ok" }
  /** The last sync of this inbox failed. `error` is the host's full error text, `at` when it failed. */
  | { kind: "failed"; error?: string; at?: number }
  /** Marked live but never pulled mail (or not for longer than STALE_SYNC_MS). `since` is the last good sync, when known. */
  | { kind: "stale"; since?: number };

type HealthInput = Pick<Source, "kind" | "syncState" | "lastSyncedAt" | "lastError" | "lastErrorAt">;

/** What an inbox card or Sources row must say about its sync. A paused inbox is not judged here. */
export function syncHealth(s: HealthInput, now: number): SyncHealth {
  if (s.syncState === "error" || s.lastError) return { kind: "failed", error: s.lastError, at: s.lastErrorAt };
  // Only mail inboxes are pulled by the host sync; other kinds are not judged by age.
  if (s.kind !== "gmail") return { kind: "ok" };
  if (s.syncState === "never" || typeof s.lastSyncedAt !== "number") return { kind: "stale" };
  if (now - s.lastSyncedAt > STALE_SYNC_MS) return { kind: "stale", since: s.lastSyncedAt };
  return { kind: "ok" };
}
