import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { companionCallIo } from './companion-call';
import { callDebugSession, stopCallDebug } from '../conversation/callDebug';
import type { CompanionClient } from './companion';
const native = vi.hoisted(() => ({ handler: (_event: unknown) => {}, invoke: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, addPluginListener: vi.fn(async (_p, _e, handler) => { native.handler = handler; return { unregister: vi.fn() }; }) }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => true, discardFiles: vi.fn() }));
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'debug').mockImplementation(() => {}); });
afterEach(async () => { await stopCallDebug(); vi.restoreAllMocks(); });

function setup(prewarm: unknown) {
  const callDebugEvents = vi.fn(async (_s: string, events: unknown[]) => ({ accepted: events.length, active: true }));
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(), callPrewarm: vi.fn(async () => prewarm), callDebugEvents } as unknown as CompanionClient;
  return { client, callDebugEvents, io: companionCallIo(client) };
}

describe('phone call debug recording', () => {
  it('records and sends events (final on stop) when the Mac says debug is on', async () => {
    const { io, callDebugEvents } = setup({ debug: true, debugSession: 'sess-1' });
    const off = await io.listen(() => {});
    await io.start(); await flush();
    expect(callDebugSession()).toBe('sess-1');
    native.handler({ type: 'recording', path: '/tmp/seg.m4a', reason: 'silence', msSinceVoiced: 800 });
    await io.setListening(false);
    await io.stop(); await flush();
    const calls = callDebugEvents.mock.calls as unknown as [string, { event: string; path_ext?: string; msSinceVoiced?: number }[], boolean][];
    expect(calls.every(c => c[0] === 'sess-1')).toBe(true);
    const events = calls.flatMap(c => c[1]);
    expect(events.map(e => e.event)).toEqual(expect.arrayContaining(['call_debug_started', 'phone_recorder_state']));
    expect(JSON.stringify(events)).not.toContain('/tmp/seg');
    expect(calls.at(-1)![2]).toBe(true);
    expect(callDebugSession()).toBeNull();
    off();
  });
  it('records nothing when debug is off or the Mac is older', async () => {
    for (const reply of [{ debug: false, debugSession: null }, undefined]) {
      const { io, callDebugEvents } = setup(reply);
      const off = await io.listen(() => {});
      await io.start(); await flush();
      expect(callDebugSession()).toBeNull();
      await io.stop(); off();
      expect(callDebugEvents).not.toHaveBeenCalled();
    }
  });
});
