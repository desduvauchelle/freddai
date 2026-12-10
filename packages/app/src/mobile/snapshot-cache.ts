import type { CompanionSnapshot, CompanionThread } from './companion';
import { scopedKey } from './outbox';

/**
 * Last good snapshot, list-level data only, so a relaunch can draw the dashboard before the Mac answers.
 * localStorage (not IndexedDB) on purpose: the stripped payload is small (no transcripts) and the read must be
 * synchronous so the first render already has data and never flashes the connecting screen.
 * Keyed through `scopedKey`, so pairing again (new outboxScope) starts from an empty cache.
 */
const CACHE_KEY = 'freddai.companion.snapshotCache';
export const SNAPSHOT_CACHE_VERSION = 1;
const MAX_BYTES = 1_500_000;

type CacheEnvelope = { version: number; savedAt: number; snapshot: CompanionSnapshot };

/** Drops everything that is conversation content: bodies, queued prompts, pending tool input, tasks. */
export function stripSnapshot(snapshot: CompanionSnapshot): CompanionSnapshot {
  const threads: CompanionThread[] = snapshot.threads.map(t => ({
    ...t, messages: [], messagesLoaded: false, historyBefore: null, deliveredRequests: undefined, tasks: undefined, pending: null, queue: undefined, error: null,
  }));
  return {
    projects: snapshot.projects, threads, workspaces: snapshot.workspaces, threadList: snapshot.threadList, hostCapabilities: snapshot.hostCapabilities,
    canReorderProjects: snapshot.canReorderProjects, accounts: snapshot.accounts, modelConfiguration: snapshot.modelConfiguration, taskRouting: snapshot.taskRouting,
  };
}

export function readSnapshotCache(log: (event: string, detail?: Record<string, unknown>) => void = logCacheEvent): CompanionSnapshot | null {
  try {
    const raw = localStorage.getItem(scopedKey(CACHE_KEY));
    if (!raw) return null;
    const env = JSON.parse(raw) as Partial<CacheEnvelope>;
    if (env.version !== SNAPSHOT_CACHE_VERSION || !env.snapshot || !Array.isArray(env.snapshot.projects) || !Array.isArray(env.snapshot.threads)) {
      log('companion.cache_dropped', { reason: 'version-or-shape', version: env.version ?? null });
      clearSnapshotCache();
      return null;
    }
    return env.snapshot;
  } catch (e) {
    log('companion.cache_dropped', { reason: 'unreadable', error: e instanceof Error ? e.message : String(e) });
    clearSnapshotCache();
    return null;
  }
}

let lastWritten = '';
/** Writes only when the stripped payload changed. Failures are logged by name, never thrown. */
export function writeSnapshotCache(snapshot: CompanionSnapshot, log: (event: string, detail?: Record<string, unknown>) => void = logCacheEvent) {
  try {
    const stripped = stripSnapshot(snapshot);
    const encode = (s: CompanionSnapshot) => JSON.stringify({ version: SNAPSHOT_CACHE_VERSION, savedAt: Date.now(), snapshot: s } satisfies CacheEnvelope);
    let body = encode(stripped);
    let trimmed: Record<string, unknown> | null = null;
    if (body.length > MAX_BYTES) {
      // A big account must still get a cache: keep every project and the most recent threads that fit, and say so.
      const bytes = body.length;
      const byRecent = [...stripped.threads].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
      let keep = byRecent.length;
      while (body.length > MAX_BYTES && keep > 0) { keep = Math.floor(keep / 2); body = encode({ ...stripped, threads: byRecent.slice(0, keep) }); }
      trimmed = { bytes, keptThreads: keep, totalThreads: byRecent.length, finalBytes: body.length };
      if (body.length > MAX_BYTES) { log('companion.cache_write_failed', { reason: 'too-large', bytes: body.length }); return; }
    }
    const signature = body.replace(/"savedAt":\d+,/, '');
    if (signature === lastWritten) return;
    if (trimmed) log('companion.cache_trimmed', trimmed);
    localStorage.setItem(scopedKey(CACHE_KEY), body);
    lastWritten = signature;
  } catch (e) { log('companion.cache_write_failed', { reason: 'storage', error: e instanceof Error ? e.message : String(e) }); }
}

export function clearSnapshotCache() { lastWritten = ''; try { localStorage.removeItem(scopedKey(CACHE_KEY)); } catch { /* Nothing to clear. */ } }

function logCacheEvent(event: string, detail?: Record<string, unknown>) { console.warn('[companion-cache]', JSON.stringify({ event, ...detail })); }
