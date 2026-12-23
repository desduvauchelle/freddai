// Encrypted disk cache for the companion: list, per-thread transcripts, Master Chief state and UI position, all under one scope per pairing.
import { clearAllViewCaches, commanderKey, companionScope, createDebouncedWriter, createViewCache, listKey, retainViewCacheScopes, threadKey, uiKey, type DebouncedWriter, type ViewCache, type ViewCacheInvoke } from '../cache';
import { navTimingEmit } from '../diagnostics/nav-timing';
import { navflash } from './navflash'; // navflash: temporary diagnostics
import type { CompanionSnapshot, CompanionThread } from './companion';
import { listForDisk, newerTranscript, transcriptForDisk, type CachedTranscript } from './cached-view';
import type { CommanderSeed } from './commander/useCommanderData';

export const OUTBOX_SCOPE_KEY = 'freddai.companion.outboxScope';
export const WRITE_DEBOUNCE_MS = 2000;
export const SCROLL_MAP_MAX = 200;
/** A thread or Master Chief left open less than this long ago is reopened on relaunch. */
export const RESTORE_WINDOW_MS = 30 * 60_000;

/** The cache scope of the current pairing: `outboxScope` is regenerated on every pairing, so re-pairing isolates everything (as drafts and the outbox already are). */
export function currentViewScope(storage: Pick<Storage, 'getItem'> = localStorage): string {
  let id: string | null = null;
  try { id = storage.getItem(OUTBOX_SCOPE_KEY); } catch { /* No storage: unscoped. */ }
  return companionScope(id || 'unscoped', 'paired-mac');
}

export type CompanionNav = { /** Thread open when last written (null = none). */ thread: string | null; chief: boolean; at: number; hidden: boolean };
export type ScrollMap = [string, number][];
export type CommanderCached = CommanderSeed;
export type BootRead = { list: CompanionSnapshot | null; nav: CompanionNav | null; scroll: ScrollMap; commander: CommanderCached | null; transcript: { id: string; value: CachedTranscript } | null; ms: number; bytes: number };

export type CompanionViewCache = {
  readonly scope: string;
  readBoot(): Promise<BootRead>;
  readTranscript(id: string): Promise<CachedTranscript | null>;
  writeList(snapshot: CompanionSnapshot, log?: (event: string, detail: Record<string, unknown>) => void): void;
  /** `now` writes through immediately instead of after the debounce (a send, a confirmed delivery), even when the row object is unchanged. */
  writeTranscript(thread: CompanionThread, options?: { now?: boolean }): void;
  removeTranscript(id: string): void;
  writeCommander(value: CommanderCached): void;
  writeNav(nav: CompanionNav): void;
  writeScroll(map: ScrollMap): void;
  /** Writes every pending debounced entry now (pagehide / hidden). Starts no network work. */
  flush(): Promise<void>;
  dispose(): void;
};

