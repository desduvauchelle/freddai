/**
 * Launch cache (desktop + satellite Mac): the last known content on disk, so a relaunch paints the previous Home / thread
 * lists / open conversations at once instead of an empty shell, and then refreshes in the background.
 *
 * Cached data is a VIEW LAYER only. It never enters the raw snapshot, is never reported as a held transcript, and is never merged
 * with host messages: the host's transcript replaces a cached one wholesale, and the host's first full snapshot decides which threads exist.
 * Writes only ever come from host-delivered state (`observeHost`, commander refreshes that succeeded), never from hydrated state.
 *
 * Storage is the encrypted, bounded `view_cache_*` store (src/cache). Failures are loud: one named event, never one per render.
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  clearAllViewCaches, commanderKey, markPrivateThreadForCache, companionScope, createDebouncedWriter, createViewCache, desktopScope, listKey, retainViewCacheScopes, threadKey, uiKey,
  type ViewCache, type ViewCacheErrorHandler, type ViewCacheInvoke,
} from "../cache";
import { navTimingEmit } from "../diagnostics/nav-timing";
import type { Database, Message, Schedule, Session, ThreadQueue } from "./types";
import { exportScrollPositions, importScrollPositions, resetScrollMemory } from "./scroll-memory";
import { readCommanderStore, resetCommanderStore, seedCommanderStore, subscribeCommanderStore, type CommanderSeed } from "./commander/useCommander";
import type { RetainedSession } from "./transcript-retention";

export const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const WRITE_DEBOUNCE_MS = 1000;
export const HYDRATE_BUDGET_MS = 400;
export const LIST_CHUNK_SESSIONS = 250;
export const LIST_CHUNK_BYTES = 2 * 1024 * 1024;
export const THREAD_MAX_MESSAGES = 200;
export const THREAD_MAX_BYTES = Math.floor(1.5 * 1024 * 1024);
const CHIEF_ID = "chief";
const EAGER_THREADS = 3;
const RECENT_MAX = 8;

/** A session restored from disk: shown with its last known messages and the "Updating…" marker until the host answers. Client only, never sent. */
export type DiskSession = RetainedSession & { transcriptSource?: "disk" };

// ------------------------------------------------------------------ identity / scope

export type ScopeResult = { scope: string } | { disabled: string };
/**
 * The cache scope comes from the native side (`view_cache_identity`): on the main app the install's stable data-root id, on a satellite Mac
 * this Mac's pairing device id plus a hash of the paired host's certificate (the snapshot `hostId` is per boot and is NOT used).
 * No identity means no cache: the caller logs `view_cache.disabled` and nothing is read or written.
 */
export async function resolveViewCacheScope(invoke: ViewCacheInvoke): Promise<ScopeResult> {
  let raw: unknown;
  try { raw = await invoke("view_cache_identity"); } catch (error) { return { disabled: `identity_unavailable: ${reasonOf(error)}` }; }
  const id = raw as { kind?: unknown; id?: unknown; deviceId?: unknown; hostId?: unknown } | null;
  try {
    if (id?.kind === "local" && typeof id.id === "string" && id.id) return { scope: desktopScope(id.id) };
    if (id?.kind === "satellite" && typeof id.deviceId === "string" && typeof id.hostId === "string") return { scope: companionScope(id.deviceId, id.hostId) };
  } catch (error) { return { disabled: `identity_invalid: ${reasonOf(error)}` }; }
  return { disabled: "identity_missing" };
}

function reasonOf(error: unknown): string {
  if (typeof error === "string") return error.slice(0, 200);
  if (error && typeof error === "object" && "kind" in error) return `${String((error as { kind: unknown }).kind)}:${String((error as { reason?: unknown }).reason ?? "")}`.slice(0, 200);
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}
const isUnavailable = (error: unknown) => !!error && typeof error === "object" && (error as { kind?: unknown }).kind === "unavailable";

