import { expect, it } from 'vitest';
import { addAccount, isDefaultRoute, moveAccount, removeAccount, routeFor, routeProblems, serializeTaskRouting, taskCategories } from './task-routing';
it('lists categories in order', () => expect(taskCategories.map(c => c.id)).toEqual(['chief', 'coding', 'research', 'writing', 'other']));
it('treats missing keys as defaults', () => {
  expect(routeFor(undefined, 'coding')).toEqual({ accounts: [], level: 'auto' });
  expect(isDefaultRoute(routeFor({}, 'other'))).toBe(true);
});
it('reads a legacy {account} as a one-item list and prefers accounts', () => {
  expect(routeFor({ coding: { account: 'a', level: 'fast' } }, 'coding')).toEqual({ accounts: ['a'], level: 'fast' });
  expect(routeFor({ coding: { account: 'a', accounts: ['b', 'c'], level: 'auto' } }, 'coding').accounts).toEqual(['b', 'c']);
  expect(routeFor({ coding: { account: null, level: 'auto' } }, 'coding').accounts).toEqual([]);
});
it('keeps accounts on chief', () => expect(routeFor({ chief: { accounts: ['a', 'b'], level: 'fast' } }, 'chief')).toEqual({ accounts: ['a', 'b'], level: 'fast' }));
it('adds, removes and reorders without duplicates, capped at 8', () => {
  let r = addAccount(addAccount(addAccount({ accounts: [], level: 'auto' }, 'a'), 'b'), 'a');
  expect(r.accounts).toEqual(['a', 'b']);
  expect(moveAccount(r, 'b', -1).accounts).toEqual(['b', 'a']);
  expect(moveAccount(r, 'a', -1)).toBe(r);
  expect(removeAccount(r, 'a').accounts).toEqual(['b']);
  for (let i = 0; i < 10; i++) r = addAccount(r, `x${i}`);
  expect(r.accounts).toHaveLength(8);
});
it('strips defaults and unknown ids when serialising', () => {
  expect(serializeTaskRouting({ coding: { accounts: [], level: 'auto' }, research: { accounts: ['x', 'gone'], level: 'auto' }, chief: { accounts: ['gone'], level: 'auto' }, writing: { accounts: [], level: 'smart' } }, { knownAccountIds: ['x'] }))
    .toEqual({ research: { accounts: ['x'], level: 'auto' }, writing: { accounts: [], level: 'smart' } });
  expect(serializeTaskRouting({})).toEqual({});
});
it('serialises the legacy shape: first agent only, none for chief', () => {
  expect(serializeTaskRouting({ chief: { accounts: ['x'], level: 'auto' }, coding: { accounts: ['x', 'y'], level: 'auto' }, writing: { accounts: [], level: 'fast' } }, { knownAccountIds: ['x', 'y'], legacy: true }))
    .toEqual({ coding: { account: 'x', level: 'auto' }, writing: { account: null, level: 'fast' } });
});
const pool = [{ id: 'a', name: 'Work', provider: 'claude' }, { id: 'b', name: 'Home', provider: 'codex', disabled: true }, { id: 'c', name: 'Spare', provider: 'codex', disabled: true }];
it('routeProblems: healthy and empty routes have no problems', () => {
  expect(routeProblems({ accounts: ['a'] }, pool)).toEqual({ problems: [], allUnavailable: false });
  expect(routeProblems({ accounts: [] }, pool)).toEqual({ problems: [], allUnavailable: false });
});
it('routeProblems: flags a disabled agent and a missing id', () => {
  expect(routeProblems({ accounts: ['b'] }, pool)).toEqual({ problems: [{ id: 'b', name: 'Home', provider: 'codex', kind: 'disabled' }], allUnavailable: true });
  expect(routeProblems({ accounts: ['gone'] }, pool)).toEqual({ problems: [{ id: 'gone', kind: 'missing' }], allUnavailable: true });
});
it('routeProblems: a mixed route is only all unavailable when no agent works', () => {
  expect(routeProblems({ accounts: ['a', 'b', 'gone'] }, pool)).toMatchObject({ allUnavailable: false, problems: [{ id: 'b', kind: 'disabled' }, { id: 'gone', kind: 'missing' }] });
  expect(routeProblems({ accounts: ['b', 'gone', 'c'] }, pool).allUnavailable).toBe(true);
});
