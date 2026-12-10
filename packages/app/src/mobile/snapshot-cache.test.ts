import { afterEach, expect, it, vi } from 'vitest';
import type { CompanionSnapshot } from './companion';
import { clearSnapshotCache, readSnapshotCache, SNAPSHOT_CACHE_VERSION, stripSnapshot, writeSnapshotCache } from './snapshot-cache';

afterEach(() => { clearSnapshotCache(); localStorage.clear(); });
const full: CompanionSnapshot = {
  projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: true }],
  threads: [{ id: 't1', project: 'a', title: 'Fix login', status: 'done', updated: 5, canReply: true, queued: 1, error: null, messages: [{ id: 'm1', role: 'user', text: 'secret prompt body' }] as never, queue: [{ id: 'q', prompt: 'queued secret', attachments: 0 }] }],
};

it('strips message bodies and queued prompts but keeps list metadata', () => {
  const out = JSON.stringify(stripSnapshot(full));
  expect(out).not.toContain('secret');
  const [t] = stripSnapshot(full).threads;
  expect(t).toMatchObject({ id: 't1', title: 'Fix login', status: 'done', updated: 5, project: 'a', messagesLoaded: false, messages: [] });
});

it('round-trips, drops a version mismatch loudly, and is scoped per pairing', () => {
  writeSnapshotCache(full);
  expect(readSnapshotCache()?.threads[0].title).toBe('Fix login');
  expect(localStorage.getItem('freddai.companion.snapshotCache')).not.toContain('secret');
  localStorage.setItem('freddai.companion.outboxScope', 'other-mac');
  expect(readSnapshotCache()).toBeNull();
  localStorage.removeItem('freddai.companion.outboxScope');
  const log = vi.fn();
  localStorage.setItem('freddai.companion.snapshotCache', JSON.stringify({ version: SNAPSHOT_CACHE_VERSION + 1, snapshot: full }));
  expect(readSnapshotCache(log)).toBeNull();
  expect(log).toHaveBeenCalledWith('companion.cache_dropped', expect.objectContaining({ reason: 'version-or-shape' }));
  expect(localStorage.getItem('freddai.companion.snapshotCache')).toBeNull();
});

it('a snapshot over the size cap is trimmed to the most recent threads, never silently dropped', () => {
  const log = vi.fn();
  const threads = Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, project: 'a', title: 'x'.repeat(5000), status: 'done', updated: i, canReply: true, queued: 0, error: null, messages: [] })) as never;
  writeSnapshotCache({ projects: [{ id: 'a', name: 'A', color: '#000', canStart: true }], threads }, log);
  const got = readSnapshotCache(log);
  expect(got?.projects.length).toBe(1);
  expect(got!.threads.length).toBeGreaterThan(0);
  expect(got!.threads.length).toBeLessThan(400);
  expect(got!.threads[0].updated).toBeGreaterThanOrEqual(got!.threads.at(-1)!.updated);
  expect(log).toHaveBeenCalledWith('companion.cache_trimmed', expect.objectContaining({ totalThreads: 400 }));
});
