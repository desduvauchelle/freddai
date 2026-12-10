import { invoke } from "@tauri-apps/api/core";

/** Per-source outcome of one `scout_sync_now` run. `error` set means that source did not sync. */
export interface SyncSourceResult { sourceId: string; fetched: number; newItems: number; error?: string }
/** What the bucket classifier did in one sync; present only when `settings.classifierModel` is on. */
export interface ClassifierSyncResult { model: string; considered: number; assigned: number; unsure: number; refused: number; remaining: number; error: string | null; /** Emails judged from the preview only because the body could not be fetched. */ snippetOnly?: number }
/** Reply of the host command `scout_sync_now` (direct incremental mail sync + deterministic bucket matching). */
export interface SyncResult { syncedAt: number; sources: SyncSourceResult[]; matched: number; proposed: number; executed: number; needsAgent: number; classifier?: ClassifierSyncResult; /** Host-level problems, e.g. "Bucket classifier: ...". */ errors?: string[] }

/** What the Inflow header chip shows. */
export type SyncUi = { phase: "syncing" } | { phase: "done"; result: SyncResult } | { phase: "failed"; message: string };

/** The sync runs this often while the Scout pane is open. */
export const SYNC_INTERVAL_MS = 2 * 60_000;

/** One incremental sync. The host writes scout-inbox.json and the proposals; the caller reloads them afterwards. */
export const scoutSyncNow = async (): Promise<SyncResult> => normalizeSyncResult(await invoke<SyncResult>("scout_sync_now"));

/** One host error entry as text. The host sends strings or objects like `{"error": "...", "itemId": "...", "bucketId": "..."}`; never "[object Object]". */
export function syncErrorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const o = e as { error?: unknown; message?: unknown };
    const text = typeof o.error === "string" ? o.error : typeof o.message === "string" ? o.message : undefined;
    if (text) return text;
    try { return JSON.stringify(e); } catch { return String(e); }
  }
  return String(e);
}
/** Accepts both error shapes of the host reply and returns a result whose `errors` are plain strings. */
export function normalizeSyncResult(r: SyncResult): SyncResult {
  const raw = (r as { errors?: unknown }).errors;
  if (!Array.isArray(raw)) return r;
  return { ...r, errors: raw.map(syncErrorText) };
}

export const newItemCount = (r: SyncResult): number => r.sources.reduce((n, s) => n + s.newItems, 0);
export const failedSources = (r: SyncResult): SyncSourceResult[] => r.sources.filter(s => !!s.error);
