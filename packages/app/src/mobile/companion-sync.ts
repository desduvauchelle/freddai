// Incremental snapshot sync for the phone/iPad companion. Framework-free; modelled on desktop/snapshot-sync.ts and
// DesktopApp's fetchSnapshot, but the wire shape is the companion projection (`threads`, not `sessions`).
//
// Wire protocol (see companion_server.rs `synced_snapshot`):
//   request  `{revision, hostId?, openThreads?, loadedThreads?, accountsKey?}` (all optional except `revision`, which opts in)
//   response `{sync:{kind:'unchanged'|'delta'|'full', revision, hostId, accountsKey?}, ...snapshot fields}`
//     unchanged: only ambient fields; delta: `threads` = changed threads only, `threadIds` = every thread in order,
//     `messageIds` = full ordered ids of open threads whose changed messages were sent; `queueByThread` on every non-unchanged reply.
//   A reply WITHOUT `sync` comes from an older Mac (it ignored the cursor): it is a complete legacy snapshot and is treated as `full`.
import { applySnapshotDelta, type SnapshotReply } from '@freddai/shared/agent/applySnapshotDelta';
import type { Database } from '@freddai/shared/agent/types';
import { fetchTimed } from '../diagnostics/nav-timing';
import type { CompanionSnapshot } from './companion';
import { navflash } from './navflash'; // navflash: temporary diagnostics

export type SyncReason = 'poll' | 'foreground' | 'online' | 'thread' | 'manual' | 'oneoff';
export type SyncKind = 'unchanged' | 'delta' | 'full';

/** What the phone sends with `/v1/snapshot`; `revision` 0 asks for a full snapshot. */
export type SnapshotSyncRequest = {
  revision: number;
  hostId?: string | null;
  openThreads?: string[];
  loadedThreads?: string[];
  accountsKey?: string | null;
};
type QueueEntry = { queue?: unknown[]; queued?: number; queuePaused?: boolean; queuePauseReason?: string | null; queueError?: string | null; queueNotice?: string | null };
export type CompanionSyncFields = {
  sync?: { kind: SyncKind; revision: number; hostId: string; accountsKey?: string | null };
  /** Every visible thread id in display order (delta and full replies). */
  threadIds?: string[];
  /** Open threads whose `threads[i].messages` hold only the changed messages: the full ordered message ids to merge to. */
  messageIds?: Record<string, string[]>;
  /** Queues per thread, sent in full on every non-unchanged reply (a queue change does not mark its thread changed on the Mac). */
  queueByThread?: Record<string, QueueEntry>;
};
/** What `client.snapshot(signal, thread, sync)` resolves with: complete from an older Mac, partial for `unchanged` / `delta`. */
export type CompanionSyncReply = Partial<CompanionSnapshot> & CompanionSyncFields;

export type SyncCursor = { hostId: string | null; revision: number; accountsKey: string | null };
export type CompanionSyncState = {
  snapshot: CompanionSnapshot | null;
  cursor: { hostId: string | null; revision: number };
  lastOkAt: number | null;
  lastError: string | null;
  inFlight: boolean;
};
export type SyncResult = { ok: boolean; snapshot: CompanionSnapshot | null; error: string | null };

export type FetchArgs = SnapshotSyncRequest & { reason: SyncReason; /** First open thread, for an older Mac that only understands one. */ thread?: string };
/** Adapter for `CompanionSyncOptions.fetch` over a `CompanionClient` (its `snapshot` returns the partial `CompanionSyncReply` when given `sync`). */
export const snapshotFetcher = (client: { snapshot: (signal: AbortSignal, thread?: string, sync?: SnapshotSyncRequest) => Promise<CompanionSnapshot> }): CompanionSyncOptions['fetch'] =>
  (args, signal) => client.snapshot(signal, args.thread, args) as Promise<CompanionSyncReply>;
