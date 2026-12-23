// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const shell = vi.hoisted(() => ({ setCallPresence: vi.fn(async (_id: string | null) => {}) }));
vi.mock('./native-shell', () => shell);
import { useCallPresence, CALL_PRESENCE_BEAT_MS } from './callPresence';

describe('useCallPresence', () => {
  beforeEach(() => { vi.useFakeTimers(); shell.setCallPresence.mockClear(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('beats at once and every 15 s, then sends active:false on unmount and tells the native shell', () => {
    const callPresence = vi.fn(async () => ({}));
    const { unmount } = renderHook(() => useCallPresence({ callPresence }, 'chief-1'));
    expect(callPresence).toHaveBeenCalledWith('chief-1', true);
    expect(shell.setCallPresence).toHaveBeenLastCalledWith('chief-1');
    vi.advanceTimersByTime(CALL_PRESENCE_BEAT_MS * 2);
    expect(callPresence).toHaveBeenCalledTimes(3);
    unmount();
    expect(callPresence).toHaveBeenLastCalledWith('chief-1', false);
    expect(shell.setCallPresence).toHaveBeenLastCalledWith(null);
    vi.advanceTimersByTime(CALL_PRESENCE_BEAT_MS * 3);
    expect(callPresence).toHaveBeenCalledTimes(4);
  });

  it('sends active:false when the call ends (thread becomes undefined) and on pagehide', () => {
    const callPresence = vi.fn(async () => ({}));
    const { rerender } = renderHook(({ t }: { t?: string }) => useCallPresence({ callPresence }, t), { initialProps: { t: 'chief-1' as string | undefined } });
    window.dispatchEvent(new Event('pagehide'));
    expect(callPresence).toHaveBeenLastCalledWith('chief-1', false);
    rerender({ t: undefined });
    expect(callPresence).toHaveBeenLastCalledWith('chief-1', false);
    expect(shell.setCallPresence).toHaveBeenLastCalledWith(null);
  });

  it('warns call_presence.send_failed once per call and never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const callPresence = vi.fn(async () => { throw Object.assign(new Error('unknown op'), { status: 400 }); });
    const { unmount } = renderHook(() => useCallPresence({ callPresence }, 'chief-1'));
    await vi.advanceTimersByTimeAsync(CALL_PRESENCE_BEAT_MS * 2);
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    const failed = warn.mock.calls.filter(c => c[1] === 'call_presence.send_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0][2]).toMatchObject({ thread: 'chief-1', status: 400, error: 'unknown op' });
  });

  it('does nothing without a thread or an older client without callPresence', () => {
    const callPresence = vi.fn(async () => ({}));
    renderHook(() => useCallPresence({ callPresence }, undefined));
    renderHook(() => useCallPresence({}, 'chief-1'));
    expect(callPresence).not.toHaveBeenCalled();
    expect(shell.setCallPresence).not.toHaveBeenCalled();
  });
});
