import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pendingActionSettled, usePendingThreadActions } from './usePendingThreadActions';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const t = (status: string) => [{ id: 'a', status }];

it('pendingActionSettled truth table', () => {
  for (const s of ['starting', 'running', 'waiting']) {
    expect(pendingActionSettled('stop', s)).toBe(false);
    expect(pendingActionSettled('resume', s)).toBe(true);
  }
  for (const s of ['interrupted', 'completed', 'failed']) {
    expect(pendingActionSettled('stop', s)).toBe(true);
    expect(pendingActionSettled('resume', s)).toBe(false);
  }
  expect(pendingActionSettled('stop', undefined)).toBe(false);
  expect(pendingActionSettled('resume', undefined)).toBe(false);
});

it('sets pending synchronously and ignores a second run while pending', async () => {
  const { result } = renderHook(() => usePendingThreadActions(t('running')));
  const fn = vi.fn(() => new Promise<void>(() => {}));
  act(() => { void result.current.run('a', 'stop', fn); });
  expect(result.current.pendingFor('a')).toBe('stop');
  await act(async () => { await result.current.run('a', 'stop', fn); });
  expect(fn).toHaveBeenCalledOnce();
});

it('clears pending and rethrows on failure', async () => {
  const { result } = renderHook(() => usePendingThreadActions(t('running')));
  let err: unknown;
  await act(async () => { await result.current.run('a', 'stop', () => Promise.reject(new Error('boom'))).catch((e) => { err = e; }); });
  expect((err as Error).message).toBe('boom');
  expect(result.current.pendingFor('a')).toBeNull();
});

it('keeps pending after success until status settles', async () => {
  const { result, rerender } = renderHook(({ threads }) => usePendingThreadActions(threads), { initialProps: { threads: t('running') } });
  await act(async () => { await result.current.run('a', 'stop', async () => {}); });
  expect(result.current.pendingFor('a')).toBe('stop');
  rerender({ threads: t('running') });
  expect(result.current.pendingFor('a')).toBe('stop');
  rerender({ threads: t('interrupted') });
  expect(result.current.pendingFor('a')).toBeNull();
});

it('resume settles when thread becomes busy', async () => {
  const { result, rerender } = renderHook(({ threads }) => usePendingThreadActions(threads), { initialProps: { threads: t('interrupted') } });
  await act(async () => { await result.current.run('a', 'resume', async () => {}); });
  expect(result.current.pendingFor('a')).toBe('resume');
  rerender({ threads: t('starting') });
  expect(result.current.pendingFor('a')).toBeNull();
});

it('times out so the loader cannot stick', async () => {
  const { result } = renderHook(() => usePendingThreadActions(t('running'), { timeoutMs: 1000 }));
  await act(async () => { await result.current.run('a', 'stop', async () => {}); });
  expect(result.current.pendingFor('a')).toBe('stop');
  act(() => { vi.advanceTimersByTime(1001); });
  expect(result.current.pendingFor('a')).toBeNull();
});