export type CompanionSyncOptions = {
  /** Wire call, e.g. `(a, signal) => client.snapshot(signal, a.thread, a)`. Rejects with the Mac's / transport's error. */
  fetch: (args: FetchArgs, signal: AbortSignal) => Promise<CompanionSyncReply>;
  now?: () => number;
  /** Structured log line sink (`ev=companion.sync.* …`). Defaults to console.warn. */
  log?: (line: string) => void;
};
export type CompanionSync = {
  /** Fetch now, or coalesce into the single trailing fetch when one is in flight. Never rejects: failures land in `lastError`. */
  request(reason: SyncReason): Promise<SyncResult>;
  /** Change which threads carry transcripts. Keeps the cursor and the state and fetches (reason `thread`). Opening a thread whose transcript is not held while a fetch is in flight that did not ask for it supersedes that fetch (its reply is ignored) and fetches at once. */
  setOpenThreads(ids: readonly string[]): Promise<SyncResult>;
  openThreads(): readonly string[];
  /** Open threads whose complete transcript the held raw snapshot has (sent as `loadedThreads`). */
  loadedThreads(): string[];
  /** For fetches made outside the engine: reserve a sequence number and the cursor arguments to send with it. */
  beginRequest(reason?: SyncReason): { seq: number; args: FetchArgs };
  /** Route a result fetched outside the engine through the same ordering rules. False means it was dropped (older than the state, or a delta whose base moved). */
  applyExternalSnapshot(result: CompanionSyncReply, requestedAtSeq: number): boolean;
  getState(): CompanionSyncState;
  onState(listener: (state: CompanionSyncState) => void): () => void;
  /** Forget everything (re-pair, account switch). */
  reset(): void;
  dispose(): void;
};

type Row = { id: string; messagesLoaded?: boolean; stale?: boolean; canReply?: boolean; tasks?: unknown; messages?: { id: string }[]; historyBefore?: string | null; summary?: { message_count?: number }; queued?: number; queue?: unknown[]; queuePaused?: boolean; queuePauseReason?: string | null; queueError?: string | null; queueNotice?: string | null };
type Raw = Record<string, unknown> & { threads: Row[] };
type Applied = 'ok' | { resync: string };
const MAX_OPEN = 64;
/** Closed threads that keep their transcript (most recently closed first), so a just-left thread still shows instantly. */
const MAX_CLOSED_KEPT = 8;

/**
 * Returns `prev` when `next` holds the same data, else `next` with every unchanged part replaced by the object `prev` already had (arrays of `{id}` rows are matched by id,
 * so a reorder or an insert keeps the identity of every row that did not change). A poll that changed nothing then hands React the very same snapshot object, and a
 * delta re-renders only the rows it touched.
 */
export function shareStructure<T>(prev: unknown, next: T): T {
  if (prev === next || next === null || typeof next !== 'object' || prev === null || typeof prev !== 'object') return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    const keyed = next.length > 0 && next.every(v => v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') && prev.every(v => v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string');
    const byId = keyed ? new Map((prev as { id: string }[]).map(v => [v.id, v] as const)) : null;
    let same = prev.length === next.length;
    const out = next.map((v, i) => {
      const old = byId ? byId.get((v as { id: string }).id) : prev[i];
      const shared = shareStructure(old, v);
      if (shared !== prev[i]) same = false;
      return shared;
    });
    return (same ? prev : out) as T;
  }
  if (Array.isArray(prev)) return next;
  const p = prev as Record<string, unknown>, n = next as Record<string, unknown>;
  const keys = Object.keys(n);
  let same = keys.length === Object.keys(p).length;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const shared = shareStructure(p[k], n[k]);
    if (shared !== p[k] || !(k in p)) same = false;
    out[k] = shared;
  }
  return (same ? prev : out) as T;
}

/** The companion twin of `heldTranscripts`: open threads whose complete message list the raw snapshot holds. A windowed thread (`historyBefore`) holds its newest messages by design. */
export function heldCompanionTranscripts(raw: { threads: readonly Row[] } | null, open: readonly string[]): string[] {
  if (!raw) return [];
  return open.filter(id => {
    const row = raw.threads.find(t => t.id === id);
    // A stale row is a transcript kept past the Mac's unloaded answer: it is shown, but the Mac must send the thread whole again, never a delta on top of it.
    return !!row && row.messagesLoaded === true && row.stale !== true && (!!row.historyBefore || (row.messages?.length ?? 0) >= (row.summary?.message_count ?? 0));
  });
}

