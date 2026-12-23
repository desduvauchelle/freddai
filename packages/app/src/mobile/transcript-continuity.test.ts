import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache/memory-invoke';
import { companionScope, threadKey } from '../cache/cache-scope';
import { createViewCache } from '../cache/view-cache';
import type { CompanionSnapshot, CompanionThread } from './companion';
import { createCompanionViewCache, currentViewScope, OUTBOX_SCOPE_KEY } from './companion-cache';
import { createCompanionSync } from './companion-sync';
import { mergeCachedView, newerTranscript, transcriptForDisk, type CachedTranscript } from './cached-view';
import type { Outgoing } from './outbox';
import { createTestHost, msg, row } from './test-companion-host';
import { deriveThreadTask, outgoingPreview, threadReplyState } from './thread-conversation-logic';
import { FILL_PAGE_BUDGET, openThreadIds, shouldAutoLoadOlder, shouldFillViewport, userScrolledUp } from './transcript-continuity';

const syncFor = (host: ReturnType<typeof createTestHost>) => createCompanionSync({ fetch: (args, signal) => host.client.snapshot(signal, args.thread, args) as never, log: () => {} });
const rowOf = (sync: ReturnType<typeof syncFor>, id: string) => sync.getState().snapshot!.threads.find(t => t.id === id) as CompanionThread & { stale?: boolean };

describe('sync: an unloaded answer never wipes a held transcript', () => {
  it('keeps messages, window and last canReply, takes the Mac metadata, marks the row stale and asks for it whole again', async () => {
    const host = createTestHost([row('chief', 'Chief', [msg('c1', 'one'), msg('c2', 'two')], { historyBefore: 'c0' }), row('proj', 'Project thread', [msg('p1', 'x')])]);
    const sync = syncFor(host);
    await sync.setOpenThreads(['chief']);
    expect(rowOf(sync, 'chief')).toMatchObject({ messagesLoaded: true, canReply: true });
    // The project thread opens in a sheet and Chief leaves the open set (the pre-fix behaviour).
    await sync.setOpenThreads(['proj']);
    host.update('chief', t => ({ ...t, title: 'Chief renamed', status: 'running' }));
    await sync.request('manual');
    const held = rowOf(sync, 'chief');
    expect(held.title).toBe('Chief renamed');
    expect(held.status).toBe('running');
    expect(held).toMatchObject({ messagesLoaded: true, stale: true, canReply: true, historyBefore: 'c0' });
    expect(held.messages.map(m => m.id)).toEqual(['c1', 'c2']);
    // A stale transcript is never reported as held: the Mac must send it whole, not a delta on top.
    await sync.setOpenThreads(['proj', 'chief']);
    expect(host.calls.at(-1)!.args.loadedThreads).not.toContain('chief');
    const live = rowOf(sync, 'chief');
    expect(live.stale).toBeUndefined();
    expect(live.messagesLoaded).toBe(true);
    expect(sync.loadedThreads()).toContain('chief');
    sync.dispose();
  });

  it('a loaded row stays authoritative: new messages replace the held ones and a closed thread becomes closed', async () => {
    const host = createTestHost([row('a', 'A', [msg('a1', 'one')])]);
    const sync = syncFor(host);
    await sync.setOpenThreads(['a']);
    host.update('a', t => ({ ...t, messages: [...t.messages, msg('a2', 'two')], canReply: false }));
    await sync.request('manual');
    const live = rowOf(sync, 'a');
    expect(live.messages.map(m => m.id)).toEqual(['a1', 'a2']);
    expect(live.canReply).toBe(false);
    expect(live.stale).toBeUndefined();
    sync.dispose();
  });

  it('a thread never held stays unloaded (nothing to keep)', async () => {
    const host = createTestHost([row('a', 'A', [msg('a1', 'one')]), row('b', 'B', [msg('b1', 'x')])]);
    const sync = syncFor(host);
    await sync.setOpenThreads(['a']);
    expect(rowOf(sync, 'b')).toMatchObject({ messagesLoaded: false, messages: [] });
    sync.dispose();
  });
});

