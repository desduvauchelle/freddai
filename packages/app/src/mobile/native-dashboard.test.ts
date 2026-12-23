import { beforeEach, expect, it } from 'vitest';
import { buildDashboardModel, dashboardAssistantFor, RECENT_THREADS_LIMIT, withCommanderState } from './native-dashboard';
import { createFixtureClient } from './fixture-client';
import { saveLastAssistant, saveControls, savedControls } from './native-home';
import type { Outgoing } from './outbox';
import type { CompanionSnapshot } from './companion';
import type { BoardMeta } from '../boards/boards-api';

it('native iOS and Android display and launch the resolved saved integration', () => {
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true, resolvedAssistant: 'rs', assistants: [{ id: 'rs', name: 'RS', provider: 'codex' }, { id: 'other', name: 'Other', provider: 'claude' }] }], threads: [] };
  const controls = { 'new:p:rs:codex': { selection: { model: 'custom-model', effort: 'high' } } };
  const model = buildDashboardModel(snapshot, true, '', controls, false);
  expect(model.agent).toBe('Codex · RS');
  expect(model.projects[0].assistant).toBe('rs');
  expect(model.model).toBe('Default');
  expect(model.difficulty).toBe('High');
  snapshot.projects[0].resolvedAssistant = 'other';
  expect(buildDashboardModel(snapshot, true, '', controls, false).agent).toBe('Claude · Other');
  expect(buildDashboardModel(snapshot, true, 'rs', controls, false).agent).toBe('Codex · RS');
});

it('keeps recent-card statuses identical to drawer rows through running, approval and read changes', () => {
  const thread = { id: 't', title: 'A long unmodified thread title', project: 'p', status: 'running', updated: 123, messages: [], canReply: false, queued: 0, error: null };
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [thread] };
  const recent = (read = {}) => buildDashboardModel(snapshot, true, '', {}, false, 1000, false, read).projects[0].recent[0];
  expect(recent()).toMatchObject({ title: thread.title, status: 'running', unread: false });
  thread.status = 'done';
  expect(recent()).toMatchObject({ status: 'done', unread: true });
  expect(recent({ t: 123 })).toMatchObject({ status: 'done', unread: false });
  // The retired "ignore unread" preference is ignored: unread dots always stay.
  snapshot.threadList = { ignoreUnread: true };
  expect(recent().unread).toBe(true);
});

it('sends managerWaiting 0 for every project: no aggregate manager dot even when a manager is waiting', () => {
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }, { id: 'q', name: 'Other', color: '#777', canStart: true }], threads: [], managerWaiting: { p: 2 } };
  expect(buildDashboardModel(snapshot, true, '', {}, false).projects.map(p => [p.id, p.managerWaiting])).toEqual([['p', 0], ['q', 0]]);
  expect(buildDashboardModel({ ...snapshot, managerWaiting: undefined }, true, '', {}, false).projects.map(p => p.managerWaiting)).toEqual([0, 0]);
});

beforeEach(() => localStorage.clear());
const outgoing = (over: Partial<Outgoing>): Outgoing => ({ id: 'o1', thread: '', project: 'p', prompt: 'Fix the login bug', ordinal: 1, startsTurn: true, acknowledged: false, attachments: [], ...over });
const base = { id: 't', title: 'Existing', project: 'p', status: 'done', updated: 5, messages: [], canReply: false, queued: 0, error: null };
const snap = (threads: CompanionSnapshot['threads'] = [base]): CompanionSnapshot => ({ projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }, { id: 'q', name: 'Other', color: '#777', canStart: true }], threads });

it('merges pending outbox items into the project recent list as sending or queued rows and drops project.sending', () => {
  const long = 'x'.repeat(100);
  const model = buildDashboardModel(snap(), true, '', {}, false, 1000, false, {}, [outgoing({}), outgoing({ id: 'o2', prompt: long, blocked: true }), outgoing({ id: 'o3', project: 'q' })]);
  const recent = model.projects[0].recent;
  expect(model.projects[0]).not.toHaveProperty('sending');
  expect(recent.map(r => r.id)).toEqual(['outbox:o2', 'outbox:o1', 't']);
  expect(recent[0]).toMatchObject({ status: 'queued', unread: false });
  expect(recent[0].title).toHaveLength(60);
  expect(recent[1]).toMatchObject({ title: 'Fix the login bug', status: 'sending' });
  expect(model.projects[1].recent.map(r => r.id)).toEqual(['outbox:o3']);
  expect(buildDashboardModel(snap(), false, '', {}, false, 1000, false, {}, [outgoing({})]).projects[0].recent[0].status).toBe('queued');
});

