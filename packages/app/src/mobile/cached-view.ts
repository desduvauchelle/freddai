// The display-only view layer over the sync engine: what was last on disk is shown until the network answers, and is then replaced
// wholesale. The engine never sees any of it (its cursor starts at revision 0 and `loadedThreads` only counts network transcripts),
// so the first reply is a full snapshot and cached and network messages are never merged.
import type { Message } from '../desktop/types';
import type { CompanionSnapshot, CompanionThread } from './companion';

/** Per-thread entries hold the newest messages only. */
export const THREAD_CACHE_MESSAGES = 200;
/** The list entry must fit well inside the native 4 MiB per-entry bound. */
export const LIST_MAX_BYTES = 3.5 * 1024 * 1024;

/** A row shown from disk (`fromCache`) or from a stale list (`stale`) until the network replaces it. */
export type ViewThread = CompanionThread & { fromCache?: boolean; stale?: boolean; /** `canReply` is the last answer the Mac gave (live, or saved with the disk copy), not the unloaded row's placeholder. */ canReplyKnown?: boolean };
export type ViewSnapshot = Omit<CompanionSnapshot, 'threads'> & { threads: ViewThread[]; /** Built from the disk list: the Mac has not answered yet. */ stale?: boolean };
/** What the per-thread disk entry holds: the transcript only, never the queue or a pending tool request. */
export type CachedTranscript = { messages: Message[]; historyBefore: string | null; tasks?: CompanionThread['tasks']; updated: number; /** The last `canReply` the Mac gave for this thread (absent in copies written before it was saved: unknown). */ canReply?: boolean };

/** The newer of two copies of one thread's transcript (later `updated` wins; on a tie the one with more messages, then `b`). Never lets an older copy replace a newer one. */
export function newerTranscript(a: CachedTranscript | undefined, b: CachedTranscript | undefined): CachedTranscript | undefined {
  if (!a || !b) return a ?? b;
  if (a.updated !== b.updated) return a.updated > b.updated ? a : b;
  if (a.messages.length !== b.messages.length) return a.messages.length > b.messages.length ? a : b;
  return (a.messages.at(-1)?.id ?? '') > (b.messages.at(-1)?.id ?? '') ? a : b;
}

/** Drops everything that is conversation content: bodies, queued prompts, pending tool input, tasks. */
export function stripSnapshot(snapshot: CompanionSnapshot): CompanionSnapshot {
  // Private threads are never written to disk, not even as list rows.
  const threads: CompanionThread[] = snapshot.threads.filter(t => t.private !== true).map(t => ({
    ...t, messages: [], messagesLoaded: false, historyBefore: null, deliveredRequests: undefined, tasks: undefined, pending: null, queue: undefined, error: null,
  }));
  return {
    projects: snapshot.projects, threads, workspaces: snapshot.workspaces, threadList: snapshot.threadList, hostCapabilities: snapshot.hostCapabilities,
    canReorderProjects: snapshot.canReorderProjects, accounts: snapshot.accounts, modelConfiguration: snapshot.modelConfiguration, taskRouting: snapshot.taskRouting,
  };
}

const size = (value: unknown) => JSON.stringify(value).length;

/** The list entry for disk: stripped, and trimmed to `maxBytes` by dropping the least recently updated threads first. */
export function listForDisk(snapshot: CompanionSnapshot, maxBytes = LIST_MAX_BYTES): { list: CompanionSnapshot; bytes: number; trimmed: { bytes: number; keptThreads: number; totalThreads: number } | null } {
  const stripped = stripSnapshot(snapshot);
  let bytes = size(stripped);
  if (bytes <= maxBytes) return { list: stripped, bytes, trimmed: null };
  const original = bytes;
  const byRecent = [...stripped.threads].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
  const perThread = Math.max(1, Math.ceil((bytes - size({ ...stripped, threads: [] })) / Math.max(1, byRecent.length)));
  let keep = Math.min(byRecent.length, Math.max(0, Math.floor((maxBytes - size({ ...stripped, threads: [] })) / perThread)));
  let list = { ...stripped, threads: byRecent.slice(0, keep) };
  bytes = size(list);
  while (bytes > maxBytes && keep > 0) { keep = Math.floor(keep * 0.9); list = { ...stripped, threads: byRecent.slice(0, keep) }; bytes = size(list); }
  return { list, bytes, trimmed: { bytes: original, keptThreads: keep, totalThreads: byRecent.length } };
}

