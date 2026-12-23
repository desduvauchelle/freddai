import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommanderClient, CompanionClient } from '../companion';
import { disconnectedClient } from '../companion';
import { COMMANDER_BACKOFF_MAX_MS, commanderBackoffMs, commanderStateShared, useCommanderData } from './useCommanderData';

const chief = { project: { id: 'c', name: 'Chief', objective: null, account: null, model: null }, thread_id: 'cmd1', manages: null, status: { needs_you: 0, running: 0, done_today: 0 } };
const fake = (over: Partial<CommanderClient> = {}): CommanderClient => ({
  state: vi.fn(async () => chief) as never, proposals: vi.fn(async () => []), todos: vi.fn(async () => []), notes: vi.fn(async () => []),
  respond: vi.fn(), saveTodo: vi.fn(), readNote: vi.fn(), writeNote: vi.fn(), deleteNote: vi.fn(), activity: vi.fn(async () => []), ensureManager: vi.fn(), ...over });
const clientOf = (commander: CommanderClient): CompanionClient => ({ ...disconnectedClient, commander });
const calls = (c: CommanderClient) => (c.state as ReturnType<typeof vi.fn>).mock.calls.length;
const setVisibility = (v: 'visible' | 'hidden') => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v }); document.dispatchEvent(new Event('visibilitychange')); };

afterEach(() => { vi.useRealTimers(); setVisibility('visible'); });

describe('commander data store', () => {
  it('a hook that unmounts and mounts again within the remount window refetches nothing and shows the held data at once', async () => {
    const commander = fake();
    const first = renderHook(() => useCommanderData(clientOf(commander), true));
    await waitFor(() => expect(first.result.current.loaded).toBe(true));
    expect(calls(commander)).toBe(1);
    first.unmount(); // the thread sheet opened over the chief
    const second = renderHook(() => useCommanderData(clientOf(commander), true));
    expect(second.result.current.loaded).toBe(true);
    expect(second.result.current.state).toEqual(chief);
    await act(async () => { await Promise.resolve(); });
    expect(calls(commander)).toBe(1);
    expect(commander.proposals).toHaveBeenCalledTimes(1);
    second.unmount();
  });
  it('refetches on remount once the held copy is older than the remount window', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const commander = fake();
    const first = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 5000 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    first.unmount();
    vi.setSystemTime(Date.now() + 31_000);
    const second = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 5000 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(calls(commander)).toBe(2);
    second.unmount();
  });
  it('openCommander and the hook mount share one state call', async () => {
    const commander = fake();
    const opened = commanderStateShared(commander);
    const hook = renderHook(() => useCommanderData(clientOf(commander), true));
    await expect(opened).resolves.toEqual(chief);
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    expect(calls(commander)).toBe(1);
    hook.unmount();
  });
  it('concurrent rounds share the same 4 host calls', async () => {
    const commander = fake();
    const a = renderHook(() => useCommanderData(clientOf(commander), true));
    const b = renderHook(() => useCommanderData(clientOf(commander), true));
    await waitFor(() => expect(a.result.current.loaded && b.result.current.loaded).toBe(true));
    expect(commander.proposals).toHaveBeenCalledTimes(1);
    expect(calls(commander)).toBe(1);
    a.unmount(); b.unmount();
  });
  it('a foreground refresh restarts the interval, so no second round follows within 0.3-0.8 s', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const commander = fake();
    const hook = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 5000 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(calls(commander)).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(4600); });
    setVisibility('visible');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(calls(commander)).toBe(2); // the foreground round
    await act(async () => { await vi.advanceTimersByTimeAsync(800); }); // old timer would have fired at t=5000
    expect(calls(commander)).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(4300); }); // 5 s after the foreground round
    expect(calls(commander)).toBe(3);
    hook.unmount();
  });
  it('backs off exponentially while the Mac fails, keeps the error loud, and resets on the online event', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let down = true;
    const commander = fake({ state: vi.fn(async () => { if (down) throw new Error('Mac offline'); return chief; }) as never });
    const hook = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 5000 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(hook.result.current.error).toBe('Mac offline');
    expect(calls(commander)).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); expect(calls(commander)).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); }); expect(calls(commander)).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); }); expect(calls(commander)).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(19_000); }); expect(calls(commander)).toBe(4); // next one waits 40 s
    down = false;
    await act(async () => { window.dispatchEvent(new Event('online')); await vi.advanceTimersByTimeAsync(0); });
    expect(calls(commander)).toBe(5);
    expect(hook.result.current.error).toBe('');
    expect(hook.result.current.loaded).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); expect(calls(commander)).toBe(6); // back to the normal interval
    hook.unmount();
  });
  it('the back-off doubles per failure and is capped', () => {
    expect([0, 1, 2, 3, 4].map(f => commanderBackoffMs(5000, f))).toEqual([5000, 5000, 10_000, 20_000, 40_000]);
    expect(commanderBackoffMs(5000, 5)).toBe(COMMANDER_BACKOFF_MAX_MS);
    expect(commanderBackoffMs(5000, 99)).toBe(COMMANDER_BACKOFF_MAX_MS);
  });
});