/**
 * The Mac answers a thread that is not in the open set with an unloaded row (`messages:[]`, `messagesLoaded:false`, `canReply:false`).
 * Applied as is, that wipes the transcript the phone holds and flips a replyable thread to "cannot take replies" until the thread is reopened and
 * fetched again. So an unloaded row never replaces a loaded one: the held messages, window, tasks and last known `canReply` stay, the Mac's metadata
 * (title, status, updated, read_at, pending, summary...) is taken, and the row is marked `stale` so nothing treats it as live and the thread is
 * fetched whole the next time it opens. A loaded incoming row is authoritative and replaces the held one.
 */
export function holdLoadedTranscripts<T extends Row>(previous: readonly T[], incoming: readonly T[]): T[] {
  const held = new Map(previous.filter(row => row.messagesLoaded === true).map(row => [row.id, row] as const));
  if (!held.size) return incoming as T[];
  let changed = false;
  const out = incoming.map(row => {
    const was = held.get(row.id);
    if (!was || row === was || row.messagesLoaded !== false) return row;
    changed = true;
    navflash('sync.heldThroughUnloaded', { id: row.id, messages: was.messages?.length ?? 0, canReply: was.canReply ?? null }); // navflash
    return { ...row, messages: was.messages, historyBefore: was.historyBefore, tasks: was.tasks, canReply: was.canReply, messagesLoaded: true, stale: true } as T;
  });
  return changed ? out : (incoming as T[]);
}

/** Sets every row's queue fields from `queueByThread`, the way the Mac's full projection does. Rows that already match keep their object. */
function overlayQueues(threads: Row[], queues: Record<string, QueueEntry>): Row[] {
  return threads.map(row => {
    const q = queues[row.id];
    const queued = q?.queued ?? 0;
    const loaded = row.messagesLoaded === true;
    const queue = q?.queue ?? [];
    const queuePaused = q?.queuePaused ?? false;
    const queueError = q?.queueError ?? null;
    const queuePauseReason = q?.queuePauseReason ?? null;
    const queueNotice = q?.queueNotice ?? null;
    const same = row.queued === queued && (!loaded || (JSON.stringify(row.queue ?? []) === JSON.stringify(queue) && (row.queuePaused ?? false) === queuePaused && (row.queueError ?? null) === queueError && (row.queuePauseReason ?? null) === queuePauseReason && (row.queueNotice ?? null) === queueNotice));
    if (same) return row;
    return loaded ? { ...row, queued, queue, queuePaused, queueError, queuePauseReason, queueNotice } : { ...row, queued };
  });
}