/** The transcript worth keeping on disk for a thread the engine holds (null when it has none from the network). */
export function transcriptForDisk(thread: CompanionThread, max = THREAD_CACHE_MESSAGES): CachedTranscript | null {
  // A held-but-stale row carries the Mac's newer metadata over older messages: writing it would label old messages as new.
  if (thread.messagesLoaded !== true || thread.private === true || (thread as ViewThread).stale === true) return null;
  const sliced = thread.messages.length > max;
  const messages = sliced ? thread.messages.slice(-max) : thread.messages;
  return { messages, historyBefore: sliced ? messages[0]?.id ?? null : thread.historyBefore ?? null, tasks: thread.tasks, updated: thread.updated, ...(typeof thread.canReply === 'boolean' ? { canReply: thread.canReply } : {}) };
}

/** Cached transcript ids whose thread the Mac no longer lists: their disk entries must go. Only meaningful against a network snapshot. */
export function removedTranscripts(engine: CompanionSnapshot | null, cachedIds: Iterable<string>): string[] {
  if (!engine) return [];
  const live = new Set(engine.threads.map(t => t.id));
  return [...cachedIds].filter(id => !live.has(id));
}

type Memo = { transcript: CachedTranscript | undefined; stale: boolean; value: ViewThread };
const rowMemo = new WeakMap<object, Memo>();

function viewRow(row: CompanionThread, transcript: CachedTranscript | undefined, stale: boolean): ViewThread {
  const hit = rowMemo.get(row);
  if (hit && hit.transcript === transcript && hit.stale === stale) return hit.value;
  let value: ViewThread = row;
  if (transcript && row.messagesLoaded !== true) value = { ...row, messages: transcript.messages, historyBefore: transcript.historyBefore, tasks: transcript.tasks ?? row.tasks, messagesLoaded: true, fromCache: true, stale: true,
    // The unloaded row's `canReply:false` is a placeholder: only the value saved with the transcript counts, and without one reply state is unknown.
    ...(typeof transcript.canReply === 'boolean' ? { canReply: transcript.canReply, canReplyKnown: true } : { canReplyKnown: false }) };
  else if (stale) value = { ...row, stale: true };
  rowMemo.set(row, { transcript, stale, value });
  return value;
}

const outer = new WeakMap<object, { threads: CompanionThread[]; transcripts: Record<string, CachedTranscript>; value: ViewSnapshot }>();

/**
 * What to draw. The engine's network snapshot wins whenever it exists; before it, the disk list (marked `stale`).
 * A row without a network transcript shows its disk transcript (`fromCache`); once the engine holds the transcript the disk copy is ignored,
 * never merged, so nothing can appear twice. Never mutates its inputs; unchanged rows keep their object.
 */
export function mergeCachedView(engine: CompanionSnapshot | null, cachedList: CompanionSnapshot | null, cachedTranscripts: Record<string, CachedTranscript>): ViewSnapshot | null {
  const base = engine ?? cachedList;
  if (!base) return null;
  const memo = outer.get(base);
  if (memo && memo.threads === base.threads && memo.transcripts === cachedTranscripts && (!!engine) === !memo.value.stale) return memo.value;
  const stale = !engine;
  const threads = base.threads.map(row => viewRow(row, cachedTranscripts[row.id], stale));
  const unchanged = threads.every((t, i) => t === base.threads[i]);
  const value = (unchanged && !stale ? base : { ...base, threads, ...(stale ? { stale: true } : {}) }) as ViewSnapshot;
  outer.set(base, { threads: base.threads, transcripts: cachedTranscripts, value });
  return value;
}