/** FNV-1a over the serialized value: enough to tell "the same content as last time" without keeping the strings. */
function contentHash(value: unknown): string {
  const text = JSON.stringify(value) ?? '';
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

export function createCompanionViewCache(invoke: ViewCacheInvoke, scope: string = currentViewScope()): CompanionViewCache {
  let bytesRead = 0;
  const measured: ViewCacheInvoke = ((cmd: string, args?: Record<string, unknown>) => {
    const out = invoke(cmd, args);
    return cmd === 'view_cache_get' ? out.then(raw => { if (typeof raw === 'string') bytesRead += raw.length; return raw; }) : out;
  }) as ViewCacheInvoke;
  const base: ViewCache = createViewCache(measured, scope);
  /** Content hash of what each key last wrote (or read from) the disk: a write of identical content is skipped, so reopening a thread or a re-sent identical list costs no IPC and no disk write. */
  const onDisk = new Map<string, string>();
  const cache: ViewCache = {
    ...base,
    async get<T>(key: string, opts?: { maxAgeMs?: number }) { const v = await base.get<T>(key, opts); if (v !== null) onDisk.set(key, contentHash(v)); return v; },
    async put<T>(key: string, value: T) {
      const hash = contentHash(value);
      if (onDisk.get(key) === hash) return;
      onDisk.delete(key); // a failed write (reported by the cache) must not count as written
      await base.put(key, value);
      onDisk.set(key, hash);
    },
    async remove(key: string) { onDisk.delete(key); await base.remove(key); },
    async clearScope() { onDisk.clear(); await base.clearScope(); },
  };
  /** Transcript reads: one disk read per thread while the answer cannot have changed. Our own writes are layered on top (`lastValue`), and nothing else writes this scope. */
  const reads = new Map<string, Promise<CachedTranscript | null>>();
  const lastRow = new Map<string, unknown>();
  /** The newest transcript handed to the writers per thread: a read must see it even while its debounced write is still waiting. */
  const lastValue = new Map<string, CachedTranscript>();
  const threadWriters = new Map<string, DebouncedWriter<CachedTranscript>>();
  const nav = createDebouncedWriter<CompanionNav>(cache, uiKey('nav'), WRITE_DEBOUNCE_MS);
  const scroll = createDebouncedWriter<ScrollMap>(cache, uiKey('scroll'), WRITE_DEBOUNCE_MS);
  const commander = createDebouncedWriter<CommanderCached>(cache, commanderKey('chief'), WRITE_DEBOUNCE_MS);
  let listLog: ((event: string, detail: Record<string, unknown>) => void) | undefined;
  // The list writer stores the stripped, trimmed snapshot: build it at write time so a burst of changes costs one serialization.
  const listPut = { scope, put: (key: string, value: CompanionSnapshot) => {
    const { list: out, trimmed } = listForDisk(value);
    if (trimmed) { navTimingEmit({ ev: 'launch_cache.trimmed', ...trimmed }); listLog?.('launch_cache.trimmed', trimmed); }
    return cache.put(key, out);
  } };
  const listWriter = createDebouncedWriter<CompanionSnapshot>(listPut as unknown as Pick<ViewCache, 'put'>, listKey(), WRITE_DEBOUNCE_MS);
  const writerFor = (id: string) => {
    let w = threadWriters.get(id);
    if (!w) { w = createDebouncedWriter<CachedTranscript>(cache, threadKey(id), WRITE_DEBOUNCE_MS); threadWriters.set(id, w); }
    return w;
  };
  return {
    scope,
    async readBoot() {
      const t0 = performance.now();
      bytesRead = 0;
      const [listValue, navValue, scrollValue, commanderValue] = await Promise.all([
        cache.get<CompanionSnapshot>(listKey()), cache.get<CompanionNav>(uiKey('nav')), cache.get<ScrollMap>(uiKey('scroll')), cache.get<CommanderCached>(commanderKey('chief')),
      ]);
      const last = navValue?.thread ?? null;
      if (last) { const read = cache.get<CachedTranscript>(threadKey(last)); reads.set(last, read); }
      const transcript = last ? await reads.get(last)! : null;
      const ms = Math.round(performance.now() - t0);
      const valid = !!listValue && Array.isArray(listValue.projects) && Array.isArray(listValue.threads);
      navTimingEmit({ ev: 'launch_cache.read', ms, hit: valid, bytes: bytesRead });
      return { list: valid ? listValue : null, nav: navValue, scroll: Array.isArray(scrollValue) ? scrollValue : [], commander: commanderValue, transcript: last && transcript && Array.isArray(transcript.messages) ? { id: last, value: transcript } : null, ms, bytes: bytesRead };
    },
    async readTranscript(id) {
      const t0 = performance.now();
      bytesRead = 0;
      let pendingRead = reads.get(id);
      const shared = !!pendingRead;
      if (!pendingRead) { pendingRead = cache.get<CachedTranscript>(threadKey(id)); reads.set(id, pendingRead); }
      const fromDisk = await pendingRead;
      const value = newerTranscript(lastValue.get(id), fromDisk && Array.isArray(fromDisk.messages) ? fromDisk : undefined) ?? fromDisk;
      if (shared) navflash('cache.readTranscript.shared', { thread: id }); // navflash
      const hit = !!value && Array.isArray(value.messages);
      navflash('cache.readTranscript', { scope: scope.slice(0, 24), thread: id, hit, messages: hit ? value!.messages.length : null, lastId: hit ? value!.messages.at(-1)?.id ?? null : null, cachedUpdated: hit ? value!.updated : null }); // navflash
      navTimingEmit({ ev: 'launch_cache.read', ms: Math.round(performance.now() - t0), hit, bytes: bytesRead, thread: true });
      return hit ? value : null;
    },
    writeList(snapshot, log) { listLog = log; listWriter.write(snapshot); },
    writeTranscript(thread, options) {
      if (lastRow.get(thread.id) === thread && !options?.now) return;
      const value = transcriptForDisk(thread);
      navflash('cache.writeTranscript', { scope: scope.slice(0, 24), thread: thread.id, accepted: !!value, loaded: thread.messagesLoaded ?? null, rowMessages: thread.messages.length, writtenMessages: value?.messages.length ?? null, lastId: value?.messages.at(-1)?.id ?? null }); // navflash
      if (!value) return;
      lastRow.set(thread.id, thread);
      lastValue.set(thread.id, value);
      const writer = writerFor(thread.id);
      writer.write(value);
      if (options?.now) void writer.flush();
    },
    removeTranscript(id) {
      threadWriters.get(id)?.cancel(); threadWriters.delete(id); lastRow.delete(id); lastValue.delete(id); reads.delete(id);
      void cache.remove(threadKey(id));
    },
    writeCommander: value => commander.write(value),
    writeNav: value => nav.write(value),
    writeScroll: value => scroll.write(value),
    async flush() { await Promise.all([listWriter.flush(), nav.flush(), scroll.flush(), commander.flush(), ...[...threadWriters.values()].map(w => w.flush())]); },
    dispose() { listWriter.cancel(); nav.cancel(); scroll.cancel(); commander.cancel(); for (const w of threadWriters.values()) w.cancel(); },
  };
}

/** Removes the pre-cache localStorage snapshot (every scope), once, on the first run after the upgrade. */
export function dropLegacySnapshotCaches(storage: Pick<Storage, 'length' | 'key' | 'removeItem'> = localStorage): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (k && (k === LEGACY_SNAPSHOT_KEY || k.startsWith(`${LEGACY_SNAPSHOT_KEY}.`))) doomed.push(k); }
    for (const k of doomed) storage.removeItem(k);
  } catch { /* Nothing to drop. */ }
}
export const LEGACY_SNAPSHOT_KEY = 'freddai.companion.snapshotCache';

/** Boot housekeeping: forget every other pairing's cache and the legacy localStorage snapshot. */
export function pruneCompanionCaches(invoke: ViewCacheInvoke, scope: string): Promise<void> {
  dropLegacySnapshotCaches();
  return retainViewCacheScopes(invoke, [scope]);
}

export { clearAllViewCaches };