export function createCompanionSync(options: CompanionSyncOptions): CompanionSync {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(line));
  let raw: Raw | null = null;
  let cursor: SyncCursor = { hostId: null, revision: 0, accountsKey: null };
  let open: string[] = [];
  let lastOkAt: number | null = null;
  let lastError: string | null = null;
  let inFlight = false;
  let trailing: { reason: SyncReason; waiters: ((r: SyncResult) => void)[] } | null = null;
  let seq = 0;
  let appliedSeq = 0;
  /** Cursor revision each outstanding request was built from: a delta is only valid on top of exactly that state. */
  const bases = new Map<number, { revision: number; hostId: string | null; loaded: string[] }>();
  /** Threads that left the open set, most recently closed first. Their transcripts are kept up to `MAX_CLOSED_KEPT`. */
  let recentlyClosed: string[] = [];
  /** The fetch whose reply may still be applied. Superseded fetches are no longer referenced here: their reply is ignored whenever it arrives. */
  type Active = { reason: SyncReason; waiters: ((r: SyncResult) => void)[]; controller: AbortController; superseded: boolean; seq: number; args: FetchArgs | null; startedAt: number; meta: Record<string, unknown> };
  let active: Active | null = null;
  const allControllers = new Set<AbortController>();
  let legacyLogged = false;
  let disposed = false;
  const listeners = new Set<(s: CompanionSyncState) => void>();

  const state = (): CompanionSyncState => ({ snapshot: raw as CompanionSnapshot | null, cursor: { hostId: cursor.hostId, revision: cursor.revision }, lastOkAt, lastError, inFlight });
  const emit = () => { const s = state(); for (const l of [...listeners]) l(s); };
  const result = (ok: boolean): SyncResult => ({ ok, snapshot: raw as CompanionSnapshot | null, error: lastError });

  function begin(reason: SyncReason): { seq: number; args: FetchArgs } {
    const s = ++seq;
    const loaded = cursor.revision ? heldCompanionTranscripts(raw, open) : [];
    bases.set(s, { revision: cursor.revision, hostId: cursor.hostId, loaded });
    // Keep the map bounded: a request nobody applies (failed fetch) must not leak.
    for (const k of bases.keys()) if (k < s - 32) bases.delete(k);
    const args: FetchArgs = {
      reason, revision: cursor.revision, hostId: cursor.hostId, openThreads: [...open],
      loadedThreads: [...loaded],
      accountsKey: cursor.revision ? cursor.accountsKey : null,
      ...(open[0] ? { thread: open[0] } : {}),
    };
    return { seq: s, args };
  }

  /** Drops the transcript of every closed thread beyond the kept ones, so what the engine holds stays bounded and `loadedThreads` (which reads the rows) stays true. */
  function evictTranscripts(): void {
    if (!raw) return;
    const keep = new Set([...open, ...recentlyClosed.slice(0, MAX_CLOSED_KEPT)]);
    // A request still in flight may deliver a message delta on top of a transcript it was told we hold.
    for (const b of bases.values()) for (const id of b.loaded) keep.add(id);
    let changed = false;
    const threads = raw.threads.map(row => {
      if (row.messagesLoaded !== true || keep.has(row.id)) return row;
      changed = true;
      const { historyBefore: _before, ...rest } = row;
      return { ...rest, messages: [], messagesLoaded: false, tasks: [] } as Row;
    });
    if (changed) raw = { ...raw, threads };
  }

  function applyReply(reply: CompanionSyncReply, requestSeq: number): Applied | 'stale' {
    if (requestSeq <= appliedSeq) {
      log(`ev=companion.sync.dropped_stale seq=${requestSeq} applied=${appliedSeq}`);
      return 'stale';
    }
    const base = bases.get(requestSeq);
    const { sync, threadIds, messageIds, ...body } = reply;
    // No `sync`: an older Mac ignored the cursor and sent today's complete snapshot.
    const kind: SyncKind = sync?.kind ?? 'full';
    if (!sync && !legacyLogged) { legacyLogged = true; log('ev=companion.sync.legacy_server note=reply_without_sync_treated_as_full'); }
    if (kind !== 'full') {
      // A delta or `unchanged` is relative to the state it was requested from.
      if (!raw) return { resync: 'no_base_state' };
      if (!base) {
        // Pruned (more than 32 requests ago) or never reserved here: there is no way to know what state it was built on.
        log(`ev=companion.sync.dropped_stale seq=${requestSeq} reason=base_unknown`);
        void request('manual');
        return 'stale';
      }
      if (base.revision !== cursor.revision || base.hostId !== cursor.hostId) {
        bases.delete(requestSeq);
        log(`ev=companion.sync.dropped_stale seq=${requestSeq} reason=base_moved`);
        return 'stale';
      }
      if (cursor.hostId !== null && sync!.hostId !== cursor.hostId) return { resync: 'host_changed' };
      if (sync!.revision < cursor.revision) return { resync: 'revision_went_backwards' };
    }
    let next: Raw;
    if (kind === 'unchanged') {
      next = { ...raw!, ...(body as object) } as Raw;
      next.threads = raw!.threads;
    } else if (kind === 'full') {
      next = { ...(body as object), threads: (body.threads ?? []) as Row[] } as Raw;
    } else {
      if (!Array.isArray(threadIds)) return { resync: 'delta_without_thread_ids' };
      const prev = { ...raw!, sessions: raw!.threads } as unknown as Database;
      const { threads, ...rest } = body as { threads?: Row[] } & Record<string, unknown>;
      const applied = applySnapshotDelta(prev, { ...rest, revision: sync!.revision, hostId: sync!.hostId, sessionIds: threadIds, sessions: (threads ?? []) as never, messageIds } as SnapshotReply);
      if (!applied) return { resync: 'delta_not_applicable' };
      const { sessions, ...others } = applied as unknown as { sessions: Row[] } & Record<string, unknown>;
      next = { ...others, threads: sessions } as Raw;
    }
    // Same Mac only: after a host change nothing held belongs to the new host.
    if (kind !== 'unchanged' && raw && (!sync || sync.hostId === cursor.hostId)) next.threads = holdLoadedTranscripts(raw.threads, next.threads);
    if (kind !== 'unchanged' && reply.queueByThread) next.threads = overlayQueues(next.threads, reply.queueByThread);
    // Structural sharing: what the reply did not change keeps its identity (an idle `unchanged` poll leaves `raw` itself untouched).
    raw = raw ? shareStructure(raw, next) : next;
    appliedSeq = requestSeq;
    bases.delete(requestSeq);
    evictTranscripts();
    navflash('sync.applied', { kind: reply.sync?.kind ?? 'legacy_full', seq: requestSeq, open: [...open], rows: (raw?.threads ?? []).filter(r => open.includes(r.id) || recentlyClosed.includes(r.id)).map(r => ({ id: r.id, loaded: r.messagesLoaded !== false, n: r.messages?.length ?? 0 })) }); // navflash
    if (sync) cursor = { hostId: sync.hostId, revision: sync.revision, accountsKey: sync.accountsKey ?? cursor.accountsKey };
    else cursor = { hostId: null, revision: 0, accountsKey: null };
    lastOkAt = now();
    lastError = null;
    return 'ok';
  }

  async function fetchOnce(job: Active): Promise<boolean | 'superseded'> {
    const reason = job.reason;
    for (let attempt = 0; ; attempt++) {
      const { seq: mySeq, args } = begin(reason);
      job.seq = mySeq; job.args = args;
      job.meta.reason = reason; job.meta.revision = args.revision;
      job.meta.openThreads = args.openThreads?.length ?? 0; job.meta.loadedThreads = args.loadedThreads?.length ?? 0;
      let reply: CompanionSyncReply;
      try {
        reply = await fetchTimed('companion_snapshot', job.meta,
          () => options.fetch(args, job.controller.signal),
          r => ({ kind: r.sync?.kind ?? 'legacy_full', threads: r.threads?.length ?? 0 }));
      } catch (e) {
        bases.delete(mySeq);
        if (job.superseded) return 'superseded';
        if (disposed) return false;
        lastError = String(e instanceof Error ? e.message : e);
        return false;
      }
      // A superseded reply is never applied: it was built from an open set the engine has since replaced.
      if (job.superseded) { bases.delete(mySeq); return 'superseded'; }
      if (disposed) return false;
      const outcome = applyReply(reply, mySeq);
      if (outcome === 'ok') return true;
      if (outcome === 'stale') return false;
      log(`ev=companion.sync.resync reason=${outcome.resync} revision=${cursor.revision} host=${cursor.hostId ?? '-'} attempt=${attempt + 1}`);
      cursor = { hostId: null, revision: 0, accountsKey: null };
      if (attempt >= 1) {
        lastError = `Snapshot out of sync with the Mac (${outcome.resync})`;
        return false;
      }
    }
  }

  async function run(reason: SyncReason, waiters: ((r: SyncResult) => void)[]): Promise<void> {
    const controller = new AbortController();
    allControllers.add(controller);
    const job: Active = { reason, waiters, controller, superseded: false, seq: 0, args: null, startedAt: now(), meta: {} };
    active = job;
    inFlight = true;
    emit();
    const ok = await fetchOnce(job);
    allControllers.delete(controller);
    // The superseding fetch owns the waiters, `inFlight` and the trailing slot now.
    if (ok === 'superseded') return;
    active = null;
    inFlight = false;
    const res = result(ok);
    for (const w of job.waiters) w(res);
    if (trailing && !disposed) {
      const t = trailing;
      trailing = null;
      void run(t.reason, t.waiters);
    } else emit();
  }

  /** Starts the fetch for a freshly opened, unheld thread now instead of behind the one in flight. Waiters of the superseded fetch move to the new one. */
  function preempt(old: Active, thread: string): Promise<SyncResult> {
    return new Promise(resolve => {
      old.superseded = true;
      (old.meta as Record<string, unknown>).superseded = true;
      if (old.seq) bases.delete(old.seq);
      log(`ev=companion.sync.preempt reason=open thread=${thread} superseded_reason=${old.reason} age_ms=${Math.max(0, now() - old.startedAt)}`);
      old.controller.abort();
      const waiters = [...old.waiters, resolve, ...(trailing?.waiters ?? [])];
      old.waiters = [];
      trailing = null;
      void run('thread', waiters);
    });
  }

  function request(reason: SyncReason): Promise<SyncResult> {
    return new Promise(resolve => {
      if (disposed) { resolve(result(false)); return; }
      if (inFlight) {
        trailing ??= { reason, waiters: [] };
        trailing.reason = reason;
        trailing.waiters.push(resolve);
      } else void run(reason, [resolve]);
    });
  }

  return {
    request,
    setOpenThreads(ids) {
      const next = [...new Set(ids)];
      if (next.length > MAX_OPEN) log(`ev=companion.sync.open_threads_capped requested=${next.length} cap=${MAX_OPEN}`);
      const capped = next.slice(0, MAX_OPEN);
      const same = capped.length === open.length && capped.every((id, i) => id === open[i]);
      const added = capped.filter(id => !open.includes(id));
      const leaving = open.filter(id => !capped.includes(id));
      open = capped;
      navflash('sync.setOpenThreads', { open: capped, added, leaving, recentlyClosedBefore: [...recentlyClosed] }); // navflash
      recentlyClosed = [...leaving, ...recentlyClosed.filter(id => !capped.includes(id) && !leaving.includes(id))].slice(0, MAX_CLOSED_KEPT);
      if (!disposed && active && !active.superseded && added.length) {
        const held = new Set(heldCompanionTranscripts(raw, open));
        const asked = new Set(active.args?.openThreads ?? []);
        const unheld = added.find(id => !held.has(id) && !asked.has(id));
        // A full snapshot in flight (revision 0) is never thrown away for a thread: its reply is the base, and the thread then arrives as a small delta (aborting it used to cost a second 21 KB full snapshot at launch).
        if (unheld && active.args && active.args.revision > 0) return preempt(active, unheld);
      }
      return same ? Promise.resolve(result(true)) : request('thread');
    },
    openThreads: () => open,
    loadedThreads: () => heldCompanionTranscripts(raw, open),
    beginRequest: (reason = 'manual') => begin(reason),
    applyExternalSnapshot(external, requestedAtSeq) {
      const outcome = applyReply(external, requestedAtSeq);
      if (outcome === 'ok') { emit(); return true; }
      if (outcome !== 'stale') {
        // The caller cannot retry for us: surface it, and make the engine's next fetch a full one.
        log(`ev=companion.sync.resync reason=${outcome.resync} source=external`);
        cursor = { hostId: null, revision: 0, accountsKey: null };
        emit();
      }
      return false;
    },
    getState: state,
    onState(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    reset() { raw = null; recentlyClosed = []; cursor = { hostId: null, revision: 0, accountsKey: null }; lastOkAt = null; lastError = null; appliedSeq = seq; bases.clear(); emit(); },
    dispose() { disposed = true; for (const c of allControllers) c.abort(); listeners.clear(); },
  };
}
