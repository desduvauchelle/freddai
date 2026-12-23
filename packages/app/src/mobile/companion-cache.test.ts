import { describe, expect, it } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache/memory-invoke';
import type { CompanionThread } from './companion';
import { createCompanionViewCache } from './companion-cache';

const thread = (over: Partial<CompanionThread> = {}): CompanionThread => ({ id: 't1', project: 'p', title: 'T', status: 'done', updated: 5, messages: [{ id: 'm1', role: 'user', text: 'hi' }], messagesLoaded: true, canReply: true, queued: 0, error: null, ...over } as CompanionThread);
const counting = () => {
  const inner = createMemoryViewCacheInvoke();
  const counts: Record<string, number> = {};
  const invoke = (async (cmd: string, args?: Record<string, unknown>) => { counts[cmd] = (counts[cmd] ?? 0) + 1; return inner(cmd, args); }) as typeof inner;
  return { invoke, counts, inner };
};

describe('companion view cache', () => {
  it('skips a write whose content equals what is already on disk', async () => {
    const { invoke, counts } = counting();
    const cache = createCompanionViewCache(invoke, 'scope-a');
    cache.writeTranscript(thread()); await cache.flush();
    expect(counts.view_cache_put).toBe(1);
    cache.writeTranscript(thread()); await cache.flush(); // a new row object with the same content
    cache.writeTranscript(thread(), { now: true });
    expect(counts.view_cache_put).toBe(1);
    cache.writeTranscript(thread({ messages: [{ id: 'm1', role: 'user', text: 'hi' }, { id: 'm2', role: 'assistant', text: 'yo' }] as never })); await cache.flush();
    expect(counts.view_cache_put).toBe(2);
    cache.dispose();
  });
  it('reads a cached transcript from disk once, however often it is asked for', async () => {
    const { invoke, counts } = counting();
    const writer = createCompanionViewCache(invoke, 'scope-b');
    writer.writeTranscript(thread()); await writer.flush(); writer.dispose();
    const cache = createCompanionViewCache(invoke, 'scope-b');
    const [a, b] = await Promise.all([cache.readTranscript('t1'), cache.readTranscript('t1')]);
    const c = await cache.readTranscript('t1');
    expect(counts.view_cache_get).toBe(1);
    expect(a?.messages).toHaveLength(1); expect(b?.messages).toHaveLength(1); expect(c?.messages).toHaveLength(1);
    // A newer write is still seen by the next read.
    cache.writeTranscript(thread({ updated: 9, messages: [{ id: 'm1', role: 'user', text: 'hi' }, { id: 'm2', role: 'assistant', text: 'yo' }] as never }));
    expect((await cache.readTranscript('t1'))?.messages).toHaveLength(2);
    cache.dispose();
  });
  it('a removed transcript is read from disk again', async () => {
    const { invoke, counts } = counting();
    const cache = createCompanionViewCache(invoke, 'scope-c');
    cache.writeTranscript(thread()); await cache.flush();
    await cache.readTranscript('t1');
    cache.removeTranscript('t1'); await cache.flush();
    expect(await cache.readTranscript('t1')).toBeNull();
    expect(counts.view_cache_get).toBe(2);
    cache.dispose();
  });
});
