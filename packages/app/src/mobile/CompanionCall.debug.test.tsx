import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall } from './CompanionCall';
import { startCallDebug, stopCallDebug } from '../conversation/callDebug';
import type { CompanionClient } from './companion';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => false }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: async () => () => {} }),
}));
afterEach(async () => { cleanup(); localStorage.clear(); await stopCallDebug(); });

async function startCall() {
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
  const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as never;
  render(<CompanionCall client={client} thread={thread} connected sendText={async () => {}} onActive={() => {}} agent={{ name: 'Claude Code', mood: 0, label: 'Ready' }} />);
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
}

describe('CompanionCall debug indicator', () => {
  it('is not shown without a debug recording', async () => {
    await startCall();
    expect(screen.queryByText('Debug recording')).toBeNull();
  });
  it('is shown in the call UI while a debug recording is active', async () => {
    await startCall();
    act(() => startCallDebug({ session: 's1', src: 'phone', send: async () => ({ accepted: 0 }) }));
    expect(screen.getByText('Debug recording')).toBeTruthy();
  });
});
