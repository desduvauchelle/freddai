// Test-only fake Mac for the cursor protocol (see companion-sync.ts): answers unchanged / delta / full like the real host and records every call.
import { disconnectedClient, type CompanionClient, type CompanionSnapshot, type CompanionThread } from './companion';
import type { SnapshotSyncRequest } from './companion-sync';

export type HostCall = { args: SnapshotSyncRequest; thread?: string; aborted: boolean; settled: boolean };
export const msg = (id: string, text: string, role: 'user' | 'assistant' = 'assistant') => ({ id, role, text } as never);
export const row = (id: string, title: string, messages: ReturnType<typeof msg>[] = [], extra: Partial<CompanionThread> = {}): CompanionThread =>
  ({ id, project: 'p', title, status: 'done', updated: 10, canReply: true, queued: 0, error: null, messages, messagesLoaded: true, ...extra });

export function createTestHost(initial: CompanionThread[]) {
  const threads = new Map(initial.map(t => [t.id, t]));
  const calls: HostCall[] = [];
  let revision = 1, key = '', silent = false, rejectWith: string | null = null, inFlight = 0, maxInFlight = 0;
  /** Calls a silent host has not answered yet; they are answered when it stops being silent. */
  const held: (() => void)[] = [];
  const history = new Map<number, Map<string, { meta: string; messages: string }>>();
  const projects = [{ id: 'p', name: 'Project', color: '#112233', canStart: true }];
  const shaped = (t: CompanionThread, open: Set<string>): CompanionThread => open.has(t.id) ? { ...t, messages: [...t.messages], messagesLoaded: true } : { ...t, messages: [], messagesLoaded: false, canReply: false };
  const snapshot: CompanionClient['snapshot'] = (signal, thread, sync) => {
    const call: HostCall = { args: sync ?? { revision: 0 }, thread, aborted: false, settled: false };
    calls.push(call);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    const done = () => { if (!call.settled) { call.settled = true; inFlight--; } };
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { call.aborted = true; done(); reject(new DOMException('aborted', 'AbortError')); });
      const reply = () => {
        if (call.settled) return;
        done();
        if (rejectWith) { reject(new Error(rejectWith)); return; }
        resolve(answer(sync, thread) as never);
      };
      if (silent) { held.push(reply); return; }
      queueMicrotask(reply);
    });
  };
  function answer(sync: SnapshotSyncRequest | undefined, thread?: string) {
    const open = new Set(sync?.openThreads ?? (thread ? [thread] : []));
    const all = [...threads.values()];
    const payload = { projects, threads: all.map(t => shaped(t, open)) };
    if (!sync) return payload;
    const digests = new Map(all.map(t => [t.id, { meta: JSON.stringify({ ...t, messages: t.messages.length }), messages: JSON.stringify(t.messages) }] as const));
    const k = JSON.stringify([payload, [...open]]);
    if (k !== key) { key = k; revision++; history.set(revision, digests); }
    const envelope = { kind: 'full' as const, revision, hostId: 'host-1', accountsKey: 'a' };
    if (sync.hostId === 'host-1' && sync.revision === revision) return { sync: { ...envelope, kind: 'unchanged' as const } };
    const base = sync.hostId === 'host-1' ? history.get(sync.revision) : undefined;
    if (!base) return { ...payload, threadIds: all.map(t => t.id), sync: envelope };
    const held = new Set(sync.loadedThreads ?? []);
    const changed = all.filter(t => { const b = base.get(t.id), n = digests.get(t.id)!; return !b || b.meta !== n.meta || (open.has(t.id) && (!held.has(t.id) || b.messages !== n.messages)); });
    return { projects, threads: changed.map(t => shaped(t, open)), threadIds: all.map(t => t.id), sync: { ...envelope, kind: 'delta' as const } };
  }
  const client: CompanionClient = { ...disconnectedClient, snapshot };
  return {
    client, calls,
    get maxInFlight() { return maxInFlight; },
    get aborted() { return calls.filter(c => c.aborted).length; },
    setSilent(value: boolean) { silent = value; if (!value) for (const reply of held.splice(0)) queueMicrotask(reply); },
    setReject(message: string | null) { rejectWith = message; },
    update(id: string, change: (t: CompanionThread) => CompanionThread) { threads.set(id, { ...change(threads.get(id)!), updated: Date.now() }); },
    add(thread: CompanionThread) { threads.set(thread.id, { ...thread, updated: Date.now() }); },
    remove(id: string) { threads.delete(id); },
    snapshotOf(open: string[]): CompanionSnapshot { return { projects, threads: [...threads.values()].map(t => shaped(t, new Set(open))) }; },
  };
}