// ------------------------------------------------------------------ list (Home / sidebar / thread lists / projects, no messages)

const clip = (text: string | null | undefined, max: number): string | null | undefined => (typeof text === "string" && text.length > max ? text.slice(0, max) : text);

function stripPending(pending: Session["pending"]): Session["pending"] {
  if (!pending) return pending;
  if (JSON.stringify(pending).length <= 4000) return pending;
  const { request, freddai } = pending;
  return { id: pending.id, method: pending.method, request_id: pending.request_id, ...(request ? { request: { subtype: request.subtype, tool_name: request.tool_name, input: {} } } : {}), ...(freddai ? { freddai } : {}) };
}
const OPTION_KEYS = ["board", "auto_dispatch", "agent", "permission_mode", "scheduled", "routine_turn", "worktree", "model", "effort", "speed"] as const;
function stripOptions<T extends object | undefined>(options: T): T {
  if (!options) return options;
  const out: Record<string, unknown> = {};
  for (const key of OPTION_KEYS) if (key in options) out[key] = (options as Record<string, unknown>)[key];
  return out as T;
}
/** One session as the list needs it: titles, status, counts, timestamps, project membership. No messages, tool or reasoning payloads, attachments. */
export function stripSessionForList(s: Session): Session {
  const { transcriptStale: _stale, transcriptSource: _source, ...rest } = s as DiskSession;
  const out: Session = { ...rest, messages: [], transcriptLoaded: false, pending: stripPending(s.pending), ...(s.options ? { options: stripOptions(s.options) } : {}) };
  delete out.historyBefore;
  if (s.summary) {
    const d = s.summary.last_assistant_digest;
    out.summary = { ...s.summary, first_user_text: clip(s.summary.first_user_text, 400) ?? null, last_assistant_text: clip(s.summary.last_assistant_text, 400) ?? null,
      ...(d ? { last_assistant_digest: { status: clip(d.status, 600), decide: clip(d.decide, 600), you_check: clip(d.you_check, 600), tldr: clip(d.tldr, 600) } } : {}) };
  }
  if (s.tasks) out.tasks = s.tasks.map(t => ({ id: t.id, description: clip(t.description, 200) ?? "", kind: t.kind, status: t.status, summary: clip(t.summary, 300) }));
  return out;
}
function stripSchedule(s: Schedule): Schedule {
  return { ...s, prompt: clip(s.prompt, 1500) ?? "", options: stripOptions(s.options) ?? {}, runs: s.runs.slice(-10) };
}
function stripQueue(q: ThreadQueue): ThreadQueue {
  return { ...q, messages: q.messages.map(m => ({ ...m, prompt: clip(m.prompt, 1000) ?? "", options: stripOptions(m.options) ?? {} })) };
}

type ListBase = Omit<Database, "sessions">;
type ListManifest = { stamp: string; chunks: number; sessionCount: number; base: ListBase };
type ListChunk = { stamp: string; i: number; sessions: Session[] };
export type CachedList = { base: ListBase; sessions: Session[] };

/** Everything but the sessions, trimmed: accounts, projects, preferences, schedules, queues. Dropped on purpose: vault handoffs and the host update flag (time-bound). */
export function stripBaseForList(db: Database): ListBase {
  const { sessions: _sessions, vault_handoffs: _handoffs, host_update_pending: _update, schedules, queues, ...rest } = db;
  return { ...rest, ...(schedules ? { schedules: schedules.map(stripSchedule) } : {}), ...(queues ? { queues: queues.map(stripQueue) } : {}) };
}

