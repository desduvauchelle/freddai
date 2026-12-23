/**
 * The phone's compact Debug recording button: the native call controls send `callDebug`; the Mac preference and this call's recording change together.
 * The button only ever shows what the Mac confirmed; a failure leaves it as it was and shows in the call error line.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall, CALL_CONTROL_EVENT } from './CompanionCall';
import { callDebugSession, stopCallDebug } from '../conversation/callDebug';
import { clearListenSessions } from '../desktop/voiceCall';
import type { NativeCallState } from './native-shell';
import type { CompanionClient } from './companion';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => true }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: async () => () => {} }),
}));
beforeEach(() => { clearListenSessions(); localStorage.clear(); });
afterEach(async () => { cleanup(); await stopCallDebug(); });

const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as never;
type Set = (enabled: boolean, thread?: string) => Promise<{ debug: boolean; debugSession: string | null }>;
async function startCall(callDebugSet?: Set) {
  const callDebugEvents = vi.fn(async () => ({ accepted: 0, active: true }));
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(), callDebugSet, callDebugEvents } as unknown as CompanionClient;
  const onCallState = vi.fn<(state: NativeCallState | null) => void>();
  render(<CompanionCall client={client} thread={thread} connected sendText={async () => {}} onActive={() => {}} onCallState={onCallState} />);
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
  const now = () => onCallState.mock.lastCall?.[0] as NativeCallState;
  const tap = () => act(async () => { window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: 'callDebug' })); });
  return { now, tap };
}

describe('phone Debug recording button', () => {
  it('is offered only when the host can set it, and never puts text in the status line', async () => {
    const without = await startCall(undefined);
    expect(without.now()).toMatchObject({ debugAvailable: false, debug: false });
    cleanup();
    const call = await startCall(vi.fn(async () => ({ debug: false, debugSession: null })));
    expect(call.now()).toMatchObject({ debugAvailable: true, debug: false });
    expect(call.now().label).not.toMatch(/debug/i);
  });

  it('tap starts recording mid-call (op sent with true and the thread), tap again stops it', async () => {
    const set = vi.fn<Set>(async enabled => ({ debug: enabled, debugSession: enabled ? 'sess-1' : null }));
    const call = await startCall(set);
    await call.tap();
    expect(set).toHaveBeenLastCalledWith(true, 't1');
    expect(callDebugSession()).toBe('sess-1');
    expect(call.now()).toMatchObject({ debug: true, debugAvailable: true });
    expect(call.now().label).not.toMatch(/debug/i);
    await call.tap();
    expect(set).toHaveBeenLastCalledWith(false, 't1');
    expect(callDebugSession()).toBeNull();
    expect(call.now()).toMatchObject({ debug: false });
  });

  it('a failed request leaves the button as it was, shows the reason in the call error line and logs a named event', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const set = vi.fn<Set>(async () => { throw new Error('call_debug_set.enabled must be true or false'); });
    const call = await startCall(set);
    await call.tap();
    expect(call.now().debug).toBe(false);
    expect(call.now().error).toContain('Could not start debug recording: call_debug_set.enabled must be true or false');
    expect(error.mock.calls.some(c => String(c[0]).startsWith('companion.call.debug_set_failed'))).toBe(true);
    expect(callDebugSession()).toBeNull();
    await act(async () => { window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: 'callDismissError' })); });
    expect(call.now().error ?? null).toBeNull();
    error.mockRestore();
  });

  it('a failed stop keeps the recording shown as on', async () => {
    let fail = false;
    const set = vi.fn<Set>(async enabled => { if (fail) throw new Error('relay down'); return { debug: enabled, debugSession: enabled ? 'sess-2' : null }; });
    const call = await startCall(set);
    await call.tap();
    fail = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await call.tap();
    expect(call.now().debug).toBe(true);
    expect(call.now().error).toContain('Could not stop debug recording: relay down');
  });
});
