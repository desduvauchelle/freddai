import { describe, expect, it } from 'vitest';
import { createCompanionSync, heldCompanionTranscripts, shareStructure, type CompanionSyncReply, type FetchArgs } from './companion-sync';
import recorded from './companion-sync.fixture.json';

/** A small host that speaks the same protocol as companion_server.rs `synced_snapshot` (its model is mirrored in the Rust tests). */
type HostMessage = { id: string; rev: number };
type HostThread = { id: string; rev: number; messages: HostMessage[]; private?: boolean };
class FakeHost {
  boot = 'boot-1';
  revision = 1;
  threads: HostThread[] = ['t1', 't2', 't3'].map(id => ({ id, rev: 1, messages: [{ id: `${id}-m1`, rev: 1 }] }));
  queues: Record<string, { queue: unknown[]; queued: number; queuePaused: boolean; queuePauseReason?: string | null; queueError: string | null; queueNotice?: string | null }> = {};
  calls: FetchArgs[] = [];
  legacy = false;
  threadTodoCard = false;
  touch(id: string, message?: string) {
    this.revision++;
    const t = this.threads.find(x => x.id === id)!;
    t.rev = this.revision;
    if (message) t.messages.push({ id: message, rev: this.revision });
  }
  restart() { this.boot = 'boot-2'; this.revision = 1; }
  private row(t: HostThread, open: boolean, messages: HostMessage[]) {
    return { id: t.id, ...(t.private ? { private: true, privateOwner: 'device-1' } : {}), title: `Thread ${t.id}`, updated: t.rev, messagesLoaded: open, historyBefore: null, summary: { message_count: t.messages.length }, queued: 0,
      messages: open ? messages.map(m => ({ id: m.id, text: `text ${m.id}` })) : [] };
  }
  answer(args: FetchArgs): CompanionSyncReply {
    this.calls.push(args);
    const open = args.openThreads ?? [];
    const have = args.loadedThreads;
    const all = this.threads.map(t => this.row(t, open.includes(t.id), t.messages));
    if (this.legacy) return { projects: [], threads: all } as unknown as CompanionSyncReply;
    const same = args.hostId === this.boot;
    const whole = open.filter(id => have && !have.includes(id));
    const envelope = (kind: 'unchanged' | 'delta' | 'full') => ({ kind, revision: this.revision, hostId: this.boot, accountsKey: 'k' });
    if (same && args.revision === this.revision && !whole.length) return { sync: envelope('unchanged'), canReorderProjects: true };
    const full = !same || args.revision === 0 || args.revision > this.revision;
    const queueByThread = this.queues;
    if (full) return { sync: envelope('full'), projects: [], threadTodoCard: this.threadTodoCard, threads: all, threadIds: all.map(r => r.id), queueByThread } as unknown as CompanionSyncReply;
    const messageIds: Record<string, string[]> = {};
    const changed = this.threads.filter(t => t.rev > args.revision || whole.includes(t.id)).map(t => {
      const isOpen = open.includes(t.id);
      if (isOpen && !whole.includes(t.id)) {
        messageIds[t.id] = t.messages.map(m => m.id);
        return this.row(t, true, t.messages.filter(m => m.rev > args.revision));
      }
      return this.row(t, isOpen, t.messages);
    });
    return { sync: envelope('delta'), projects: [], threadTodoCard: this.threadTodoCard, threads: changed, threadIds: this.threads.map(t => t.id), messageIds, queueByThread } as unknown as CompanionSyncReply;
  }
}
const engine = (host: FakeHost, extra: { delay?: (args: FetchArgs) => Promise<void>; logs?: string[] } = {}) =>
  createCompanionSync({
    fetch: async args => { const reply = host.answer(args); await extra.delay?.(args); return reply; },
    log: line => extra.logs?.push(line),
  });
