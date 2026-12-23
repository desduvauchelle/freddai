import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatTransportEvent, installJsTrace, resetJsTraceForTests, tracePoll } from './js-trace';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

type W = Window & { __TAURI_INTERNALS__?: unknown; webkit?: unknown; __freddaiDiag?: { summary(): string } };
const w = window as W;

describe('js-trace', () => {
  const posted: string[] = [];
  let hang: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    posted.length = 0;
    vi.spyOn(console, 'info').mockImplementation(() => {});
    w.webkit = { messageHandlers: { freddaiDiag: { postMessage: (line: string) => posted.push(line) } } };
    w.__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args?: { operation?: string; fail?: boolean }) => {
        if (args?.operation === 'hang') return new Promise(resolve => { hang = () => resolve(1); });
        if (args?.fail) return Promise.reject(new Error('boom\nline two'));
        return Promise.resolve(cmd);
      },
    };
  });
  afterEach(() => { resetJsTraceForTests(); vi.useRealTimers(); vi.restoreAllMocks(); delete w.__TAURI_INTERNALS__; delete w.webkit; delete w.__freddaiDiag; });
  const has = (text: string) => posted.some(line => line.includes(text));

  it('traces start/end, stuck, summary, client_log exclusion and errors', async () => {
    installJsTrace(); installJsTrace();
    expect(posted.filter(l => l.includes('jstrace.installed'))).toHaveLength(1);
    expect(has('jstrace.installed wrapped=true')).toBe(true);
    const invoke = (w.__TAURI_INTERNALS__ as { invoke: (c: string, a?: unknown) => Promise<unknown> }).invoke;
    tracePoll('snapshot', true);
    void invoke('companion_composer', { operation: 'hang' });
    await invoke('companion_composer', { operation: 'snapshot' });
    await invoke('plugin:native-shell|set_mode', {});
    await invoke('companion_composer', { operation: 'client_log' });
    expect(has('req.start id=2 op=snapshot')).toBe(true);
    expect(has('req.end id=2 op=snapshot')).toBe(true);
    expect(has('op=plugin:native-shell|set_mode')).toBe(true);
    expect(has('op=client_log')).toBe(false);
    await expect(invoke('companion_composer', { operation: 'x', fail: true })).rejects.toThrow('boom');
    expect(posted.find(l => l.includes('req.error'))).toMatch(/op=x ms=\d+ err=boom line two/);
    vi.advanceTimersByTime(5_100);
    expect(posted.filter(l => l.includes('req.stuck id=1 op=hang'))).toHaveLength(1);
    vi.advanceTimersByTime(20_000);
    expect(posted.filter(l => l.includes('req.stuck id=1'))).toHaveLength(2);
    const summary = w.__freddaiDiag!.summary();
    expect(summary).toMatch(/^pending=1 oldest=hang#1:\d+ms started=5 ended=4 errors=1 lastEnd=\d+ms polls=snapshot$/);
    expect(summary.length).toBeLessThanOrEqual(300);
    tracePoll('snapshot', false, 'cleanup');
    expect(has('poll.stop name=snapshot reason=cleanup')).toBe(true);
    hang();
  });
});

describe('formatTransportEvent', () => {
  it('formats a transport change', () => {
    expect(formatTransportEvent({ kind: 'changed', from: 'direct', to: 'relay', reason: 'direct_and_tailscale_failed', op: 'sync' }))
      .toBe('transport.changed from=direct to=relay reason=direct_and_tailscale_failed op=sync');
  });
  it('formats a probe', () => {
    expect(formatTransportEvent({ kind: 'probe', result: 'fail', elapsed_ms: 2001, op: 'sync' })).toBe('transport.probe result=fail elapsed_ms=2001 op=sync');
  });
  it('survives junk', () => { expect(formatTransportEvent(null)).toBe('transport.unknown'); });
});
