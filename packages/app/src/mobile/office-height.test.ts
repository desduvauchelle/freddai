import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OFFICE_HEIGHT_SETTLE_MS, useOfficeHeight } from './office-height';

beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const settle = () => act(() => { vi.advanceTimersByTime(OFFICE_HEIGHT_SETTLE_MS + 5); });

it('starts at the last measured height instead of the default', () => {
  localStorage.setItem('freddai.companion.officeHeight', '312');
  expect(renderHook(() => useOfficeHeight()).result.current[0]).toBe(312);
  localStorage.clear();
  expect(renderHook(() => useOfficeHeight()).result.current[0]).toBe(240);
});

it('a launch burst (restored, transient, settled back) commits nothing: one model, not three', () => {
  localStorage.setItem('freddai.companion.officeHeight', '312');
  let renders = 0;
  const { result } = renderHook(() => { renders++; return useOfficeHeight(); });
  const base = renders;
  act(() => { result.current[1](298); result.current[1](312); });
  settle();
  expect(result.current[0]).toBe(312);
  expect(renders).toBe(base);
});

it('ignores a re-measure within 1px of the applied height', () => {
  localStorage.setItem('freddai.companion.officeHeight', '312');
  const { result } = renderHook(() => useOfficeHeight());
  act(() => result.current[1](313)); settle();
  expect(result.current[0]).toBe(312);
  expect(localStorage.getItem('freddai.companion.officeHeight')).toBe('312');
});

it('applies and stores a real resize once the burst settles, keeping only the last value', () => {
  const { result } = renderHook(() => useOfficeHeight());
  act(() => { result.current[1](260); result.current[1](380); });
  expect(result.current[0]).toBe(240);
  settle();
  expect(result.current[0]).toBe(380);
  expect(localStorage.getItem('freddai.companion.officeHeight')).toBe('380');
});
