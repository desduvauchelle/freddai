/** Standby Mode in the phone call UI: the native controls get `standby` / `standbyState`, and the native "standby" tap toggles it through the controller. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CompanionCall, CALL_CONTROL_EVENT } from './CompanionCall';
import { clearListenSessions, type CallEvent } from '../desktop/voiceCall';
import type { NativeCallState } from './native-shell';
import type { CompanionClient } from './companion';

let handler: (e: CallEvent) => void = () => {};
const setStandby = vi.hoisted(() => vi.fn(async (_on: boolean) => {}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => true }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, setStandby, listen: async (h: (e: CallEvent) => void) => { handler = h; return () => {}; } }),
}));
beforeEach(() => { clearListenSessions(); localStorage.clear(); setStandby.mockClear(); });
afterEach(cleanup);

const client = () => ({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() }) as unknown as CompanionClient;
const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as never;
const control = (detail: string) => act(async () => { window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail })); });

it('reports standby off, toggles it from the native tap, and shows the waiting phase', async () => {
  const onCallState = vi.fn<(state: NativeCallState | null) => void>();
  render(<CompanionCall client={client()} thread={thread} connected sendText={async () => {}} onActive={() => {}} onCallState={onCallState} />);
  const now = () => onCallState.mock.lastCall?.[0];
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
  await act(async () => { handler({ type: 'state', state: 'listening' }); });
  expect(now()).toMatchObject({ standby: false });
  expect(setStandby).not.toHaveBeenCalled();
  await control('standby');
  expect(setStandby).toHaveBeenCalledWith(true);
  expect(now()).toMatchObject({ standby: true });
  await act(async () => { handler({ type: 'standby', state: 'waiting' }); });
  expect(now()).toMatchObject({ standby: true, standbyState: 'waiting', phase: 'standby', label: 'Standby' });
  await act(async () => { handler({ type: 'standby', state: 'awake' }); });
  expect(now()).toMatchObject({ standbyState: 'awake', phase: 'listening' });
  await control('standby');
  expect(setStandby).toHaveBeenLastCalledWith(false);
  expect(now()).toMatchObject({ standby: false, phase: 'listening' });
  expect(now()!.standbyState).toBeUndefined();
});
