import { beforeEach, expect, it } from 'vitest';
import { ALL_SCOPE, HOME_SCOPE_KEY, parseScope, projectIdsInScope, readScope, resolveScope, scopeHomeSnapshot, scopeOptions, scopeProjectGroups, serializeScope, writeScope } from './home-scope';

beforeEach(() => localStorage.clear());
const projects = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }, { id: 'chief', name: 'Master Chief', kind: 'commander' }];
const workspaces = [
  { id: 'w1', name: 'Work', color: '#777', projects: ['a', 'b'] },
  { id: 'w2', name: 'Home', color: '#777', projects: ['c'] },
  { id: 'w3', name: 'Empty', color: '#777', projects: ['gone'] },
];

it('parses and serializes the stored value, unknown shapes become All', () => {
  expect(parseScope('all')).toEqual(ALL_SCOPE);
  expect(parseScope('ws:w1')).toEqual({ kind: 'workspace', id: 'w1' });
  expect(parseScope('project:a')).toEqual({ kind: 'project', id: 'a' });
  for (const bad of [null, undefined, 3, '', 'ws:', 'project:', 'x:1', 'workspace:w1']) expect(parseScope(bad)).toEqual(ALL_SCOPE);
  for (const raw of ['all', 'ws:w1', 'project:a']) expect(serializeScope(parseScope(raw))).toBe(raw);
});
it('persists under freddai.mobile.home.scope', () => {
  expect(readScope()).toEqual(ALL_SCOPE);
  writeScope({ kind: 'workspace', id: 'w2' });
  expect(localStorage.getItem(HOME_SCOPE_KEY)).toBe('ws:w2');
  expect(HOME_SCOPE_KEY).toBe('freddai.mobile.home.scope');
  expect(readScope()).toEqual({ kind: 'workspace', id: 'w2' });
});
it('lists All, workspaces that have visible projects, then projects (no Master Chief)', () => {
  expect(scopeOptions(projects, workspaces).map(o => `${o.kind}:${o.id}:${o.label}`)).toEqual([
    'all:all:All projects', 'workspace:ws:w1:Work', 'workspace:ws:w2:Home',
    'project:project:a:Alpha', 'project:project:b:Beta', 'project:project:c:Gamma',
  ]);
  // A workspace whose projects are all hidden (not passed in) disappears.
  expect(scopeOptions(projects.filter(p => p.id !== 'c'), workspaces).some(o => o.id === 'ws:w2')).toBe(false);
});
it('groups the picker\'s projects by workspace, each once, with workspace-less projects in a last group', () => {
  const ps = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'c', name: 'Gamma' }, { id: 'd', name: 'Delta' }, { id: 'mc', name: 'Master Chief', kind: 'commander' }];
  const ws = [{ id: 'w1', name: 'LIVECASE', projects: ['c', 'a'] }, { id: 'w2', name: 'Personal', projects: ['a', 'b'] }, { id: 'w3', name: 'Empty', projects: [] }];
  const options = scopeOptions(ps, ws);
  expect(options.slice(0, 3).map(o => o.label)).toEqual(['All projects', 'LIVECASE', 'Personal']);
  expect(scopeProjectGroups(options).map(g => [g.heading, g.options.map(o => o.label)])).toEqual([
    ['LIVECASE', ['Alpha', 'Gamma']], ['Personal', ['Beta']], ['Other projects', ['Delta']],
  ]);
  // No project is missing or listed twice.
  expect(options.filter(o => o.kind === 'project').map(o => o.id).sort()).toEqual(['project:a', 'project:b', 'project:c', 'project:d']);
  // Without workspaces the section is the plain "Projects" list.
  expect(scopeProjectGroups(scopeOptions(ps)).map(g => [g.heading, g.options.length])).toEqual([['Projects', 4]]);
});
it('resolves unknown or hidden ids to All and computes the project ids in scope', () => {
  expect(resolveScope({ kind: 'workspace', id: 'nope' }, projects, workspaces)).toEqual(ALL_SCOPE);
  expect(resolveScope({ kind: 'project', id: 'chief' }, projects, workspaces)).toEqual(ALL_SCOPE);
  expect([...projectIdsInScope({ kind: 'workspace', id: 'w1' }, projects, workspaces)]).toEqual(['a', 'b']);
  expect([...projectIdsInScope({ kind: 'project', id: 'c' }, projects, workspaces)]).toEqual(['c']);
  expect([...projectIdsInScope(ALL_SCOPE, projects, workspaces)]).toEqual(['a', 'b', 'c']);
  expect([...projectIdsInScope({ kind: 'project', id: 'zzz' }, projects, workspaces)]).toEqual(['a', 'b', 'c']);
});
it('scopes projects, threads, schedules and workspaces but keeps Master Chief', () => {
  const snapshot = { projects, workspaces, threads: ['a', 'b', 'c', 'chief'].map(project => ({ project, id: `t-${project}` })), schedules: ['a', 'c'].map(project => ({ project, id: `s-${project}` })) };
  const ws = scopeHomeSnapshot(snapshot as never, { kind: 'workspace', id: 'w1' }) as typeof snapshot;
  expect(ws.projects.map(p => p.id)).toEqual(['a', 'b', 'chief']);
  expect(ws.threads.map(t => t.id)).toEqual(['t-a', 't-b', 't-chief']);
  expect(ws.schedules.map(s => s.id)).toEqual(['s-a']);
  expect(ws.workspaces.map(w => w.id)).toEqual(['w1']);
  const one = scopeHomeSnapshot(snapshot as never, { kind: 'project', id: 'c' }) as typeof snapshot;
  expect(one.projects.map(p => p.id)).toEqual(['c', 'chief']);
  expect(scopeHomeSnapshot(snapshot as never, { kind: 'project', id: 'gone' })).toBe(snapshot);
  expect(scopeHomeSnapshot(snapshot as never, ALL_SCOPE)).toBe(snapshot);
});
