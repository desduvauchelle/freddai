import { isCarriedOver, threadListStatus } from '../desktop/types';
import type { CompanionThread } from './companion';
import type { Outgoing } from './outbox';

/** Compact, serializable thread row shared by the native dashboard model (`set_dashboard`). JS stays the source of truth. */
export type NativeThread = { scheduled?: boolean; pinned?: boolean; id: string; title: string; status: string; unread: boolean; faded: boolean; updatedAt: number; };

export function companionThreadFaded(thread: CompanionThread, read: Record<string, number>): boolean {
  return threadListStatus(thread, read) === 'done' && !thread.pending && thread.queued === 0;
}

export function nativeThread(thread: CompanionThread, read: Record<string, number>): NativeThread {
  const listStatus = threadListStatus(thread, read);
  return {
    id: thread.id,
    pinned: thread.pinned,
    scheduled: thread.scheduled === true,
    title: thread.title,
    // A pending approval/input request needs the user even when the run reports another status.
    // A request carried over a host restart keeps the thread waiting on the user although its turn was interrupted.
    status: thread.pending && (isCarriedOver(thread.pending) || !['failed', 'interrupted'].includes(thread.status)) ? 'waiting' : thread.status,
    unread: listStatus === 'unread',
    faded: companionThreadFaded(thread, read),
    updatedAt: thread.last_user_message_at ?? thread.updated,
  };
}

/**
 * Rows for messages that are still being delivered as a NEW thread, so a dashboard card shows them immediately.
 * Un-acknowledged items are `sending` (or `queued` when blocked/offline/failing); acknowledged ones the snapshot does not list yet keep showing under the real thread id.
 */
export function pendingThreads(project: string, outbox: Outgoing[], snapshotIds: ReadonlySet<string>, connected: boolean, now: number): NativeThread[] {
  return outbox.filter(m => m.project === project && !m.replyTo && (m.thread === '' || (m.acknowledged && !snapshotIds.has(m.thread))))
    .reverse().map(m => {
      const text = m.prompt.trim().replace(/\s+/g, ' ');
      const acknowledged = m.acknowledged && m.thread !== '';
      return { id: acknowledged ? m.thread : `outbox:${m.id}`, title: text.length > 60 ? `${text.slice(0, 59)}…` : text,
        status: acknowledged ? 'starting' : m.blocked || m.deliveryError || !connected ? 'queued' : 'sending',
        unread: false, faded: false, updatedAt: now };
    });
}

/**
 * Wraps a sender so the 1 s snapshot poll only crosses the IPC bridge when the serialized value changed.
 * `onSend` runs synchronously, in send order, for every value that passes the dedupe (before the bridge call resolves):
 * bridge calls can resolve out of order, so anything that diffs consecutive pushes must hang off this, not off the returned promise.
 */
export function createChangeSender<T>(send: (value: T) => Promise<void>, onSend?: (value: T) => void): (value: T) => Promise<boolean> {
  let last: string | null = null;
  return async value => {
    const serialized = JSON.stringify(value);
    if (serialized === last) return false;
    last = serialized;
    onSend?.(value);
    try { await send(value); return true; }
    catch (e) { if (last === serialized) last = null; throw e; }
  };
}

/**
 * Dedupe for the native `set_mode` command, which the call UI used to re-send 3-4x/s with identical payloads (each a ~300 ms bridge round trip).
 * Skips a payload identical to the last one handed to `send`; a rejected send clears the key so the next identical call goes out again.
 * `force` always sends (callers that re-assert native state). `reset()` forgets the last payload (shell not attached yet / reattached).
 * `trace` gets one line per actual send only: `mode.send n=<sends> skipped=<skipped since last send> changed=<top-level keys that differ>`.
 */
export function createModeSender<T extends object>(send: (value: T) => Promise<void>, trace?: (line: string) => void) {
  let last: string | null = null, lastFields: Record<string, string> = {}, sends = 0, skipped = 0;
  const sender = async (value: T, options: { force?: boolean } = {}): Promise<boolean> => {
    const serialized = JSON.stringify(value);
    if (!options.force && serialized === last) { skipped++; return false; }
    last = serialized;
    const fields = fieldFingerprint(value);
    sends++;
    trace?.(`mode.send n=${sends} skipped=${skipped} changed=${changedFields(lastFields, fields)}`);
    lastFields = fields; skipped = 0;
    try { await send(value); return true; }
    catch (e) { if (last === serialized) last = null; throw e; }
  };
  sender.reset = () => { last = null; };
  return sender;
}

/** Per-top-level-field serialization of a pushed model (names are traced, never content). */
export function fieldFingerprint(model: object): Record<string, string> {
  return Object.fromEntries(Object.entries(model).map(([key, value]) => [key, JSON.stringify(value) ?? '']));
}
/** Which top-level fields differ between two fingerprints (`none` when only key order/undefined-ness differs). */
export function changedFields(prev: Record<string, string>, next: Record<string, string>): string {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  return [...keys].filter(key => prev[key] !== next[key]).join(',') || 'none';
}

export type ThreadEventActions = {
  selectThread(id: string): void;
  newThread(project: string): void;
};
/** Maps raw native event payloads onto state changes, tolerating malformed payloads. */
export function createThreadEventHandlers(actions: ThreadEventActions) {
  return {
    selectThread: (payload: { id?: unknown }) => { if (typeof payload?.id === 'string' && payload.id) actions.selectThread(payload.id); },
    newThread: (payload: { project?: unknown }) => actions.newThread(typeof payload?.project === 'string' ? payload.project : ''),
  };
}

export type ThreadActionHandlers = { stop(): void; archive(): void; delete(): void; review(): void };
/** Routes native thread-menu events onto the same handlers the web "Thread actions" menu uses; unknown actions are ignored. */
export function createThreadActionHandler(handlers: ThreadActionHandlers) {
  return (payload: { action?: unknown }) => {
    switch (payload?.action) {
      case 'stop': return handlers.stop();
      case 'archive': return handlers.archive();
      case 'delete': return handlers.delete();
      case 'review': return handlers.review();
    }
  };
}

/** Run-state word shown in the native bar: pending decision wins over the reported status. */
export function nativeRunState(thread: { status: string; pending?: unknown } | undefined): 'running' | 'waiting' | 'failed' | '' {
  if (!thread) return '';
  if (thread.status === 'failed') return 'failed';
  if (thread.pending || thread.status === 'waiting') return 'waiting';
  if (thread.status === 'running' || thread.status === 'starting') return 'running';
  return '';
}
