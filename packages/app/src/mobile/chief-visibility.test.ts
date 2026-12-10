import { describe, expect, it } from 'vitest';
import { buildDashboardModel } from './native-dashboard';
import { buildThreadsModel } from './native-threads';
import { listableSnapshot, selectThreads, type CompanionSnapshot, type CompanionThread } from './companion';
import { createFixtureClient } from './fixture-client';

const thread = (id: string, project: string, extra: Partial<CompanionThread> = {}): CompanionThread => ({
  id, project, title: `Title ${id}`, status: 'done', updated: 1000, messages: [], canReply: true, queued: 0, error: null, ...extra,
});
const snapshot: CompanionSnapshot = {
  projects: [
    { id: 'cmd', name: 'Master Chief', color: '#d98a3d', canStart: true, kind: 'commander' },
    { id: 'p1', name: 'Alpha', color: '#111111', canStart: true },
    { id: 'p2', name: 'Beta', color: '#222222', canStart: true },
    { id: 'm1', name: 'Alpha manager', color: '#111111', canStart: true, kind: 'manager', manages: 'p1' },
  ],
  threads: [
    thread('a', 'p1'), thread('b', 'p2'),
    thread('mgr-chat', 'm1', { title: 'Manager conversation', status: 'waiting', pending: { request_id: 'r', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } } as never }),
    thread('mgr-done', 'm1', { title: 'Manager earlier chat' }),
  ],
};

describe('listableSnapshot', () => {
  it('removes manager projects and their conversations and keeps everything else', () => {
    const listed = listableSnapshot(snapshot);
    expect(listed.projects.map(p => p.id)).toEqual(['cmd', 'p1', 'p2']);
    expect(listed.threads.map(t => t.id)).toEqual(['a', 'b']);
  });
  it('attributes a manager waiting on the owner to the managed project', () => {
    expect(listableSnapshot(snapshot).managerWaiting).toEqual({ p1: 1 });
  });
  it('leaves a snapshot without managers untouched', () => {
    const plain = { projects: snapshot.projects.slice(0, 3), threads: snapshot.threads.slice(0, 2) };
    expect(listableSnapshot(plain)).toEqual(plain);
  });
  it('keeps manager threads out of selectThreads (recents, search, drawer)', () => {
    const ids = selectThreads(listableSnapshot(snapshot), '', 'manager', 'all', 'recent').map(t => t.id);
    expect(ids).toEqual([]);
  });
});

describe('native models hide managers', () => {
  it('the dashboard lists no manager project and counts its waiting thread toward the managed project', () => {
    const model = buildDashboardModel(snapshot, true, '', {}, false);
    expect(model.projects.map(p => p.id)).toEqual(['p1', 'p2']);
    const alpha = model.projects.find(p => p.id === 'p1')!;
    expect(alpha.activity).toContain('1 need you');
    expect(model.projects.find(p => p.id === 'p2')!.activity).toContain('0 need you');
    expect(model.projectGroups.flatMap(g => g.projects)).toEqual(['p1', 'p2']);
    // The manager's own thread is not a recent row of its project, and not a "Needs you" row.
    expect(alpha.recent.map(t => t.title)).toEqual(['Title a']);
    expect(model.needsYou).toEqual([]);
  });
  it('the drawer model has no manager group, recent row or project option', () => {
    const model = buildThreadsModel({ data: snapshot, read: {}, selected: '', project: '', query: '', filter: 'all', olderPages: {} });
    expect(model.groups.map(g => g.project)).not.toContain('m1');
    expect(model.projectOptions.map(o => o.id)).not.toContain('m1');
    const titles = [...model.recent.threads, ...model.recentSection.threads, ...model.groups.flatMap(g => g.threads)].map(t => t.title);
    expect(titles.some(t => t.startsWith('Manager'))).toBe(false);
  });
  it('the fixture snapshot shows the manager, hides it from the dashboard and still opens it', async () => {
    const full = await createFixtureClient().snapshot(new AbortController().signal);
    expect(full.projects.some(p => p.kind === 'manager' && p.manages === 'freddai')).toBe(true);
    const model = buildDashboardModel(full, true, '', {}, false);
    expect(model.projects.map(p => p.id)).not.toContain('freddai-manager');
    expect(model.projects.find(p => p.id === 'freddai')!.recent.map(t => t.title)).not.toContain('Freddai manager chat');
  });
});
