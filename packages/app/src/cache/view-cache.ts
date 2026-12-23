import { navTimingEmit } from "../diagnostics/nav-timing";

/** Same signature as Tauri's `invoke` (and the memory fake). */
export type ViewCacheInvoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export type ViewCacheOp = "get" | "put" | "remove" | "clearScope" | "stats" | "clearAll" | "retainScopes" | "flush";
export type ViewCacheErrorHandler = (op: ViewCacheOp, error: unknown) => void;
export type ViewCacheStats = { entries: number; bytes: number };

export const VIEW_CACHE_VERSION = 1;
type Envelope<T> = { v: number; savedAt: number; data: T };

/** Default: the existing frontend log path (nav-timing sinks), as `ev=view_cache.error`. Never logs keys or values. */
export const defaultViewCacheError: ViewCacheErrorHandler = (op, error) => {
  if (error && typeof error === "object" && (error as { kind?: unknown }).kind === "dropped") {
    try { navTimingEmit({ ev: "view_cache.dropped", op, reason: String((error as { reason?: unknown }).reason ?? "") }); } catch { /* logging must never throw */ }
    return;
  }
  const reason = typeof error === "string" ? error : error && typeof error === "object" && "kind" in error
    ? String((error as { kind: unknown }).kind) + ":" + String((error as { reason?: unknown }).reason ?? "")
    : error instanceof Error ? error.message : String(error);
  try { navTimingEmit({ ev: "view_cache.error", op, reason: reason.slice(0, 300) }); } catch { /* logging must never throw */ }
};

// ---- module registry: per-key write chains, live debounced writers, sign-out generation ----

type QueuedWrite = { job: () => Promise<void>; waiters: Array<() => void> };
type KeySlot = { scope: string; running: boolean; queued: QueuedWrite | null; idleWaiters: Array<() => void> };
type LiveWriter = { scope: string | undefined; cancel: () => void };

let generation = 0;
const slots = new Map<string, KeySlot>();
const liveWriters = new Set<LiveWriter>();
const slotId = (scope: string, key: string) => `${scope}\u0000${key}`;

async function drain(id: string, slot: KeySlot, first: QueuedWrite): Promise<void> {
  let cur: QueuedWrite | null = first;
  while (cur) {
    try { await cur.job(); } catch { /* jobs report their own errors */ }
    cur.waiters.forEach(w => w());
    cur = slot.queued;
    slot.queued = null;
  }
  slot.running = false;
  if (slots.get(id) === slot) slots.delete(id);
  slot.idleWaiters.splice(0).forEach(w => w());
}

/** Applies writes for one (scope,key) in call order. A write queued behind an in-flight one is replaced by a newer one (latest wins). */
function enqueueWrite(scope: string, key: string, job: () => Promise<void>): Promise<void> {
  return new Promise<void>(resolve => {
    const id = slotId(scope, key);
    let slot = slots.get(id);
    if (!slot) { slot = { scope, running: false, queued: null, idleWaiters: [] }; slots.set(id, slot); }
    if (slot.running) {
      if (slot.queued) { slot.queued.job = job; slot.queued.waiters.push(resolve); }
      else slot.queued = { job, waiters: [resolve] };
      return;
    }
    slot.running = true;
    void drain(id, slot, { job, waiters: [resolve] });
  });
}

/** Resolves once every queued/in-flight write matching the filter has settled. */
function settleWrites(match: (slot: KeySlot) => boolean, id?: string): Promise<void> {
  const waits: Promise<void>[] = [];
  for (const [sid, slot] of slots) {
    if ((id === undefined || sid === id) && match(slot)) waits.push(new Promise<void>(r => slot.idleWaiters.push(r)));
  }
  return Promise.all(waits).then(() => undefined);
}

/** Test helper: forget pending chains and live writers. */
export function resetViewCacheRegistryForTests(): void {
  slots.clear();
  liveWriters.clear();
  privateThreadIds.clear();
  privateRefusalReported = false;
}

// ---- private (incognito) threads: their content never reaches the cache ----

const privateThreadIds = new Set<string>();
let privateRefusalReported = false;
/** Registers a private thread id: any later write to its `thread:<id>` entry is refused. */
export function markPrivateThreadForCache(id: string): void { privateThreadIds.add(id); }
function holdsPrivateContent(key: string, value: unknown): boolean {
  if (key.startsWith("thread:") && privateThreadIds.has(key.slice("thread:".length))) return true;
  if (!value || typeof value !== "object") return false;
  const v = value as { private?: unknown; sessions?: unknown };
  return v.private === true || (Array.isArray(v.sessions) && v.sessions.some(s => !!s && typeof s === "object" && (s as { private?: unknown }).private === true));
}

export type ViewCache = {
  /** The scope this cache was created for (used to cancel its debounced writers on clear). */
  readonly scope?: string;
  get<T>(key: string, opts?: { maxAgeMs?: number }): Promise<T | null>;
  put<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
  clearScope(): Promise<void>;
  stats(): Promise<ViewCacheStats>;
};

