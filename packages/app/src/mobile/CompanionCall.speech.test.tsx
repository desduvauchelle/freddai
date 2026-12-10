import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall } from './CompanionCall';
import { SpeechOutputProvider, type SpeechEvent, type SpeechOutput } from '../conversation/speechOutput';
import type { CompanionClient } from './companion';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => true }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: async () => () => {} }),
}));
afterEach(() => { cleanup(); localStorage.clear(); });

function output() {
  const listeners = new Set<(e: SpeechEvent) => void>();
  const out = { kind: 'satellite', speak: vi.fn(async () => {}), finish: vi.fn(async () => {}), stop: vi.fn(async () => {}), warm: vi.fn(async () => {}), release: vi.fn(async () => {}),
    subscribe: (l: (e: SpeechEvent) => void) => { listeners.add(l); return () => { listeners.delete(l); }; }, emit: (e: SpeechEvent) => listeners.forEach(l => l(e)) };
  return out as unknown as SpeechOutput & { emit(e: SpeechEvent): void; stop: ReturnType<typeof vi.fn>; warm: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };
}
async function start(out: SpeechOutput | null) {
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
  const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as never;
  render(<SpeechOutputProvider value={out}><CompanionCall client={client} thread={thread} connected sendText={async () => {}} onActive={() => {}} agent={{ name: 'Claude Code', mood: 0, label: 'Ready' }} /></SpeechOutputProvider>);
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
}

describe('CompanionCall speech on satellites', () => {
  it('speaks by default: Speak replies is on, the call warms the voice and ends by stopping and releasing it', async () => {
    const out = output();
    await start(out);
    expect(screen.getByRole('button', { name: /^(Speak|Stop speaking) replies$/ }).getAttribute('aria-pressed')).toBe('true');
    expect(out.warm).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'End call' })); });
    expect(out.stop).toHaveBeenCalled();
    expect(out.release).toHaveBeenCalled();
  });

  it('the Speak toggle is persisted and honoured by the next call', async () => {
    const out = output();
    await start(out);
    fireEvent.click(screen.getByRole('button', { name: /^(Speak|Stop speaking) replies$/ }));
    expect(localStorage.getItem('freddai.call.speak')).toBe('false');
    expect(screen.getByRole('button', { name: /^(Speak|Stop speaking) replies$/ }).getAttribute('aria-pressed')).toBe('false');
    cleanup();
    const next = output();
    await start(next);
    expect(screen.getByRole('button', { name: /^(Speak|Stop speaking) replies$/ }).getAttribute('aria-pressed')).toBe('false');
    expect(next.warm).not.toHaveBeenCalled();
  });

  it('shows Loading voice… and a device-voice line that stays on the phone call stage; tapping the stage while speaking interrupts', async () => {
    const out = output();
    await start(out);
    act(() => { out.emit({ type: 'loading', utterance: 'call-1-1' }); });
    expect(screen.getByText('Loading voice…')).toBeTruthy();
    act(() => { out.emit({ type: 'notice', level: 'info', code: 'device_voice', message: "Using device voice: local voice isn't set up on your Mac" }); out.emit({ type: 'start', utterance: 'call-1-1' }); });
    expect(screen.queryByText('Loading voice…')).toBeNull();
    expect(screen.getByText("Using device voice: local voice isn't set up on your Mac")).toBeTruthy();
    fireEvent.click(screen.getByRole('heading', { name: 'Claude Code' }));
    await act(async () => {});
    expect(out.stop).toHaveBeenCalled();
    act(() => { out.emit({ type: 'end', utterance: 'call-1-1', interrupted: true }); });
    expect(screen.getByText("Using device voice: local voice isn't set up on your Mac")).toBeTruthy();
  });

  it('without a SpeechOutput there is no Speak toggle (unchanged behaviour)', async () => {
    await start(null);
    expect(screen.queryByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeNull();
  });
});
