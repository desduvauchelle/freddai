import { describe, expect, it } from 'vitest';
import { buildDashboardModel } from './native-dashboard';
import { listableSnapshot, selectThreads, type CompanionSnapshot, type CompanionThread } from './companion';
import { dashboardFixture, FIXTURE_SCHEDULES } from '../scoutBucketThreads.fixture';

const { threads, visible, hidden } = dashboardFixture();
const snapshot: CompanionSnapshot = {
  projects: [{ id: 'p1', name: 'Alpha', color: '#111', canStart: true }],
  threads: threads as unknown as CompanionThread[],
  schedules: FIXTURE_SCHEDULES.map(s => ({ ...s, project: 'p1' })) as never,
};

describe('phone lists hide quiet Scout-bucket polls', () => {
  it('listableSnapshot keeps exactly the visible threads and leaves the raw snapshot whole', () => {
    expect(listableSnapshot(snapshot).threads.map(t => t.id).sort()).toEqual([...visible].sort());
    expect(snapshot.threads).toHaveLength(60);
    expect(hidden.every(id => snapshot.threads.some(t => t.id === id))).toBe(true);
  });
  it('selectThreads and the dashboard model list only the visible threads', () => {
    expect(selectThreads(listableSnapshot(snapshot), '', '', 'all', 'recent').map(t => t.id).sort()).toEqual([...visible].sort());
    const model = buildDashboardModel(snapshot, true, '', {}, false, Date.now(), false, {}, [], false, [], 50);
    const ids = new Set([...model.recentThreads, ...model.projects.flatMap(p => p.recent)].map(t => (t as { id: string }).id));
    for (const id of hidden) expect(ids.has(id)).toBe(false);
    expect(ids.has('waiting')).toBe(true);
    expect(ids.has('failed')).toBe(true);
    for (const id of ids) expect(visible).toContain(id);
  });
  it('without schedules in the snapshot nothing but Scout threads is hidden', () => {
    const listed = listableSnapshot({ ...snapshot, schedules: undefined }).threads.map(t => t.id);
    expect(listed).toContain('quiet-0');
    expect(listed).not.toContain('scout-done');
    expect(listed).toContain('scout-waiting');
  });
});