it('caps recent at three with pending rows first and hides items that became real threads', () => {
  const threads = [1, 2, 3].map(n => ({ ...base, id: `t${n}`, updated: n }));
  const ids = (outbox: Outgoing[]) => buildDashboardModel(snap(threads), true, '', {}, false, 1000, false, {}, outbox).projects[0].recent.map(r => r.id);
  expect(ids([outgoing({})])).toEqual(['outbox:o1', 't3', 't2']);
  expect(ids([outgoing({ thread: 't3', acknowledged: true })])).toEqual(['t3', 't2', 't1']);
  expect(ids([outgoing({ thread: 'new', acknowledged: true })])).toEqual(['new', 't3', 't2']);
});

it('resolves the agent as explicit, then persisted last-used, then default, ignoring a stale persisted id', () => {
  const project = { id: 'p', name: 'P', color: '#777', canStart: true, resolvedAssistant: 'a', assistants: [{ id: 'a', name: 'A', provider: 'claude' }, { id: 'b', name: 'B', provider: 'codex' }, { id: 'c', name: 'C', provider: 'codex' }] };
  expect(dashboardAssistantFor(project, '')?.id).toBe('a');
  saveLastAssistant('p', 'b');
  expect(localStorage.getItem('freddai.companion.lastAssistant.p')).toBe('b');
  expect(dashboardAssistantFor(project, '')?.id).toBe('b');
  expect(dashboardAssistantFor(project, 'c')?.id).toBe('c');
  saveLastAssistant('p', 'gone');
  expect(dashboardAssistantFor(project, '')?.id).toBe('a');
});

it('persists last-used model and effort under new: keys only', () => {
  saveControls({ 'new:p:a:claude': { selection: { model: 'opus', effort: 'high' } }, 'thread-1': { selection: { model: 'x', effort: 'low' } } });
  expect(savedControls()).toEqual({ 'new:p:a:claude': { model: 'opus', effort: 'high' } });
  expect(localStorage.getItem('freddai.companion.controls')).toContain('new:p:a:claude');
});

it('uppercases dashboard project names only when the Mac setting is on', () => {
  const data = snap();
  expect(buildDashboardModel(data, true, '', {}, false).projects.map(p => p.name)).toEqual(['Project', 'Other']);
  data.threadList = { projectNameUppercase: true };
  expect(buildDashboardModel(data, true, '', {}, false).projects.map(p => p.name)).toEqual(['PROJECT', 'OTHER']);
});

it('never sends a needs-you list; waiting threads ride in recentThreads with their own waiting status, newest first', () => {
  const t = (id: string, project: string, status: string, updated: number) => ({ id, title: id, project, status, updated, messages: [], canReply: false, queued: 0, error: null });
  const snapshot: CompanionSnapshot = {
    projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }, { id: 'c', name: 'Cmd', color: '#777', canStart: true, kind: 'commander' }],
    threads: [t('a', 'p', 'waiting', 1), t('b', 'p', 'done', 5), t('c1', 'c', 'waiting', 9), t('d', 'p', 'waiting', 3)],
  };
  const model = buildDashboardModel(snapshot, true, '', {}, false);
  expect(model.needsYou).toEqual([]);
  expect(model.recentThreads.filter(n => n.status === 'waiting').map(n => n.id)).toEqual(['d', 'a']);
  expect(model.recentThreads.find(n => n.id === 'd')).toMatchObject({ status: 'waiting', project: 'p', projectName: 'Project' });
  expect(buildDashboardModel({ ...snapshot, threads: [t('b', 'p', 'done', 5)] }, true, '', {}, false).recentThreads.filter(n => n.status === 'waiting')).toEqual([]);
});

 it('shares manual visibility across native cards and groups, with temporary reveal only', () => {
   const snapshot = snap(); snapshot.projects[0].dashboard_hidden = true;
   const hidden = buildDashboardModel(snapshot, true, '', {}, false);
   expect(hidden.projects.map(p => p.id)).toEqual(['q']);
   expect(hidden.projectGroups.flatMap(g => g.projects)).toEqual(['q']);
   const revealed = buildDashboardModel(snapshot, true, '', {}, false, 1000, false, {}, [], true);
   expect(revealed.projects.map(p => p.id)).toEqual(['p', 'q']);
   expect(revealed.projects[0].hidden).toBe(true);
   expect(buildDashboardModel(snapshot, true, '', {}, false).projects.map(p => p.id)).toEqual(['q']);
 });