/** Fixed-size chunks (by count and by serialized size), so a 2,000-session list can never approach the 4 MiB per-entry limit. */
export function chunkSessions(sessions: readonly Session[]): Session[][] {
  const chunks: Session[][] = [];
  let current: Session[] = [], bytes = 0;
  for (const s of sessions) {
    const size = JSON.stringify(s).length;
    if (current.length && (current.length >= LIST_CHUNK_SESSIONS || bytes + size > LIST_CHUNK_BYTES)) { chunks.push(current); current = []; bytes = 0; }
    current.push(s); bytes += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

const newStamp = (now: number) => `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Writes chunks under a fresh stamp, then the manifest. A crash in between leaves chunks the old manifest does not match
 * (ignored on read: the list is then a miss, never a mixed state). Returns false when any put failed (no manifest is written then).
 */
export async function writeList(cache: ViewCache, db: Database, opts: { now?: number; previousChunks?: number; failures: () => number }): Promise<{ chunks: number; stamp: string } | null> {
  const stamp = newStamp(opts.now ?? Date.now());
  // Private (incognito) threads are never written, not even as a list row.
  const listed = db.sessions.filter(s => !s.private);
  const chunks = chunkSessions(listed.map(stripSessionForList));
  const failedBefore = opts.failures();
  await Promise.all(chunks.map((sessions, i) => cache.put<ListChunk>(`${listKey()}:${i}`, { stamp, i, sessions })));
  if (opts.failures() !== failedBefore) return null;
  await cache.put<ListManifest>(listKey(), { stamp, chunks: chunks.length, sessionCount: listed.length, base: stripBaseForList(db) });
  if (opts.failures() !== failedBefore) return null;
  for (let i = chunks.length; i < (opts.previousChunks ?? 0); i++) void cache.remove(`${listKey()}:${i}`);
  return { chunks: chunks.length, stamp };
}

async function getFresh<T>(cache: ViewCache, key: string): Promise<T | null> {
  const value = await cache.get<T>(key, { maxAgeMs: CACHE_MAX_AGE_MS });
  if (value === null) void cache.remove(key); // expired (or absent: harmless): never keep an entry past its age
  return value;
}

/** The cached list, or null when absent, expired, or any chunk is missing / carries another stamp than the manifest. */
export async function readList(cache: ViewCache, onIncomplete?: (reason: string) => void): Promise<CachedList | null> {
  const manifest = await getFresh<ListManifest>(cache, listKey());
  if (!manifest || typeof manifest.stamp !== "string" || !Number.isInteger(manifest.chunks) || manifest.chunks < 0 || manifest.chunks > 1000) return null;
  const chunks = await Promise.all(Array.from({ length: manifest.chunks }, (_, i) => cache.get<ListChunk>(`${listKey()}:${i}`)));
  const sessions: Session[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!chunk || chunk.stamp !== manifest.stamp || chunk.i !== i || !Array.isArray(chunk.sessions)) { onIncomplete?.(chunk ? "stamp_mismatch" : "chunk_missing"); return null; }
    sessions.push(...chunk.sessions);
  }
  if (sessions.length !== manifest.sessionCount) { onIncomplete?.("count_mismatch"); return null; }
  return { base: manifest.base, sessions };
}

// ------------------------------------------------------------------ thread transcripts

export type ThreadEntry = { id: string; messages: Message[]; historyBefore?: string | null; updated: number };

/** The newest messages of a loaded thread within the caps (200 messages, ~1.5 MiB), oldest dropped first; `historyBefore` points at the oldest kept message so "load older" still works. */
export function trimThreadForCache(s: Pick<Session, "id" | "messages" | "historyBefore" | "updated">): ThreadEntry | null {
  const sizes = s.messages.map(m => JSON.stringify(m).length);
  let start = Math.max(0, s.messages.length - THREAD_MAX_MESSAGES);
  let total = 0;
  for (let i = start; i < sizes.length; i++) total += sizes[i];
  while (start < s.messages.length && total > THREAD_MAX_BYTES) total -= sizes[start++];
  const messages = s.messages.slice(start);
  if (!messages.length) return null;
  const dropped = start > 0;
  return { id: s.id, messages, updated: s.updated, ...(dropped ? { historyBefore: messages[0].id } : s.historyBefore !== undefined ? { historyBefore: s.historyBefore } : {}) };
}

/** Puts held (disk) transcripts under stripped sessions: view layer only; reference-stable per input session. */
export function overlayDiskTranscripts(sessions: readonly Session[], held: ReadonlyMap<string, ThreadEntry>, memo: WeakMap<Session, { entry: ThreadEntry; result: Session }>): Session[] {
  if (!held.size) return sessions as Session[];
  let changed = false;
  const out = sessions.map(s => {
    if (s.transcriptLoaded === true || s.messages.length > 0) return s;
    const entry = held.get(s.id);
    if (!entry) return s;
    const hit = memo.get(s);
    if (hit && hit.entry === entry) return hit.result;
    const result: DiskSession = { ...s, messages: entry.messages, ...(entry.historyBefore !== undefined ? { historyBefore: entry.historyBefore } : {}), transcriptStale: true, transcriptSource: "disk" };
    memo.set(s, { entry, result });
    changed = true;
    return result;
  });
  return changed || out.some((s, i) => s !== sessions[i]) ? out : (sessions as Session[]);
}

// ------------------------------------------------------------------ commander

type CommanderEntry = CommanderSeed;
const TODO_HISTORY = 5;
function commanderForCache(seed: CommanderSeed): CommanderEntry {
  const todos = seed.todos.slice(0, 200).map(t => ({ ...t, history: t.history.slice(-TODO_HISTORY) }));
  const entry: CommanderEntry = { state: seed.state, proposals: seed.proposals.slice(0, 200), todos };
  return JSON.stringify(entry).length > 1024 * 1024 ? { ...entry, todos: [] } : entry;
}

// ------------------------------------------------------------------ controller

export type Hydrated = { list: CachedList | null; transcripts: Map<string, ThreadEntry>; commander: CommanderEntry | null; ms: number; bytes: number; late: boolean };
export type LaunchCacheEvent = { ev: string; [key: string]: unknown };

export type LaunchCacheOptions = {
  invoke: ViewCacheInvoke;
  /** False for detached windows and non-native runs: the controller is inert. */
  enabled?: boolean;
  now?: () => number;
  debounceMs?: number;
  budgetMs?: number;
  /** Purge the scopes of other installs / pairings (main window only). */
  retainOrphans?: boolean;
  emit?: (event: LaunchCacheEvent) => void;
};

/** Registry for `clearLocalViewState`: every in-memory view store registers how to empty itself. */
const localViewStores = new Set<() => void>();
export function registerLocalViewStore(clear: () => void): () => void { localViewStores.add(clear); return () => { localViewStores.delete(clear); }; }

/**
 * Sign-out / account removal / "clear local data": empties every on-disk view cache, the in-memory stores (commander, scroll, retained and
 * hydrated transcripts) and cancels pending writes. The desktop app has no sign-out today (see report); this is the single function to wire to one.
 * Never throws.
 */
export async function clearLocalViewState(invoke: ViewCacheInvoke = tauriInvoke as unknown as ViewCacheInvoke): Promise<void> {
  for (const clear of [...localViewStores]) { try { clear(); } catch { /* clearing must continue */ } }
  resetCommanderStore();
  resetScrollMemory();
  await clearAllViewCaches(invoke);
}

export function createLaunchCache(options: LaunchCacheOptions) {
  const { invoke, enabled = true } = options;
  const now = options.now ?? Date.now;
  const debounceMs = options.debounceMs ?? WRITE_DEBOUNCE_MS;
  const budgetMs = options.budgetMs ?? HYDRATE_BUDGET_MS;
  const emit = options.emit ?? ((e: LaunchCacheEvent) => { try { navTimingEmit(e); } catch { /* diagnostics only */ } });

  let scope: string | null = null;
  let cache: ViewCache | null = null;
  let disabled = false;     // identity unknown or cache unavailable: nothing is read or written
  let cleared = false;
  let failures = 0;
  const reported = new Set<string>();
  const disable = (reason: string) => { if (disabled && reported.has("disabled")) return; disabled = true; if (!started) return; /* disposed mid-read: nothing to report for a controller nobody uses */ reported.add("disabled"); emit({ ev: "view_cache.disabled", reason }); };
  const onError: ViewCacheErrorHandler = (op, error) => {
    failures += 1;
    if (isUnavailable(error)) { disable(`unavailable: ${reasonOf(error)}`); return; }
    if (disabled) return;
    const key = `${op}:${reasonOf(error).split(":")[0]}`;
    if (reported.has(key)) return;
    reported.add(key);
    emit({ ev: "view_cache.error", op, reason: reasonOf(error) });
  };

  const held = new Map<string, ThreadEntry>();
  const overlayMemo = new WeakMap<Session, { entry: ThreadEntry; result: Session }>();
  const known = new Set<string>();
  const messageRefs = new Map<string, Message[]>();
  const threadWriters = new Map<string, ReturnType<typeof createDebouncedWriter<Session>>>();
  let previousOpen = new Set<string>();
  let lastRaw: Database | null = null;
  let lastChunks = 0;
  let lastScroll = "";
  let recentIds: string[] = [];
  let recentWriter: ReturnType<typeof createDebouncedWriter<string[]>> | null = null;
  let listWriter: ReturnType<typeof createDebouncedWriter<Database>> | null = null;
  let commanderWriter: ReturnType<typeof createDebouncedWriter<CommanderEntry>> | null = null;
  let scrollWriter: ReturnType<typeof createDebouncedWriter<Record<string, unknown>>> | null = null;
  let unsubscribeCommander: (() => void) | null = null;
  let unregisterStore: (() => void) | null = null;
  let detachPageListeners: (() => void) | null = null;
  let hydrateInFlight: Promise<Hydrated | null> | null = null;
  let started = false;

  const active = () => !!cache && !disabled && !cleared;

  function threadWriter(id: string) {
    let w = threadWriters.get(id);
    if (!w) {
      w = createDebouncedWriter<Session>({ put: (async (_key: string, session: Session) => { if (!active()) return; const entry = trimThreadForCache(session); if (entry) await cache!.put(threadKey(id), entry); else await cache!.remove(threadKey(id)); }) as ViewCache["put"] }, threadKey(id), debounceMs);
      threadWriters.set(id, w);
    }
    return w;
  }

  function forgetThread(id: string) {
    threadWriters.get(id)?.cancel(); threadWriters.delete(id);
    messageRefs.delete(id); held.delete(id); known.delete(id);
    if (recentIds.includes(id)) { recentIds = recentIds.filter(x => x !== id); recentWriter?.write(recentIds); }
    if (cache && !disabled) void cache.remove(threadKey(id));
  }

  async function flush(): Promise<void> {
    if (!active()) return;
    await Promise.all([listWriter?.flush(), commanderWriter?.flush(), scrollWriter?.flush(), recentWriter?.flush(), ...[...threadWriters.values()].map(w => w.flush())]);
  }
  function cancelWrites() {
    listWriter?.cancel(); commanderWriter?.cancel(); scrollWriter?.cancel(); recentWriter?.cancel();
    for (const w of threadWriters.values()) w.cancel();
  }

  function persistScroll() {
    if (!active()) return;
    const positions = exportScrollPositions();
    const text = JSON.stringify(positions);
    if (text === lastScroll || text === "{}") return;
    lastScroll = text;
    scrollWriter?.write(positions as Record<string, unknown>);
  }

  async function readEverything(): Promise<Hydrated> {
    const t0 = now();
    const c = cache!;
    const [list, commander, scroll, stats] = await Promise.all([
      readList(c, reason => emit({ ev: "view_cache.list_incomplete", reason })),
      getFresh<CommanderEntry>(c, commanderKey(CHIEF_ID)),
      getFresh<Record<string, unknown>>(c, uiKey("scroll")),
      c.stats(),
    ]);
    if (scroll) importScrollPositions(scroll);
    const transcripts = new Map<string, ThreadEntry>();
    // The threads that will be shown first: Master Chief's, and the ones viewed last (`ui:recent`, newest first). Older ones hydrate on demand.
    const recent = await getFresh<string[]>(c, uiKey("recent"));
    const ids = [...new Set([...(commander?.state?.thread_id ? [commander.state.thread_id] : []), ...(Array.isArray(recent) ? recent.filter(x => typeof x === "string") : []).slice(0, EAGER_THREADS)])];
    await Promise.all(ids.map(async id => { const entry = await getFresh<ThreadEntry>(c, threadKey(id)); if (entry && entry.messages?.length) transcripts.set(id, entry); }));
    if (Array.isArray(recent)) recentIds = recent.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX);
    return { list, transcripts, commander, ms: Math.round(now() - t0), bytes: stats.bytes, late: false };
  }

  function writeCommander() {
    if (!active() || !commanderWriter) return;
    const snap = readCommanderStore(undefined);
    if (!snap || snap.fromCache || snap.error || !snap.state) return; // only host-delivered, healthy state is written
    commanderWriter.write(commanderForCache({ state: snap.state, proposals: snap.proposals, todos: snap.todos }));
  }

  return {
    get scope() { return scope; },
    get disabled() { return disabled; },
    get started() { return started; },

    /** Resolves the scope, then reads the cache within the time budget. `onLate` receives a read that finished after the budget (apply only where the host has not answered). */
    start(onLate?: (hydrated: Hydrated) => void): Promise<Hydrated | null> {
      if (!enabled) return Promise.resolve(null);
      if (started && hydrateInFlight) return hydrateInFlight;
      started = true; cleared = false;
      hydrateInFlight = (async () => {
        const t0 = now();
        const resolved = await resolveViewCacheScope(invoke);
        if ("disabled" in resolved) { disable(resolved.disabled); return null; }
        scope = resolved.scope;
        cache = createViewCache(invoke, scope, { onError, now });
        listWriter = createDebouncedWriter<Database>({ put: (async (_key: string, db: Database) => { if (!active()) return; const r = await writeList(cache!, db, { now: now(), previousChunks: lastChunks, failures: () => failures }); if (r) lastChunks = r.chunks; }) as ViewCache["put"] }, listKey(), debounceMs);
        commanderWriter = createDebouncedWriter<CommanderEntry>(cache, commanderKey(CHIEF_ID), debounceMs);
        scrollWriter = createDebouncedWriter<Record<string, unknown>>(cache, uiKey("scroll"), debounceMs);
        recentWriter = createDebouncedWriter<string[]>(cache, uiKey("recent"), debounceMs);
        unsubscribeCommander = subscribeCommanderStore(writeCommander);
        unregisterStore = registerLocalViewStore(() => { cleared = true; cancelWrites(); held.clear(); known.clear(); messageRefs.clear(); });
        if (typeof window !== "undefined" && typeof document !== "undefined") {
          const onHide = () => { if (document.visibilityState === "hidden") void flush(); };
          const onPageHide = () => { void flush(); };
          document.addEventListener("visibilitychange", onHide);
          window.addEventListener("pagehide", onPageHide);
          detachPageListeners = () => { document.removeEventListener("visibilitychange", onHide); window.removeEventListener("pagehide", onPageHide); };
        }
        if (options.retainOrphans) void retainViewCacheScopes(invoke, [scope]);
        const read = readEverything().then(h => { if (h.list) h.list.sessions.forEach(s => known.add(s.id)); h.transcripts.forEach((_, id) => known.add(id)); return h; });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), budgetMs); });
        const first = await Promise.race([read, timeout]);
        clearTimeout(timer);
        if (first === "timeout") {
          emit({ ev: "view_cache.hydrate_timeout", ms: Math.round(now() - t0) });
          void read.then(h => { if (!disabled && !cleared) { onLate?.({ ...h, late: true }); } }, () => {});
          return null;
        }
        if (disabled) return null;
        emit({ ev: "view_cache.hydrate", ms: Math.round(now() - t0), list: !!first.list, threads: first.transcripts.size, bytes: first.bytes });
        return first;
      })();
      return hydrateInFlight;
    },

    /** Cached transcript for a thread opened before the host answered (null: not cached, normal loading state). */
    async hydrateThread(id: string): Promise<ThreadEntry | null> {
      if (!active()) return null;
      const entry = await getFresh<ThreadEntry>(cache!, threadKey(id));
      if (!entry || !entry.messages?.length || !active()) return null;
      known.add(id);
      return entry;
    },

    /** Called with every host-delivered raw snapshot (never with hydrated state). */
    observeHost(raw: Database, openIds: readonly string[]): void {
      if (!active()) return;
      // A private thread is invisible to the cache: no row, no transcript, no "recent" entry. Anything already known for it is dropped.
      for (const s of raw.sessions) if (s.private) { markPrivateThreadForCache(s.id); if (known.has(s.id) || held.has(s.id) || messageRefs.has(s.id) || threadWriters.has(s.id)) forgetThread(s.id); }
      const present = new Map(raw.sessions.filter(s => !s.private).map(s => [s.id, s] as const));
      for (const id of [...known]) if (!present.has(id)) forgetThread(id);
      for (const [id, s] of present) {
        known.add(id);
        if (s.deleted_at != null) { if (held.has(id) || messageRefs.has(id)) forgetThread(id); continue; }
        if (s.transcriptLoaded === true) held.delete(id); // the host's transcript replaces the disk one wholesale
      }
      if (raw !== lastRaw) { lastRaw = raw; listWriter?.write(raw); }
      const open = new Set(openIds);
      for (const id of open) {
        const s = present.get(id);
        if (!s || s.transcriptLoaded !== true || s.deleted_at != null || !s.messages.length) continue;
        if (messageRefs.get(id) === s.messages) continue;
        messageRefs.set(id, s.messages);
        threadWriter(id).write(s);
        if (recentIds[0] !== id) { recentIds = [id, ...recentIds.filter(x => x !== id)].slice(0, RECENT_MAX); recentWriter?.write(recentIds); }
      }
      for (const id of previousOpen) if (!open.has(id)) void threadWriters.get(id)?.flush(); // the user left it: write now
      previousOpen = open;
      persistScroll();
    },

    /** Seeds a transcript read from disk; refused when the host has since delivered that thread. */
    hold(id: string, entry: ThreadEntry) { held.set(id, entry); },
    overlay(sessions: readonly Session[]): Session[] { return overlayDiskTranscripts(sessions, held, overlayMemo); },
    heldIds: () => [...held.keys()],
    /** Seeds the commander store with the cached Master Chief state (only while that store holds nothing from the host). */
    seedCommander(entry: CommanderEntry): boolean { return seedCommanderStore(undefined, entry); },
    forgetThread,
    persistScroll,
    flush,
    /** Pending writes of a purged / emptied cache are dropped. */
    clear: async () => { cleared = true; cancelWrites(); held.clear(); known.clear(); messageRefs.clear(); if (cache) await cache.clearScope(); },
    dispose(): void {
      void flush();
      unsubscribeCommander?.(); unsubscribeCommander = null;
      unregisterStore?.(); unregisterStore = null;
      detachPageListeners?.(); detachPageListeners = null;
      started = false; hydrateInFlight = null;
    },
  };
}
export type LaunchCache = ReturnType<typeof createLaunchCache>;
