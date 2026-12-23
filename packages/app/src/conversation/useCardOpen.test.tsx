// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_COLLAPSE_MS, scriptedExpand, useCardOpen } from './useCardOpen';
import { haptic } from '../mobile/native-shell';

vi.mock('../mobile/native-shell', () => ({ haptic: vi.fn() }));

const toggle = (open: boolean) => ({ currentTarget: { open } }) as never;
const media = (reduced: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduced, media: query }));
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('useCardOpen', () => {
  it('mounts on open and keeps the body for the collapse transition before unmounting', () => {
    media(false);
    const { result } = renderHook(() => useCardOpen());
    act(() => result.current[1](toggle(true)));
    expect(result.current[0]).toBe(true);
    act(() => result.current[1](toggle(false)));
    expect(result.current[0]).toBe(true);
    act(() => { vi.advanceTimersByTime(CARD_COLLAPSE_MS + 1); });
    expect(result.current[0]).toBe(false);
  });
  it('reopening during the collapse cancels the unmount', () => {
    media(false);
    const { result } = renderHook(() => useCardOpen());
    act(() => result.current[1](toggle(true)));
    act(() => result.current[1](toggle(false)));
    act(() => { vi.advanceTimersByTime(100); });
    act(() => result.current[1](toggle(true)));
    act(() => { vi.advanceTimersByTime(CARD_COLLAPSE_MS * 2); });
    expect(result.current[0]).toBe(true);
  });
  it('unmounts at once under Reduce Motion', () => {
    media(true);
    const { result } = renderHook(() => useCardOpen());
    act(() => result.current[1](toggle(true)));
    act(() => result.current[1](toggle(false)));
    expect(result.current[0]).toBe(false);
  });

  it('fires a selection haptic for a summary click, not for clicks inside the body or on nested cards', () => {
    media(false);
    const { result } = renderHook(() => useCardOpen());
    const details = document.createElement('details'), summary = document.createElement('summary'), inner = document.createElement('details'), innerSummary = document.createElement('summary'), pre = document.createElement('pre');
    inner.append(innerSummary); details.append(summary, inner, pre);
    const click = (target: Element) => result.current[2].onClick({ currentTarget: details, target } as never);
    vi.mocked(haptic).mockClear();
    click(pre); click(innerSummary); expect(haptic).not.toHaveBeenCalled();
    click(summary); expect(haptic).toHaveBeenCalledOnce();
  });
  it('does not fire a haptic from the toggle event itself (hydration or programmatic toggles)', () => {
    media(false);
    const { result } = renderHook(() => useCardOpen());
    vi.mocked(haptic).mockClear();
    act(() => result.current[1](toggle(true)));
    expect(haptic).not.toHaveBeenCalled();
  });
  it('scripts the expand only without the native CSS path, motion, or with Reduce Motion off', () => {
    expect(scriptedExpand(false, false, true)).toBe(true);
    expect(scriptedExpand(true, false, true)).toBe(false);
    expect(scriptedExpand(false, true, true)).toBe(false);
    expect(scriptedExpand(false, false, false)).toBe(false);
  });
});