const ids = (s: { snapshot: unknown }) => ((s.snapshot as { threads: { id: string }[] }).threads).map(t => t.id);
const messages = (e: ReturnType<typeof engine>, id: string) => ((e.getState().snapshot as unknown as { threads: { id: string; messages: { id: string }[] }[] }).threads.find(t => t.id === id)!.messages).map(m => m.id);
const rows = (e: ReturnType<typeof engine>) => (e.getState().snapshot as unknown as { threads: unknown[] }).threads;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };

describe('companion sync engine', () => {
  it('is single-flight: requests that arrive meanwhile coalesce into exactly one trailing fetch', async () => {
    const host = new FakeHost();
    const gate = deferred();
    let first = true;
    const e = engine(host, { delay: async () => { if (first) { first = false; await gate.promise; } } });
    const a = e.request('poll');
    const b = e.request('foreground');
    const c = e.request('thread');
    const d = e.request('manual');
    expect(host.calls).toHaveLength(1);
    expect(e.getState().inFlight).toBe(true);
    gate.resolve();
    await Promise.all([a, b, c, d]);
    expect(host.calls).toHaveLength(2);
    expect(host.calls[1].reason).toBe('manual');
    expect(e.getState().inFlight).toBe(false);
  });

  it('a scope change keeps the cursor and the state instead of resetting to revision 0', async () => {
    const host = new FakeHost();
    const e = engine(host);
    await e.setOpenThreads(['t1']);
    const revision = e.getState().cursor.revision;
    expect(revision).toBe(1);
    const before = rows(e);
    host.calls.length = 0;
    const a = e.setOpenThreads(['t2']);
    await a;
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].revision).toBe(revision);
    expect(host.calls[0].hostId).toBe('boot-1');
    expect(host.calls[0].openThreads).toEqual(['t2']);
    expect(host.calls[0].loadedThreads).toEqual([]);
    expect(e.getState().cursor.revision).toBe(revision);
    expect(messages(e, 't2')).toEqual(['t2-m1']);
    expect(rows(e)[0]).toBe(before[0]);
    expect(host.calls.every(c => c.revision !== 0)).toBe(true);
  });

  it('a scope change that opens an unheld thread while a fetch is in flight supersedes it and fetches the new scope at once (cursor unchanged)', async () => {
    const host = new FakeHost();
    const gate = deferred();
    let held = false;
    const e = engine(host, { delay: async () => { if (held) { held = false; await gate.promise; } } });
    await e.request('poll'); // a base state: only a fetch that is not a full snapshot is superseded
    const base = e.getState().cursor.revision;
    held = true;
    const initial = e.request('poll');
    const change = e.setOpenThreads(['t3']);
    expect(host.calls).toHaveLength(3);
    expect(host.calls[1].openThreads).toEqual([]);
    gate.resolve();
    await Promise.all([initial, change]);
    expect(host.calls).toHaveLength(3);
    expect(host.calls[2].openThreads).toEqual(['t3']);
    expect(host.calls[2].revision).toBe(base);
    expect(messages(e, 't3')).toEqual(['t3-m1']);
  });

  it('sends unchanged, then a delta carrying only the changed thread', async () => {
    const host = new FakeHost();
    const e = engine(host);
    await e.request('poll');
    const first = rows(e);
    await e.request('poll');
    expect(rows(e)).toBe(first);
    host.touch('t2', 't2-m2');
    await e.request('poll');
    expect(host.calls[2].revision).toBe(1);
    expect(rows(e)[0]).toBe(first[0]);
    expect(rows(e)[2]).toBe(first[2]);
    expect((rows(e)[1] as { updated: number }).updated).toBe(2);
    expect(e.getState().cursor.revision).toBe(2);
  });

  it('a message arriving while its thread is closed, then opening it, yields every message exactly once', async () => {
    const host = new FakeHost();
    const e = engine(host);
    await e.setOpenThreads(['t1']);
    host.touch('t2', 't2-m2');
    host.touch('t2', 't2-m3');
    await e.request('poll');
    expect(messages(e, 't2')).toEqual([]);
    await e.setOpenThreads(['t1', 't2']);
    expect(messages(e, 't2')).toEqual(['t2-m1', 't2-m2', 't2-m3']);
    host.touch('t2', 't2-m4');
    await e.request('poll');
    expect(messages(e, 't2')).toEqual(['t2-m1', 't2-m2', 't2-m3', 't2-m4']);
    expect(new Set(messages(e, 't2')).size).toBe(4);
    expect(e.loadedThreads()).toEqual(['t1', 't2']);
  });

  it('after missing several revisions the state equals a fresh full fetch', async () => {
    const host = new FakeHost();
    const e = engine(host);
    await e.setOpenThreads(['t1']);
    for (let n = 0; n < 6; n++) host.touch(['t1', 't2', 't3'][n % 3], `x${n}`);
    host.queues = { t3: { queue: [{ id: 'q' }], queued: 1, queuePaused: true, queuePauseReason: 'usage_wait', queueError: 'Waiting for usage: …' } };
    await e.request('online');
    const fresh = engine(host);
    await fresh.setOpenThreads(['t1']);
    expect(rows(e)).toEqual(rows(fresh));
    expect(e.getState().cursor).toEqual(fresh.getState().cursor);
  });

  it('shows the usage notice of an open thread and clears it when the host drops it', async () => {
    const host = new FakeHost();
    const e = engine(host);
    await e.setOpenThreads(['t1']);
    const notice = () => (rows(e) as { id: string; queueNotice?: string | null; queuePaused?: boolean }[]).find(t => t.id === 't1')!;
    host.queues = { t1: { queue: [], queued: 0, queuePaused: false, queueError: null, queueNotice: 'Low usage: LC has 24% left with 20 points held for other work. Sent anyway.' } };
    host.touch('t2', 'n1');
    await e.request('online');
    expect(notice().queueNotice).toContain('Sent anyway');
    expect(notice().queuePaused).toBe(false);
    host.queues = {};
    host.touch('t2', 'n2');
    await e.request('online');
    expect(notice().queueNotice ?? null).toBeNull();
  });

  it('drops a response older than the state it would overwrite', async () => {
    const host = new FakeHost();
    const logs: string[] = [];
    const e = engine(host, { logs });
    await e.request('poll');
    const slow = e.beginRequest('manual');
    const slowReply = host.answer(slow.args);
    host.touch('t1', 't1-m2');
    const fast = e.beginRequest('manual');
    expect(e.applyExternalSnapshot(host.answer(fast.args), fast.seq)).toBe(true);
    const after = rows(e);
    expect(e.applyExternalSnapshot(slowReply, slow.seq)).toBe(false);
    expect(rows(e)).toBe(after);
    expect(logs.some(l => l.startsWith('ev=companion.sync.dropped_stale'))).toBe(true);
  });

  it('a delta whose base moved is dropped even if it is newer', async () => {
    const host = new FakeHost();
    const e = engine(host);
    await e.request('poll');
    const a = e.beginRequest('manual');
    host.touch('t1', 't1-m2');
    const aReply = host.answer(a.args);
    host.touch('t2', 't2-m2');
    const b = e.beginRequest('manual');
    expect(e.applyExternalSnapshot(host.answer(b.args), b.seq)).toBe(true);
    // `a` was built from revision 1, but the state is now at revision 3: older seq, dropped by the ordering rule.
    expect(e.applyExternalSnapshot(aReply, a.seq)).toBe(false);
  });

  it('a new host id (Mac restart) resyncs with one full fetch and logs it', async () => {
    const host = new FakeHost();
    const logs: string[] = [];
    const e = engine(host, { logs });
    await e.setOpenThreads(['t1']);
    host.restart();
    host.touch('t2', 'after-restart');
    host.calls.length = 0;
    const res = await e.request('poll');
    expect(res.ok).toBe(true);
    // The request carried the old cursor; the host answered full (other boot id), so no resync round trip is needed...
    expect(host.calls).toHaveLength(1);
    expect(e.getState().cursor.hostId).toBe('boot-2');
    expect(messages(e, 't2')).toEqual([]);
    expect(messages(e, 't1')).toEqual(['t1-m1']);
    // ...but a delta/unchanged that claims another host is refused and refetched at revision 0.
    const odd = engine(host, { logs });
    await odd.request('poll');
    host.boot = 'boot-3';
    const stale = odd.beginRequest('manual');
    expect(odd.applyExternalSnapshot({ sync: { kind: 'unchanged', revision: host.revision, hostId: 'boot-3' } }, stale.seq)).toBe(false);
    expect(logs.some(l => l.startsWith('ev=companion.sync.resync reason=host_changed'))).toBe(true);
    host.calls.length = 0;
    await odd.request('poll');
    expect(host.calls[0].revision).toBe(0);
  });

  it('resyncs with ONE full fetch when a delta cannot be applied, and gives up loudly if that is not enough', async () => {
    const host = new FakeHost();
    const logs: string[] = [];
    let calls = 0;
    const e = createCompanionSync({
      fetch: async args => {
        calls++;
        if (calls === 1) return host.answer(args);
        if (calls === 2) return { sync: { kind: 'delta', revision: 5, hostId: 'boot-1' }, threads: [], threadIds: ['t1', 'ghost'] } as CompanionSyncReply;
        return host.answer(args);
      },
      log: l => logs.push(l),
    });
    await e.request('poll');
    const res = await e.request('poll');
    expect(res.ok).toBe(true);
    expect(calls).toBe(3);
    expect(logs.filter(l => l.startsWith('ev=companion.sync.resync reason=delta_not_applicable'))).toHaveLength(1);
    const broken = createCompanionSync({
      fetch: async () => ({ sync: { kind: 'delta', revision: 5, hostId: 'boot-1' }, threads: [], threadIds: [] } as CompanionSyncReply),
      log: l => logs.push(l),
    });
    const failed = await broken.request('poll');
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/out of sync/);
  });

  it('treats a reply without `sync` (older Mac) as a full snapshot and keeps asking from revision 0', async () => {
    const host = new FakeHost();
    host.legacy = true;
    const logs: string[] = [];
    const e = engine(host, { logs });
    await e.request('poll');
    expect(ids(e.getState())).toEqual(['t1', 't2', 't3']);
    expect(e.getState().cursor).toEqual({ hostId: null, revision: 0 });
    host.touch('t2', 't2-m2');
    await e.request('poll');
    expect(host.calls.map(c => c.revision)).toEqual([0, 0]);
    expect(logs.filter(l => l.startsWith('ev=companion.sync.legacy_server'))).toHaveLength(1);
  });

  it('keeps the state and records lastError when a fetch fails, then recovers', async () => {
    const host = new FakeHost();
    let fail = false;
    const e = createCompanionSync({ fetch: async args => { if (fail) throw new Error('Mac unreachable'); return host.answer(args); }, log: () => {} });
    await e.request('poll');
    const held = e.getState().snapshot;
    fail = true;
    const res = await e.request('poll');
    expect(res.ok).toBe(false);
    expect(e.getState().lastError).toBe('Mac unreachable');
    expect(e.getState().snapshot).toBe(held);
    expect(e.getState().cursor.revision).toBe(1);
    fail = false;
    await e.request('poll');
    expect(e.getState().lastError).toBeNull();
    expect(e.getState().lastOkAt).not.toBeNull();
  });

  it('notifies state listeners and exposes held transcripts the way the desktop does', async () => {
    const host = new FakeHost();
    const e = engine(host);
    const seen: boolean[] = [];
    const off = e.onState(s => seen.push(s.inFlight));
    await e.setOpenThreads(['t1']);
    off();
    expect(seen).toContain(true);
    expect(seen.at(-1)).toBe(false);
    expect(heldCompanionTranscripts(e.getState().snapshot as never, ['t1', 't2'])).toEqual(['t1']);
  });

  it('a delta whose base is unknown (pruned or never reserved) is dropped and a normal request follows', async () => {
    const host = new FakeHost();
    const logs: string[] = [];
    const e = engine(host, { logs });
    await e.request('poll');
    host.touch('t1', 't1-m2');
    const a = e.beginRequest('manual');
    const reply = host.answer(a.args);
    // Pruned: 33 newer requests were reserved and never applied.
    for (let n = 0; n < 33; n++) e.beginRequest('manual');
    const before = rows(e);
    host.calls.length = 0;
    expect(e.applyExternalSnapshot(reply, a.seq)).toBe(false);
    expect(rows(e)).toBe(before);
    expect(logs.some(l => l.includes('reason=base_unknown'))).toBe(true);
    await e.request('poll');
    expect(host.calls.length).toBeGreaterThanOrEqual(1);
    expect(e.getState().cursor.revision).toBe(host.revision);
    // A sequence number nobody reserved is just as unknown.
    host.touch('t2', 't2-m2');
    const unknown = host.answer(e.beginRequest('manual').args);
    expect(e.applyExternalSnapshot(unknown, 9999)).toBe(false);
  });

  it('keeps transcripts only for open threads plus the 8 most recently closed, and reports exactly what it holds', async () => {
    const host = new FakeHost();
    for (let n = 4; n <= 14; n++) host.threads.push({ id: `t${n}`, rev: 1, messages: [{ id: `t${n}-m1`, rev: 1 }] });
    const e = engine(host);
    const held = () => (rows(e) as { id: string; messagesLoaded: boolean }[]).filter(r => r.messagesLoaded).map(r => r.id).sort();
    await e.setOpenThreads(['t1']);
    // Open and close t2..t11 one after another: 10 threads closed, only the last 8 stay.
    for (let n = 2; n <= 11; n++) await e.setOpenThreads([`t${n}`]);
    expect(held()).toEqual(['t10', 't11', 't3', 't4', 't5', 't6', 't7', 't8', 't9']);
    expect(held()).toHaveLength(9);
    expect(held()).not.toContain('t1');
    expect(held()).not.toContain('t2');
    // What it reports as loaded is exactly what it holds among the open threads.
    expect(e.loadedThreads()).toEqual(['t11']);
    expect(messages(e, 't1')).toEqual([]);
    expect(messages(e, 't10')).toEqual(['t10-m1']);
    expect(rows(e)).toHaveLength(14);
  });

  it('reopening an evicted thread has the host send it whole, and a kept one shows instantly', async () => {
    const host = new FakeHost();
    for (let n = 4; n <= 12; n++) host.threads.push({ id: `t${n}`, rev: 1, messages: [{ id: `t${n}-m1`, rev: 1 }] });
    const e = engine(host);
    await e.setOpenThreads(['t1']);
    for (let n = 2; n <= 11; n++) await e.setOpenThreads([`t${n}`]);
    host.touch('t1', 't1-m2');
    await e.request('poll');
    expect(messages(e, 't1')).toEqual([]);
    host.calls.length = 0;
    await e.setOpenThreads(['t11', 't1']);
    expect(host.calls[0].loadedThreads).toEqual(['t11']);
    expect(messages(e, 't1')).toEqual(['t1-m1', 't1-m2']);
    expect(e.loadedThreads()).toEqual(['t11', 't1']);
    // A recently closed thread is still held, so it is reported held and needs no transcript from the host.
    await e.setOpenThreads(['t11']);
    expect(messages(e, 't1')).toEqual(['t1-m1', 't1-m2']);
    host.calls.length = 0;
    await e.setOpenThreads(['t11', 't1']);
    expect(host.calls[0].loadedThreads).toEqual(['t11', 't1']);
    expect(messages(e, 't1')).toEqual(['t1-m1', 't1-m2']);
    expect(new Set(messages(e, 't1')).size).toBe(2);
  });

  it('the host-wide threadTodoCard value follows full, delta and unchanged replies, including true -> false', async () => {
    const host = new FakeHost();
    const e = engine(host);
    const flag = () => (e.getState().snapshot as unknown as { threadTodoCard?: boolean }).threadTodoCard;
    await e.request('poll');
    expect(flag()).toBe(false);
    host.threadTodoCard = true; host.touch('t1');
    await e.request('poll');
    expect(flag()).toBe(true);
    host.calls.length = 0;
    await e.request('poll');
    expect(e.getState().cursor.revision).toBe(host.revision);
    expect(flag()).toBe(true);
    host.threadTodoCard = false; host.touch('t1');
    await e.request('poll');
    expect(flag()).toBe(false);
    host.restart(); host.threadTodoCard = true;
    await e.request('poll');
    expect(flag()).toBe(true);
  });

  it('replaying a recording of the Mac server (full, then delta) reaches the same state as its fresh full', async () => {
    const r = recorded as unknown as { first: CompanionSyncReply; delta: CompanionSyncReply; fresh: CompanionSyncReply; openThreads: string[] };
    const replies = [r.first, r.delta];
    const sent: FetchArgs[] = [];
    const e = createCompanionSync({ fetch: async args => { sent.push(args); return replies.shift()!; }, log: () => {} });
    await e.setOpenThreads(r.openThreads);
    await e.request('poll');
    expect(sent[1].revision).toBe(r.first.sync!.revision);
    expect(sent[1].hostId).toBe(r.first.sync!.hostId);
    expect(sent[1].loadedThreads).toEqual(r.openThreads);
    const state = e.getState().snapshot as unknown as Record<string, unknown>;
    const fresh = r.fresh as unknown as Record<string, unknown>;
    for (const key of ['threads', 'projects', 'schedules', 'accounts', 'queueByThread', 'workspaces', 'threadTodoCard']) expect(state[key]).toEqual(fresh[key]);
  });

  describe('preemption: opening an unheld thread never queues behind a background fetch', () => {
    /** A fetcher whose every call is held until the test settles it. The host answers at call time, like the real one reading its state when the request lands. */
    function manual(host: FakeHost) {
      const calls: { args: FetchArgs; signal: AbortSignal; at: number; reply: CompanionSyncReply; resolve: () => void; reject: (e: Error) => void }[] = [];
      const logs: string[] = [];
      const clock = { t: 1000 };
      const e = createCompanionSync({
        fetch: (args, signal) => new Promise<CompanionSyncReply>((res, rej) => {
          const reply = host.answer(args);
          calls.push({ args, signal, at: clock.t, reply, resolve: () => res(reply), reject: err => rej(err) });
        }),
        now: () => clock.t, log: line => logs.push(line),
      });
      return { e, calls, logs, clock };
    }
    const tick = () => new Promise(r => setTimeout(r, 0));

    it('starts the fetch at once, ignores the old reply, and resolves every waiter with the new result', async () => {
      const host = new FakeHost();
      const { e, calls, logs, clock } = manual(host);
      const first = e.request('poll');
      calls[0].resolve(); await first;
      const base = e.getState().cursor.revision;
      const poll = e.request('poll');
      expect(calls).toHaveLength(2);
      host.touch('t1', 't1-m2');
      clock.t += 1500;
      const opened = e.setOpenThreads(['t2']);
      // Began before the old one resolved.
      expect(calls).toHaveLength(3);
      expect(calls[2].args.openThreads).toEqual(['t2']);
      expect(calls[2].args.revision).toBe(base);
      expect(calls[1].signal.aborted).toBe(true);
      expect(logs).toContain('ev=companion.sync.preempt reason=open thread=t2 superseded_reason=poll age_ms=1500');
      calls[2].resolve();
      const [pr, or] = await Promise.all([poll, opened]);
      expect(pr.ok).toBe(true); expect(or.ok).toBe(true);
      expect(e.getState().cursor.revision).toBe(host.revision);
      expect(e.loadedThreads()).toEqual(['t2']);
      expect(e.getState().inFlight).toBe(false);
      // The superseded reply arriving late is ignored.
      const stateBefore = e.getState().snapshot;
      calls[1].resolve(); await tick();
      expect(e.getState().snapshot).toBe(stateBefore);
      expect(e.getState().cursor.revision).toBe(host.revision);
      expect(calls).toHaveLength(3);
    });

    it('a superseded fetch that later rejects does not set lastError', async () => {
      const host = new FakeHost();
      const { e, calls } = manual(host);
      const base = e.request('poll'); calls[0].resolve(); await base;
      const poll = e.request('poll');
      const opened = e.setOpenThreads(['t3']);
      expect(calls).toHaveLength(3);
      calls[1].reject(new DOMException('Aborted', 'AbortError'));
      calls[2].resolve();
      expect((await opened).ok).toBe(true);
      expect((await poll).ok).toBe(true);
      await tick();
      expect(e.getState().lastError).toBeNull();
      expect(e.getState().inFlight).toBe(false);
    });

    it('a superseded failure arriving after a successful new fetch does not clobber it', async () => {
      const host = new FakeHost();
      const { e, calls } = manual(host);
      const base = e.request('poll'); calls[0].resolve(); await base;
      void e.request('poll');
      const opened = e.setOpenThreads(['t3']);
      calls[2].resolve(); await opened;
      calls[1].reject(new Error('connection lost')); await tick();
      expect(e.getState().lastError).toBeNull();
      expect(e.getState().lastOkAt).not.toBeNull();
    });

    it('does not preempt when the opened thread is already held (reopen from memory)', async () => {
      const host = new FakeHost();
      const { e, calls } = manual(host);
      const a = e.setOpenThreads(['t1']); calls[0].resolve(); await a;
      const b = e.setOpenThreads([]); calls[1].resolve(); await b;
      expect(e.loadedThreads()).toEqual([]);
      const poll = e.request('poll');
      expect(calls).toHaveLength(3);
      const reopened = e.setOpenThreads(['t1']);
      expect(calls).toHaveLength(3);
      expect(calls[2].signal.aborted).toBe(false);
      calls[2].resolve(); await tick();
      expect(calls).toHaveLength(4); // the normal trailing refresh
      calls[3].resolve();
      await Promise.all([poll, reopened]);
    });

    it('does not preempt a fetch that already includes the thread as open', async () => {
      const host = new FakeHost();
      const { e, calls } = manual(host);
      const base = e.request('poll'); calls[0].resolve(); await base;
      const a = e.setOpenThreads(['t1']);
      expect(calls).toHaveLength(2);
      const b = e.setOpenThreads(['t1', 't2']);
      expect(calls).toHaveLength(3); // t2 is not in the first fetch: preempts
      const c = e.setOpenThreads(['t1', 't2']);
      expect(calls).toHaveLength(3);
      const d = e.request('poll');
      expect(calls).toHaveLength(3);
      calls[2].resolve();
      await Promise.all([a, b, c]);
      calls[3]?.resolve();
      await d;
    });

    it('rapid A then B: B fetches at once with both open, A\'s superseded reply is dropped', async () => {
      const host = new FakeHost();
      const { e, calls, logs } = manual(host);
      const base = e.request('poll'); calls[0].resolve(); await base;
      const poll = e.request('poll');
      const a = e.setOpenThreads(['t1']);
      const b = e.setOpenThreads(['t2', 't1']);
      expect(calls).toHaveLength(4);
      expect(calls[2].args.openThreads).toEqual(['t1']);
      expect(calls[3].args.openThreads).toEqual(['t2', 't1']);
      expect(calls[1].signal.aborted && calls[2].signal.aborted).toBe(true);
      expect(logs.filter(l => l.startsWith('ev=companion.sync.preempt'))).toHaveLength(2);
      calls[3].resolve();
      const all = await Promise.all([poll, a, b]);
      expect(all.every(r => r.ok)).toBe(true);
      expect(e.loadedThreads().sort()).toEqual(['t1', 't2']);
      const snap = e.getState().snapshot;
      calls[2].resolve(); calls[1].resolve(); await tick();
      expect(e.getState().snapshot).toBe(snap);
    });

    it('a later request after a preemption coalesces into the trailing slot behind the new fetch', async () => {
      const host = new FakeHost();
      const { e, calls } = manual(host);
      const base = e.request('poll'); calls[0].resolve(); await base;
      void e.request('poll');
      void e.setOpenThreads(['t1']);
      const later = e.request('manual');
      expect(calls).toHaveLength(3);
      calls[2].resolve(); await tick();
      expect(calls).toHaveLength(4);
      calls[3].resolve();
      expect((await later).ok).toBe(true);
    });

    it('never throws away a full snapshot in flight for a thread: the thread follows as a delta, not a second full snapshot', async () => {
      const host = new FakeHost();
      const { e, calls, logs } = manual(host);
      const poll = e.request('poll');
      const opened = e.setOpenThreads(['t2']);
      expect(calls).toHaveLength(1);
      expect(calls[0].signal.aborted).toBe(false);
      expect(logs.some(l => l.startsWith('ev=companion.sync.preempt'))).toBe(false);
      calls[0].resolve(); await tick();
      expect(calls).toHaveLength(2);
      expect(calls[1].args.openThreads).toEqual(['t2']);
      expect(calls[1].args.revision).toBeGreaterThan(0);
      expect(calls[1].reply.sync?.kind).toBe('delta');
      calls[1].resolve();
      expect((await poll).ok && (await opened).ok).toBe(true);
      expect(e.loadedThreads()).toEqual(['t2']);
    });
  });
  it("keeps the owner's private row through full and delta syncs", async () => {
    const host = new FakeHost();
    host.threads.push({ id: 'priv', rev: 1, messages: [{ id: 'priv-m1', rev: 1 }], private: true });
    const e = engine(host);
    await e.request('manual');
    const priv = () => (e.getState().snapshot as unknown as { threads: { id: string; private?: boolean; privateOwner?: string }[] }).threads.find(t => t.id === 'priv');
    expect(priv()).toMatchObject({ private: true, privateOwner: 'device-1' });
    host.touch('priv', 'priv-m2');
    await e.request('manual');
    expect(priv()).toMatchObject({ private: true, privateOwner: 'device-1' });
    expect(host.calls.at(-1)!.revision).toBeGreaterThan(0);
  });

  describe('structural sharing: a reply that changes nothing keeps object identity', () => {
    it('an unchanged poll leaves the snapshot object itself untouched', async () => {
      const host = new FakeHost();
      const e = engine(host);
      await e.request('poll');
      await e.request('poll'); // the first unchanged reply may add ambient fields
      const first = e.getState().snapshot;
      await e.request('poll');
      expect(host.calls.at(-1)).toBeDefined();
      expect(e.getState().snapshot).toBe(first);
    });
    it('a delta keeps the identity of every row it did not touch', async () => {
      const host = new FakeHost();
      const e = engine(host);
      await e.request('poll');
      const before = rows(e) as { id: string }[];
      host.touch('t2');
      await e.request('poll');
      const after = rows(e) as { id: string }[];
      expect(after[0]).toBe(before[0]);
      expect(after[2]).toBe(before[2]);
      expect(after[1]).not.toBe(before[1]);
    });
    it('shareStructure matches id rows across reorders and returns prev when equal', () => {
      const a = { id: 'a', n: 1 }, b = { id: 'b', n: 2 };
      const prev = { rows: [a, b], meta: { x: 1 } };
      expect(shareStructure(prev, { rows: [{ id: 'a', n: 1 }, { id: 'b', n: 2 }], meta: { x: 1 } })).toBe(prev);
      const next = shareStructure(prev, { rows: [{ id: 'b', n: 2 }, { id: 'a', n: 1 }], meta: { x: 1 } });
      expect(next).not.toBe(prev);
      expect(next.rows[0]).toBe(b); expect(next.rows[1]).toBe(a); expect(next.meta).toBe(prev.meta);
      const changed = shareStructure(prev, { rows: [{ id: 'a', n: 9 }, { id: 'b', n: 2 }], meta: { x: 1 } });
      expect(changed.rows[0]).not.toBe(a); expect(changed.rows[1]).toBe(b);
    });
  });
});
