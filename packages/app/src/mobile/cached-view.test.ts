import { describe, expect, it } from 'vitest';
import type { CompanionSnapshot } from './companion';
import { createCompanionSync } from './companion-sync';
import { listForDisk, mergeCachedView, removedTranscripts, stripSnapshot, transcriptForDisk, type CachedTranscript } from './cached-view';
import { createTestHost, msg, row } from './test-companion-host';

const cachedA: CachedTranscript = { messages: [msg('a1', 'old one'), msg('a2', 'old two')], historyBefore: null, updated: 5 };
const listOf = (...rows: ReturnType<typeof row>[]): CompanionSnapshot => ({ projects: [{ id: 'p', name: 'P', color: '#000', canStart: true }], threads: rows });
const stripped = (s: CompanionSnapshot) => stripSnapshot(s);

describe('mergeCachedView', () => {
  it('before the network: the disk list, every row marked stale, a cached transcript shown as fromCache', () => {
    const list = stripped(listOf(row('a', 'A', [msg('a1', 'x')]), row('b', 'B', [msg('b1', 'y')])));
    const view = mergeCachedView(null, list, { a: cachedA })!;
    expect(view.stale).toBe(true);
    expect(view.threads.map(t => t.stale)).toEqual([true, true]);
    expect(view.threads[0]).toMatchObject({ id: 'a', fromCache: true, messagesLoaded: true });
    expect(view.threads[0].messages.map(m => m.id)).toEqual(['a1', 'a2']);
    expect(view.threads[1]).toMatchObject({ id: 'b', messagesLoaded: false, messages: [] });
    expect(view.threads[1].fromCache).toBeUndefined();
  });

  it('a network transcript replaces the cached one wholesale: no duplicates', () => {
    const net = listOf(row('a', 'A', [msg('a1', 'old one'), msg('a2', 'old two'), msg('a3', 'new')]));
    const view = mergeCachedView(net, stripped(net), { a: cachedA })!;
    expect(view.stale).toBeUndefined();
    expect(view.threads[0].fromCache).toBeUndefined();
    expect(view.threads[0].messages.map(m => m.id)).toEqual(['a1', 'a2', 'a3']);
    expect(view.threads[0]).toBe(net.threads[0]);
  });

  it('a row the engine does not hold yet shows the disk copy, then the network copy once held', () => {
    const closed = listOf(row('a', 'A', [], { messagesLoaded: false }));
    expect(mergeCachedView(closed, null, { a: cachedA })!.threads[0].messages).toHaveLength(2);
    expect(mergeCachedView(closed, null, {})!.threads[0].messagesLoaded).toBe(false);
  });

  it('keeps unchanged rows reference-equal and never mutates its inputs', () => {
    const net = Object.freeze(listOf(row('a', 'A', [], { messagesLoaded: false }), row('b', 'B', [msg('b1', 'x')]))) as CompanionSnapshot;
    const first = mergeCachedView(net, null, { a: cachedA })!;
    const again = mergeCachedView({ ...net }, null, { a: cachedA })!;
    expect(again.threads[0]).toBe(first.threads[0]);
    expect(again.threads[1]).toBe(net.threads[1]);
    expect(net.threads[0].messages).toEqual([]);
  });

  it('disk data is never reported to the Mac as held: loadedThreads comes from network transcripts only, and the first reply is a full snapshot', async () => {
    const host = createTestHost([row('a', 'A', [msg('a1', 'fresh')])]);
    const sync = createCompanionSync({ fetch: (args, signal) => host.client.snapshot(signal, args.thread, args) as never, log: () => {} });
    const cachedList = stripped(listOf(row('a', 'A', [msg('a1', 'stale')])));
    // The view shows the cached transcript, the engine knows nothing.
    expect(mergeCachedView(sync.getState().snapshot, cachedList, { a: cachedA })!.threads[0].fromCache).toBe(true);
    await sync.setOpenThreads(['a']);
    expect(host.calls[0].args).toMatchObject({ revision: 0, loadedThreads: [] });
    expect(sync.getState().cursor.revision).toBeGreaterThan(0);
    expect(sync.loadedThreads()).toEqual(['a']);
    const view = mergeCachedView(sync.getState().snapshot, cachedList, { a: cachedA })!;
    expect(view.threads[0].messages.map(m => m.text)).toEqual(['fresh']);
    sync.dispose();
  });
});

describe('disk entries', () => {
  it('a thread that left the snapshot has its entry removed; nothing is removed before a network snapshot', () => {
    const net = listOf(row('a', 'A'));
    expect(removedTranscripts(net, ['a', 'gone'])).toEqual(['gone']);
    expect(removedTranscripts(null, ['a', 'gone'])).toEqual([]);
  });

  it('keeps only the newest 200 messages and points older history at the first kept one', () => {
    const many = Array.from({ length: 250 }, (_, i) => msg(`m${i}`, `t${i}`));
    const out = transcriptForDisk(row('a', 'A', many))!;
    expect(out.messages).toHaveLength(200);
    expect(out.messages[0].id).toBe('m50');
    expect(out.historyBefore).toBe('m50');
    expect(transcriptForDisk(row('a', 'A', [], { messagesLoaded: false }))).toBeNull();
  });

  it('trims the list to fit by dropping the least recently updated threads first', () => {
    const rows = Array.from({ length: 400 }, (_, i) => row(`t${i}`, `Thread ${i} ${'x'.repeat(200)}`, [], { updated: i, messagesLoaded: false }));
    const full = listOf(...rows);
    const fits = listForDisk(full, 10_000_000);
    expect(fits.trimmed).toBeNull();
    const { list, bytes, trimmed } = listForDisk(full, 30_000);
    expect(trimmed).toMatchObject({ totalThreads: 400 });
    expect(bytes).toBeLessThanOrEqual(30_000);
    expect(list.threads.length).toBe(trimmed!.keptThreads);
    expect(list.threads.every(t => t.updated >= 400 - trimmed!.keptThreads - 1)).toBe(true);
    expect(JSON.stringify(list)).not.toContain('"text"');
  });
});

describe('private threads on disk', () => {
  it('are left out of the disk list and have no transcript entry', () => {
    const list = listOf(row('a', 'A', [msg('a1', 'x')]), row('priv', 'Private thread', [msg('p1', 'secret')], { private: true }));
    expect(stripSnapshot(list).threads.map(t => t.id)).toEqual(['a']);
    expect(listForDisk(list).list.threads.map(t => t.id)).toEqual(['a']);
    expect(JSON.stringify(listForDisk(list).list)).not.toContain('secret');
    expect(transcriptForDisk(row('priv', 'Private thread', [msg('p1', 'secret')], { private: true }))).toBeNull();
    expect(transcriptForDisk(row('a', 'A', [msg('a1', 'x')]))).not.toBeNull();
  });
});