it('recentThreads: recency-ordered, capped, waiting always listed, no archived/deleted/commander, with project names', () => {
  const t = (id: string, updated: number, over: Record<string, unknown> = {}) => ({ ...base, id, title: id, updated, ...over });
  const projects = [{ id: 'p', name: 'Project', color: '#777', canStart: true }, { id: 'c', name: 'Commander', kind: 'commander', color: '#777', canStart: true }];
  const threads = [...[1, 2, 3, 4, 5, 6, 7].map(n => t(`t${n}`, n)), t('wait', 100, { status: 'waiting' }), t('arch', 50, { status: 'archived' }), t('del', 51, { status: 'deleted' }), t('cmd', 52, { project: 'c' })];
  const model = buildDashboardModel({ projects, threads } as CompanionSnapshot, true, '', {}, false);
  expect(model.needsYou).toEqual([]);
  expect(model.recentThreads.map(x => x.id)).toEqual(['wait', 't7', 't6', 't5', 't4', 't3', 't2']);
  const active = buildDashboardModel({ projects, threads: [...threads, t('active', 0, { pinned: true, status: 'running' }), t('saved', 101, { pinned: true })] } as CompanionSnapshot, true, '', {}, false);
  expect(active.recentThreads.slice(0, 2).map(x => x.id)).toEqual(['wait', 'active']);
  expect(active.pinnedThreads.map(x => x.id)).toEqual(['saved', 'active']);
  expect(model.recentThreads).toHaveLength(RECENT_THREADS_LIMIT + 1); // the waiting thread is listed in addition to the newest six
  expect(model.recentThreads[1]).toMatchObject({ id: 't7', title: 't7', project: 'p', projectName: 'Project', status: 'done' });
  expect(Object.keys(model.recentThreads[1]).sort()).toEqual(Object.keys(model.recentThreads[0]).sort());
  expect(buildDashboardModel({ projects, threads: [t('arch', 1, { status: 'archived' })] } as CompanionSnapshot, true, '', {}, false).recentThreads).toEqual([]);
});

const dashBoard = (id: string, title: string, scope: BoardMeta['scope'], over: Partial<BoardMeta> = {}) => ({ id, title, scope, archived: false, status: 'ok', updatedAt: 1000 - 20 * 60_000, ...over }) as BoardMeta;

it('carries live boards per scope: global, per real workspace group and per project; archived ones never; empty by default', () => {
  const snapshot: CompanionSnapshot = { ...snap(), workspaces: [{ id: 'w', name: 'Work', color: '#777', projects: ['p'] }] };
  const none = buildDashboardModel(snapshot, true, '', {}, false, 1000);
  expect(none.globalBoards).toEqual([]); expect(none.boardLinks).toEqual([]);
  expect(none.projectGroups.map(g => g.boards)).toEqual([undefined, undefined]);
  expect(none.projects.map(p => p.boards)).toEqual([[], []]);
  const boards = [dashBoard('g', 'Global', { kind: 'global' }, { status: 'failed' }), dashBoard('ws', 'Pipeline', { kind: 'workspace', id: 'w' }), dashBoard('pp', 'Status', { kind: 'project', id: 'p' }),
    dashBoard('old', 'Old', { kind: 'global' }, { archived: true }), dashBoard('oldp', 'OldP', { kind: 'project', id: 'q' }, { archived: true })];
  const model = buildDashboardModel(snapshot, true, '', {}, false, 1000, false, {}, [], false, boards);
  expect(model.globalBoards).toEqual([{ id: 'g', title: 'Global', updated: 'Updated 20 minutes ago', status: 'failed' }]);
  expect(model.boardLinks).toEqual(model.globalBoards);
  expect(model.projectGroups.map(g => [g.id, (g.boards ?? []).map(p => p.id)])).toEqual([['w', ['ws']], ['', []]]);
  expect(model.projects.map(p => [p.id, p.boards.map(x => x.id)])).toEqual([['p', ['pp']], ['q', []]]);
});

