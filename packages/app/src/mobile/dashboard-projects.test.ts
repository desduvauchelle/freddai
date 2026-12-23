import { expect, it } from 'vitest';
import { dashboardProjectGroups, PINNED_GROUP_ID } from './dashboard-projects';
import { buildDashboardModel } from './native-dashboard';
import type { CompanionSnapshot } from './companion';

const snapshot: CompanionSnapshot = {
  projects: ['a', 'b', 'c'].map(id => ({ id, name: id, color: '#777', canStart: true })), threads: [],
  workspaces: [
    { id: 'work', name: 'Work', color: '#777', projects: ['b', 'a'] },
    { id: 'empty', name: 'Empty', color: '#777', projects: ['missing'] },
    { id: 'home', name: 'Home', color: '#777', projects: ['a'] },
  ],
};
it('groups memberships in workspace order, omits empty groups, and keeps unassigned projects', () => {
  const groups = dashboardProjectGroups(snapshot).map(group => ({ ...group, projects: group.projects.map(p => p.id) }));
  expect(groups).toEqual([
    { id: 'work', name: 'Work', projects: ['a', 'b'] },
    { id: 'home', name: 'Home', projects: ['a'] },
    { id: '', name: 'Other projects', projects: ['c'] },
  ]);
  expect(buildDashboardModel(snapshot, true, '', {}, false).projectGroups).toEqual(groups);
});
it('retains ungrouped shortcuts for older hosts and excludes Commander', () => {
  const data = { ...snapshot, workspaces: undefined, projects: [...snapshot.projects, { id: 'chief', name: 'Chief', kind: 'commander' as const, color: '#777', canStart: true }] };
  expect(dashboardProjectGroups(data)).toEqual([{ id: '', name: null, projects: snapshot.projects }]);
});
it('omits other workspace groups when the snapshot is filtered', () => {
  expect(dashboardProjectGroups({ ...snapshot, projects: [snapshot.projects[1]!] }).map(g => g.name)).toEqual(['Work']);
});

it('links only the three most recent live threads using desktop user-message recency', () => {
  const threads = ['old', 'first', 'second', 'third', 'archived', 'other'].map((id, i) => ({
    id, title: id, project: id === 'other' ? 'b' : 'a', status: id === 'archived' ? 'archived' : 'done',
    updated: 100 + i, last_user_message_at: id === 'first' ? 500 : 100 + i,
    messages: [], canReply: false, queued: 0, error: null,
  }));
  const model = buildDashboardModel({ ...snapshot, threads }, false, '', {}, false);
  expect(model.projects[0]!.recent.map(t => t.id)).toEqual(['first', 'third', 'second']);
});

const withPins = (pinned: string[], extra: Partial<CompanionSnapshot> = {}) => ({ ...snapshot, ...extra, projects: snapshot.projects.map(p => ({ ...p, dashboard_pinned: pinned.includes(p.id) })) });
const ids = (data: ReturnType<typeof withPins>) => dashboardProjectGroups(data).map(g => ({ id: g.id, name: g.name, projects: g.projects.map(p => p.id) }));
it('puts pinned projects first, once, and keeps their workspace membership out of the lower groups', () => {
  expect(ids(withPins(['b', 'a']))).toEqual([
    { id: PINNED_GROUP_ID, name: 'Pinned', projects: ['a', 'b'] },
    { id: '', name: 'Other projects', projects: ['c'] },
  ]);
  // a multi-workspace project appears only in Pinned; unpinned neighbours keep their groups
  expect(ids(withPins(['a']))).toEqual([
    { id: PINNED_GROUP_ID, name: 'Pinned', projects: ['a'] },
    { id: 'work', name: 'Work', projects: ['b'] },
    { id: '', name: 'Other projects', projects: ['c'] },
  ]);
});
it('keeps the single unnamed group without pins and names the remainder when pinned without workspaces', () => {
  const plain = { ...withPins([]), workspaces: undefined };
  expect(ids(plain)).toEqual([{ id: '', name: null, projects: ['a', 'b', 'c'] }]);
  expect(ids({ ...withPins(['b']), workspaces: undefined })).toEqual([{ id: PINNED_GROUP_ID, name: 'Pinned', projects: ['b'] }, { id: '', name: 'Other projects', projects: ['a', 'c'] }]);
  expect(ids({ ...withPins(['a', 'b', 'c']), workspaces: undefined })).toEqual([{ id: PINNED_GROUP_ID, name: 'Pinned', projects: ['a', 'b', 'c'] }]);
  expect(ids(withPins(['a', 'b', 'c'])).map(g => g.id)).toEqual([PINNED_GROUP_ID]);
});
it('never pins Commander and exposes pinned in the native model', () => {
  const data = withPins(['a']); data.projects.push({ id: 'chief', name: 'Chief', kind: 'commander' as const, color: '#777', canStart: true, dashboard_pinned: true } as never);
  expect(ids(data)[0]).toEqual({ id: PINNED_GROUP_ID, name: 'Pinned', projects: ['a'] });
  const model = buildDashboardModel(data, true, '', {}, false);
  expect(model.projectGroups[0]).toEqual({ id: PINNED_GROUP_ID, name: 'Pinned', projects: ['a'] });
  expect(model.projects.map(p => [p.id, p.pinned])).toEqual([['a', true], ['b', false], ['c', false]]);
});

it('orders dashboard projects: saved drag order, then thread recency, then list order (desktop and phone share this)', async () => {
  const { orderDashboardProjects } = await import('./dashboard-projects');
  const projects = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  const threads = [{ id: 't1', project: 'a', updated: 1 }, { id: 't2', project: 'c', updated: 5 }] as never[];
  expect(orderDashboardProjects(projects, threads, ['d', 'gone']).map(p => p.id)).toEqual(['d', 'c', 'a', 'b']);
  expect(orderDashboardProjects(projects, threads).map(p => p.id)).toEqual(['c', 'a', 'b', 'd']);
});
it('native dashboard model sends projects and groups in the saved order, not db order', () => {
  const snap: CompanionSnapshot = { ...snapshot, workspaces: [], threadList: { projectOrder: ['c', 'a'] } as never };
  const model = buildDashboardModel(snap, true, '', {}, false);
  expect(model.projects.map(p => p.id)).toEqual(['c', 'a', 'b']);
  expect(model.projectGroups[0].projects).toEqual(['c', 'a', 'b']);
});