describe('reply state is never inferred from unknown', () => {
  const unloaded = row('t', 'T', [], { messagesLoaded: false, canReply: false });
  const list = (r: CompanionThread): CompanionSnapshot => ({ projects: [], threads: [r] });
  it('an unloaded row, and a disk copy without a saved canReply, are unknown', () => {
    expect(threadReplyState(unloaded)).toBe('unknown');
    const old: CachedTranscript = { messages: [msg('m1', 'hi')], historyBefore: null, updated: 3 };
    const view = mergeCachedView(null, list(unloaded), { t: old })!.threads[0];
    expect(view.fromCache).toBe(true);
    expect(threadReplyState(view)).toBe('unknown');
  });
  it('a disk copy that saved canReply carries it, open or closed', () => {
    const open: CachedTranscript = { messages: [msg('m1', 'hi')], historyBefore: null, updated: 3, canReply: true };
    const closed: CachedTranscript = { ...open, canReply: false };
    expect(threadReplyState(mergeCachedView(null, list(unloaded), { t: open })!.threads[0])).toBe('open');
    expect(threadReplyState(mergeCachedView(null, list(unloaded), { t: closed })!.threads[0])).toBe('closed');
  });
  it('a live loaded row says what the Mac said: a really closed thread is closed', () => {
    expect(threadReplyState(row('t', 'T', [msg('m', 'x')], { canReply: false }))).toBe('closed');
    expect(threadReplyState(row('t', 'T', [msg('m', 'x')], { canReply: true }))).toBe('open');
    expect(threadReplyState(undefined)).toBe('unknown');
  });
  it('the transcript written to disk carries canReply, and a stale (kept) row is never written', () => {
    expect(transcriptForDisk(row('t', 'T', [msg('m', 'x')], { canReply: true }))?.canReply).toBe(true);
    expect(transcriptForDisk(row('t', 'T', [msg('m', 'x')], { canReply: false }))?.canReply).toBe(false);
    expect(transcriptForDisk({ ...row('t', 'T', [msg('m', 'x')]), stale: true } as CompanionThread)).toBeNull();
  });
});

describe('newerTranscript', () => {
  const at = (updated: number, ...ids: string[]): CachedTranscript => ({ messages: ids.map(id => msg(id, id)), historyBefore: null, updated });
  it('an older copy never replaces a newer one, in either order', () => {
    const older = at(5, 'a'), newer = at(9, 'a', 'b');
    expect(newerTranscript(older, newer)).toBe(newer);
    expect(newerTranscript(newer, older)).toBe(newer);
    expect(newerTranscript(undefined, older)).toBe(older);
  });
  it('same updated: the copy with more messages wins', () => {
    const short = at(5, 'a'), long = at(5, 'a', 'b');
    expect(newerTranscript(short, long)).toBe(long);
    expect(newerTranscript(long, short)).toBe(long);
  });
});

describe('disk cache as the live fallback', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());
  const chief = (messages: string[], updated: number, canReply = true) => row('chief', 'Chief', messages.map(id => msg(id, id)), { updated, canReply });
  it('a read sees the newest write even before its debounced write reached disk, and a later write replaces an earlier read', async () => {
    const invoke = createMemoryViewCacheInvoke();
    const cache = createCompanionViewCache(invoke, 'scope-1');
    cache.writeTranscript(chief(['c1'], 1));
    await cache.flush();
    const first = await cache.readTranscript('chief');
    expect(first?.messages.map(m => m.id)).toEqual(['c1']);
    // Newer transcript written (debounce pending): re-reading returns it, not the first copy.
    cache.writeTranscript(chief(['c1', 'c2'], 2));
    const second = await cache.readTranscript('chief');
    expect(second?.messages.map(m => m.id)).toEqual(['c1', 'c2']);
    expect(second?.canReply).toBe(true);
    cache.dispose();
  });
  it('writeTranscript with now: writes through immediately, even for the same row object', async () => {
    const invoke = createMemoryViewCacheInvoke();
    const cache = createCompanionViewCache(invoke, 'scope-1');
    const thread = chief(['c1'], 1);
    cache.writeTranscript(thread);
    cache.writeTranscript(thread, { now: true });
    await new Promise(r => setTimeout(r, 0));
    const onDisk = await createViewCache(invoke, 'scope-1').get<CachedTranscript>(threadKey('chief'));
    expect(onDisk?.messages.map(m => m.id)).toEqual(['c1']);
    cache.dispose();
  });
  it('stays bounded to the 200 newest messages', async () => {
    const invoke = createMemoryViewCacheInvoke();
    const cache = createCompanionViewCache(invoke, 'scope-1');
    cache.writeTranscript(chief(Array.from({ length: 250 }, (_, i) => `m${String(i).padStart(3, '0')}`), 1));
    const read = await cache.readTranscript('chief');
    expect(read?.messages).toHaveLength(200);
    expect(read?.messages.at(-1)?.id).toBe('m249');
    expect(read?.historyBefore).toBe('m050');
    cache.dispose();
  });
  it('is scoped per pairing: another pairing, host or workspace never reads this copy', async () => {
    const invoke = createMemoryViewCacheInvoke();
    localStorage.setItem(OUTBOX_SCOPE_KEY, 'pairing-A');
    const a = createCompanionViewCache(invoke, currentViewScope());
    a.writeTranscript(chief(['c1'], 1));
    await a.flush();
    localStorage.setItem(OUTBOX_SCOPE_KEY, 'pairing-B');
    expect(currentViewScope()).not.toBe(companionScope('pairing-A', 'paired-mac'));
    const b = createCompanionViewCache(invoke, currentViewScope());
    expect(await b.readTranscript('chief')).toBeNull();
    expect(companionScope('d', 'host-1')).not.toBe(companionScope('d', 'host-2'));
    expect(companionScope('d', 'h', 'ws1')).not.toBe(companionScope('d', 'h'));
    a.dispose(); b.dispose();
  });
});