it('slices each project\'s recent threads to threadsPerProject and reports viewOptions', () => {
  const threads = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: `T${i}`, project: 'p', status: 'done', updated: 1000 - i, messages: [], canReply: false, queued: 0, error: null }));
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads };
  const build = (n?: number, hidden = false) => buildDashboardModel(snapshot, true, '', {}, false, 5000, false, {}, [], hidden, [], n);
  expect(build().projects[0].recent).toHaveLength(3);
  expect(build(0).projects[0].recent).toHaveLength(0);
  expect(build(10).projects[0].recent).toHaveLength(10);
  expect(build(99).projects[0].recent).toHaveLength(3);
  expect(build(5, true).viewOptions).toEqual({ threadsPerProject: 5, showHidden: true });
  expect(build().viewOptions).toEqual({ threadsPerProject: 3, showHidden: false });
});

it('the Master Chief cluster sent to native always has needsYou 0, even when the Mac still reports its own agenda count (fixture: 2) and a thread waits', async () => {
  const client = createFixtureClient();
  const snapshot = await client.snapshot(new AbortController().signal);
  const state = await client.commander!.state();
  const model = buildDashboardModel(snapshot, true, '', {}, false);
  // The fixture host mirrors the real one: the key stays, the value is 0. Even a nonzero host value never reaches native.
  expect(state.status.needs_you).toBe(0);
  expect(model.needsYou).toEqual([]);
  expect(model.recentThreads.map(n => n.id)).toContain('t3');
  expect(model.commander!.needsYou).toBe(0);
  expect(withCommanderState(model, { ...state.status, needs_you: 7 } as never)).toMatchObject({ needsYou: 0, running: state.status.running, doneToday: state.status.done_today });
});

it('scopes the whole native payload to the chosen workspace or project, keeps the picker global and reports the options', async () => {
  const { buildDashboardModel } = await import('./native-dashboard');
  const base = { updated: 1, messages: [], canReply: true, queued: 0, error: null, status: 'done' };
  const snapshot = { projects: ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), color: '#777', canStart: true })),
    threads: ['a', 'b', 'c'].map(project => ({ ...base, id: `t-${project}`, project, title: `Thread ${project}` })),
    workspaces: [{ id: 'w1', name: 'Work', color: '#777', projects: ['a', 'b'] }, { id: 'w2', name: 'Home', color: '#777', projects: ['c'] }] } as never;
  const all = buildDashboardModel(snapshot, true, '', {}, false);
  expect(all.scope).toEqual({ selected: 'all', options: expect.arrayContaining([{ id: 'all', label: 'All projects', kind: 'all' }, { id: 'ws:w1', label: 'Work', kind: 'workspace' }, { id: 'project:c', label: 'C', kind: 'project' }]) });
  expect(all.projects.map(p => p.id)).toEqual(['a', 'b', 'c']);
  const ws = buildDashboardModel(snapshot, true, '', {}, false, Date.now(), false, {}, [], false, [], 3, { kind: 'workspace', id: 'w1' });
  expect(ws.scope.selected).toBe('ws:w1');
  expect(ws.projects.map(p => p.id)).toEqual(['a', 'b']);
  expect(ws.projectGroups.map(g => g.id)).toEqual(['w1']);
  expect(ws.recentThreads.map(t => t.id)).toEqual(expect.not.arrayContaining(['t-c']));
  expect(ws.workspaces.map(w => w.id)).toEqual(['w1', 'w2']);
  const gone = buildDashboardModel(snapshot, true, '', {}, false, Date.now(), false, {}, [], false, [], 3, { kind: 'project', id: 'nope' });
  expect(gone.scope.selected).toBe('all');
  expect(gone.projects).toHaveLength(3);
});

it('pending rows carry no wall-clock value: two builds at different times with the same outbox are identical (no spurious native rebuilds)', () => {
  const outbox = [outgoing({}), outgoing({ id: 'o2', blocked: true })];
  const at = (now: number) => JSON.stringify(buildDashboardModel(snap(), true, '', {}, false, now, false, {}, outbox));
  expect(at(1000)).toBe(at(61_000));
});

it('native thread lists never carry a statusLine (the status dot carries it)', () => {
  const thread = { id: 't', title: 'Ship it', project: 'p', status: 'running', updated: 123, messages: [], canReply: true, queued: 0, error: null };
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [thread] };
  expect(JSON.stringify(buildDashboardModel(snapshot, true, '', {}, false, 1000, false, {}))).not.toContain('statusLine');
});
