/** Mic level ticks (~25/s) must not re-fire the native call-state push: with unchanged attachments the effect's dependencies stay stable. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CompanionCall } from './CompanionCall';
import { clearListenSessions } from '../desktop/voiceCall';
import type { NativeCallState } from './native-shell';
import type { CompanionClient } from './companion';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => true }));
const io = vi.hoisted(() => ({ handler: (_event: { type: string; level?: number }) => {} }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: async (h: typeof io.handler) => { io.handler = h; return () => {}; } }),
}));
beforeEach(() => { clearListenSessions(); localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('level ticks with unchanged attachments do not call onCallState again', async () => {
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
  const onCallState = vi.fn<(state: NativeCallState | null) => void>();
  render(<CompanionCall client={client} thread={{ id: 't1', status: 'idle', messages: [], canReply: true } as never} connected sendText={vi.fn(async () => {})} onActive={() => {}} onCallState={onCallState} />);
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
  const before = onCallState.mock.calls.length;
  expect(before).toBeGreaterThan(0);
  for (let i = 0; i < 10; i++) await act(async () => { io.handler({ type: 'level', level: 0.2 + i / 20 }); });
  expect(onCallState.mock.calls.length).toBe(before);
});