describe('pending outbox messages against cached and host rows', () => {
  const pending = (id: string, prompt: string, ordinal = 1): Outgoing => ({ id, thread: 'chief', project: 'p', prompt, ordinal, startsTurn: true, acknowledged: false, attachments: [] });
  it('shows the unsent message over a cached transcript, once', () => {
    const task = { ...row('chief', 'C', [msg('c1', 'earlier', 'user')]), fromCache: true } as CompanionThread;
    expect(outgoingPreview([pending('o1', 'ship it')], task, true).map(p => p.id)).toEqual(['o1']);
  });
  it('no duplicate once the host (or a newer cache copy) echoes it, matched by text and ordinal', () => {
    const echoed = row('chief', 'C', [msg('c1', 'ship it', 'user')]);
    expect(outgoingPreview([pending('o1', 'ship it')], echoed, true)).toEqual([]);
    // The same text sent twice: the second send still shows until its own echo arrives.
    expect(outgoingPreview([pending('o2', 'ship it', 2)], echoed, true).map(p => p.id)).toEqual(['o2']);
  });
  it('a pending reply keeps the thread starting over a held row, with no extra rows', () => {
    const held = row('chief', 'C', [msg('c1', 'hi', 'user')], { status: 'done' });
    const derived = deriveThreadTask([held], [pending('o1', 'again')], 'chief');
    expect(derived.pendingMessages.map(m => m.id)).toEqual(['o1']);
    expect(derived.task?.messages).toHaveLength(1);
  });
});

describe('open set and scrolling rules', () => {
  it('keeps Master Chief open while a sheet covers it, and drops it once the sheet is gone and another thread is shown', () => {
    const base = { screen: 'conversation', selected: 'proj1', covered: [] as string[] };
    expect(openThreadIds({ ...base, underSheet: 'cmd1' })).toEqual(['proj1', 'cmd1']);
    expect(openThreadIds(base)).toEqual(['proj1']);
    // Back on Chief after the close: it is the visible thread again.
    expect(openThreadIds({ screen: 'conversation', selected: 'cmd1', covered: [], underSheet: null })).toEqual(['cmd1']);
  });
  it('covered sheets, call targets and outbox stubs', () => {
    expect(openThreadIds({ screen: 'conversation', selected: 'a', covered: ['b'], callThread: 'a', underSheet: 'b', backgroundCall: 'c', callCommander: 'outbox:x' })).toEqual(['a', 'b', 'c']);
  });
  it('never auto-loads older messages while the row is from cache, stale or unloaded, or after a shrink', () => {
    const near = { upward: true, scrollTop: 40, error: false, notLive: false, loaded: true };
    expect(shouldAutoLoadOlder(near)).toBe(true);
    expect(shouldAutoLoadOlder({ ...near, notLive: true })).toBe(false);
    expect(shouldAutoLoadOlder({ ...near, loaded: false })).toBe(false);
    expect(shouldAutoLoadOlder({ ...near, error: true })).toBe(false);
    expect(shouldAutoLoadOlder({ ...near, upward: false })).toBe(false);
    expect(shouldAutoLoadOlder({ ...near, scrollTop: 400 })).toBe(false);
    expect(userScrolledUp({ top: 900, height: 2000 }, { top: 120, height: 1000 })).toBe(false);
    expect(userScrolledUp({ top: 900, height: 2000 }, { top: 700, height: 2000 })).toBe(true);
  });
});

describe('filling the screen: a window whose rows are all hidden pages back by itself', () => {
  const blank = { hasOlder: true, loading: false, error: false, scrollHeight: 700, clientHeight: 700, pages: 0 };
  it('pages back while what is drawn cannot be scrolled', () => {
    expect(shouldFillViewport(blank)).toBe(true);
    expect(shouldFillViewport({ ...blank, scrollHeight: 850 })).toBe(true);
  });
  it('stops once the screen is filled, history ends, a page is loading or failed, or the budget is spent', () => {
    expect(shouldFillViewport({ ...blank, scrollHeight: 900 })).toBe(false);
    expect(shouldFillViewport({ ...blank, hasOlder: false })).toBe(false);
    expect(shouldFillViewport({ ...blank, loading: true })).toBe(false);
    expect(shouldFillViewport({ ...blank, error: true })).toBe(false);
    expect(shouldFillViewport({ ...blank, pages: FILL_PAGE_BUDGET })).toBe(false);
  });
  it('never pages for a viewport that is not laid out', () => {
    expect(shouldFillViewport({ ...blank, scrollHeight: 0, clientHeight: 0 })).toBe(false);
  });
});
