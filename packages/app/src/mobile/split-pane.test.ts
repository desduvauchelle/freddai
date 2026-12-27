import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { chromeRailShowing, railRetapTogglesSections, NO_SPLIT, SPLIT_EVENT, opensInPane, paneItemFor, paneStackFor, parseSplitState, pushPane, postSplit, readSplitState, useSplitState, type SplitState } from './split-pane';

const ON: SplitState = { available: true, enabled: true, active: true, paneWidth: 533, chatWidth: 418 };
const w = window as unknown as { __freddaiSplit?: unknown; webkit?: unknown };
afterEach(() => { cleanup(); delete w.__freddaiSplit; delete w.webkit; });

it('reads "no split" unless the shell published a complete active state', () => {
  expect(readSplitState()).toEqual(NO_SPLIT);
  for (const bad of [null, 'on', 3, {}, { active: true }, { active: true, paneWidth: 0 }, { active: true, paneWidth: Number.NaN }, { active: 'yes', paneWidth: 500 }])
    expect(parseSplitState(bad).active, JSON.stringify(bad)).toBe(false);
  expect(parseSplitState(ON)).toEqual(ON);
  // Off but possible (wide screen, option off): the widths are not used.
  expect(parseSplitState({ available: true, enabled: false, active: false, paneWidth: 533, chatWidth: 418 })).toEqual({ available: true, enabled: false, active: false, paneWidth: 0, chatWidth: 0 });
});

it('a thread or board opens in the pane only while it is showing, and never the conversation beside itself', () => {
  expect(opensInPane(ON, { kind: 'thread', id: 't2' }, 't1')).toBe(true);
  expect(opensInPane(ON, { kind: 'board', id: 'b1' }, 't1')).toBe(true);
  expect(opensInPane(ON, { kind: 'thread', id: 't1' }, 't1')).toBe(false);
  expect(opensInPane(NO_SPLIT, { kind: 'thread', id: 't2' }, 't1')).toBe(false);
  expect(opensInPane({ ...ON, active: false, paneWidth: 0 }, { kind: 'board', id: 'b1' }, 't1')).toBe(false);
});

it('the pane drops an item that became the conversation or whose thread is gone', () => {
  const exists = (id: string) => id !== 'gone';
  expect(paneItemFor({ kind: 'thread', id: 't2' }, 't1', exists)).toEqual({ kind: 'thread', id: 't2' });
  expect(paneItemFor({ kind: 'thread', id: 't1' }, 't1', exists)).toBeNull();
  expect(paneItemFor({ kind: 'thread', id: 'gone' }, 't1', exists)).toBeNull();
  expect(paneItemFor({ kind: 'board', id: 'b1' }, 't1', exists)).toEqual({ kind: 'board', id: 'b1' });
  expect(paneItemFor(null, 't1', exists)).toBeNull();
});

it('follows the shell: unfold, fold, and asks for the state on mount', () => {
  const postMessage = vi.fn();
  w.webkit = { messageHandlers: { freddaiSplit: { postMessage } } };
  const { result } = renderHook(() => useSplitState());
  expect(result.current).toEqual(NO_SPLIT);
  expect(postMessage).toHaveBeenCalledWith({ action: 'sync' });
  act(() => { w.__freddaiSplit = ON; window.dispatchEvent(new CustomEvent(SPLIT_EVENT, { detail: ON })); });
  expect(result.current).toEqual(ON);
  const folded = { available: false, enabled: true, active: false, paneWidth: 0, chatWidth: 0 };
  act(() => { w.__freddaiSplit = folded; window.dispatchEvent(new CustomEvent(SPLIT_EVENT, { detail: folded })); });
  expect(result.current.active).toBe(false);
  expect(result.current.enabled).toBe(true);
});

it('starts from a state published before the page mounted', () => {
  w.__freddaiSplit = ON;
  const { result } = renderHook(() => useSplitState());
  expect(result.current).toEqual(ON);
});

it('hide and show go to the native shell; without one nothing is sent', () => {
  expect(postSplit('hide')).toBe(false);
  const postMessage = vi.fn();
  w.webkit = { messageHandlers: { freddaiSplit: { postMessage } } };
  expect(postSplit('hide')).toBe(true);
  expect(postSplit('show')).toBe(true);
  expect(postMessage.mock.calls.map(c => c[0])).toEqual([{ action: 'hide' }, { action: 'show' }]);
});

it('the pane stack: opened items stack, a reopened one moves to the top, and what cannot show is filtered out', () => {
  const a = { kind: 'thread', id: 'a' } as const, b = { kind: 'board', id: 'b' } as const;
  expect(pushPane([], a)).toEqual([a]);
  expect(pushPane([a], b)).toEqual([a, b]);
  expect(pushPane([a, b], a)).toEqual([b, a]);
  expect(paneStackFor([a, b], 'a', () => true)).toEqual([b]);
  expect(paneStackFor([a, b], undefined, () => false)).toEqual([b]);
});

it('a second tap on the rail\'s Master Chief button opens its sections with the rail, on Master Chief (split view or not)', () => {
  expect(railRetapTogglesSections({ rail: true, homeChief: true })).toBe(true);
  expect(railRetapTogglesSections({ rail: false, homeChief: true })).toBe(false);
  expect(railRetapTogglesSections({ rail: true, homeChief: false })).toBe(false);
});

it('reads the rail from the attribute the shell sets', () => {
  expect(chromeRailShowing()).toBe(false);
  document.documentElement.setAttribute('data-chrome-rail', '1');
  expect(chromeRailShowing()).toBe(true);
  document.documentElement.removeAttribute('data-chrome-rail');
});