export function createViewCache(invoke: ViewCacheInvoke, scope: string, options: { onError?: ViewCacheErrorHandler; now?: () => number } = {}): ViewCache {
  if (!scope) throw new Error("view cache: empty scope");
  const onError = options.onError ?? defaultViewCacheError;
  const now = options.now ?? Date.now;
  const report = (op: ViewCacheOp, error: unknown) => { try { onError(op, error); } catch { /* ignore */ } };
  const dropQuietly = (key: string) => { invoke("view_cache_remove", { scope, key }).catch(error => report("remove", error)); };
  const bornIn = generation;
  let droppedReported = false;
  const isStale = () => bornIn !== generation;
  const reportDropped = () => {
    if (droppedReported) return;
    droppedReported = true;
    report("put", { kind: "dropped", reason: "cleared" });
  };
  return {
    scope,
    async get<T>(key: string, opts?: { maxAgeMs?: number }): Promise<T | null> {
      try {
        await settleWrites(() => true, slotId(scope, key)); // read-your-writes
        const raw = await invoke<string | null>("view_cache_get", { scope, key });
        if (raw == null) return null;
        let env: Envelope<T> | null = null;
        try { env = JSON.parse(raw) as Envelope<T>; } catch { env = null; }
        if (!env || typeof env !== "object" || env.v !== VIEW_CACHE_VERSION || typeof env.savedAt !== "number") {
          dropQuietly(key); // version mismatch or corrupt: a miss, and remove it
          return null;
        }
        if (opts?.maxAgeMs !== undefined && now() - env.savedAt > opts.maxAgeMs) return null;
        return env.data;
      } catch (error) { report("get", error); return null; }
    },
    async put<T>(key: string, value: T): Promise<void> {
      if (isStale()) { reportDropped(); return; }
      if (holdsPrivateContent(key, value)) {
        // Deliberate: a private thread is never persisted. Named once, never with the key or content.
        if (!privateRefusalReported) { privateRefusalReported = true; try { navTimingEmit({ ev: "view_cache.private_refused" }); } catch { /* logging must never throw */ } }
        return;
      }
      let payload: string;
      try {
        const env: Envelope<T> = { v: VIEW_CACHE_VERSION, savedAt: now(), data: value };
        payload = JSON.stringify(env);
      } catch (error) { report("put", error); return; }
      await enqueueWrite(scope, key, async () => {
        if (isStale()) { reportDropped(); return; }
        try { await invoke("view_cache_put", { scope, key, value: payload }); } catch (error) { report("put", error); }
      });
    },
    async remove(key: string): Promise<void> {
      await enqueueWrite(scope, key, async () => {
        try { await invoke("view_cache_remove", { scope, key }); } catch (error) { report("remove", error); }
      });
    },
    async clearScope(): Promise<void> {
      try {
        for (const w of [...liveWriters]) if (w.scope === scope) w.cancel();
        await settleWrites(slot => slot.scope === scope);
        await invoke("view_cache_clear_scope", { scope });
      } catch (error) { report("clearScope", error); }
    },
    async stats(): Promise<ViewCacheStats> {
      try { return await invoke<ViewCacheStats>("view_cache_stats", { scope }); } catch (error) { report("stats", error); return { entries: 0, bytes: 0 }; }
    },
  };
}

export type DebouncedWriter<T> = { write(value: T): void; flush(): Promise<void>; cancel(): void };

/** Coalesces writes to one key: the latest value wins, written `ms` after the last call. `flush()` writes now (pagehide / visibility hidden). */
export function createDebouncedWriter<T>(cache: Pick<ViewCache, "put">, key: string, ms: number): DebouncedWriter<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { value: T } | null = null;
  const entry: LiveWriter = { scope: (cache as { scope?: string }).scope, cancel: () => cancel() };
  const cancel = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; pending = null; liveWriters.delete(entry); };
  const flush = async () => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    liveWriters.delete(entry);
    if (!pending) return;
    const { value } = pending;
    pending = null;
    await cache.put(key, value);
  };
  return {
    write(value: T) {
      pending = { value };
      liveWriters.add(entry);
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; void flush(); }, ms);
    },
    flush,
    cancel,
  };
}

/** Deletes every scope and the cache key (sign-out, "clear local data"). */
export async function clearAllViewCaches(invoke: ViewCacheInvoke, onError: ViewCacheErrorHandler = defaultViewCacheError): Promise<void> {
  generation++; // caches created before this point refuse further puts
  try {
    for (const w of [...liveWriters]) w.cancel();
    await settleWrites(() => true);
    await invoke("view_cache_clear_all");
  } catch (error) { try { onError("clearAll", error); } catch { /* ignore */ } }
}

/** Deletes every scope not in `keep` (after re-pairing or account removal). */
export async function retainViewCacheScopes(invoke: ViewCacheInvoke, keep: string[], onError: ViewCacheErrorHandler = defaultViewCacheError): Promise<void> {
  try { await invoke("view_cache_retain_scopes", { keep }); } catch (error) { try { onError("retainScopes", error); } catch { /* ignore */ } }
}
