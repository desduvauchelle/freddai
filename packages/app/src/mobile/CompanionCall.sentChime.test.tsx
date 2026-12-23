/**
 * The CompanionCall effect that turns the outbox's delivery state into `controller.confirmSent`: only an acknowledged, error-free
 * delivery of this call's turn chimes, once; a failed delivery shows the delivery issue and never chimes.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall } from './CompanionCall';
import { SEND_DELAY_MS, type CallEvent, type CallIo } from '../desktop/voiceCall';
import type { CompanionClient, CompanionThread } from './companion';

// One stable satellite output object: a new one per render would rebuild the controller every render.
const fake = vi.hoisted(() => ({ io: null as unknown, handler: (_e: unknown) => {}, speech: { kind: 'satellite', speak: async () => {}, holdPlayback: () => {}, finish: async () => {}, stop: async () => {}, warm: async () => {}, release: async () => {}, subscribe: () => () => {} } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span>{label}</span> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => true, discardFiles: vi.fn(), useNativeShell: () => true }));
vi.mock('./companion-call', () => ({ companionCallIo: () => fake.io }));
vi.mock('../conversation/speechOutput', async importOriginal => ({
  ...(await importOriginal<typeof import('../conversation/speechOutput')>()),
  // The phone speaks replies through the satellite output; without one the call is not speaking and (correctly) never chimes.
  useSpeechOutput: () => fake.speech,
}));
vi.mock('../conversation/ackCue', async importOriginal => ({ ...(await importOriginal<typeof import('../conversation/ackCue')>()), loadAckCue: () => true, playAckCue: () => true, primeAckCue: () => {} }));

type Delivery = { id: string; deliveryError?: string; acknowledged: boolean };
const sendText = vi.fn(async (_text: string) => {});
const playSentChime = vi.fn(async (_turn: string) => {});

function makeIo(): CallIo {
  return {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { fake.handler = h as (e: unknown) => void; return () => {}; }),
    playSentChime,
  };
}

const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as unknown as CompanionThread;
// Stable props: a new onActive per render would tear the call down (the effect's cleanup ends it).
const onActive = vi.fn();
const agent = { name: 'Claude Code', mood: 0, label: 'Ready' };
const ui = (callDelivery?: Delivery) => (
  <CompanionCall client={client} thread={thread} connected sendText={sendText} onActive={onActive} agent={agent} callDelivery={callDelivery} />
);

/** A live call whose one voice turn was just sent (the Mac has not acknowledged it yet). */
async function startedCallWithSentTurn() {
  const view = render(ui());
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); await vi.advanceTimersByTimeAsync(500); });
  await act(async () => { fake.handler({ type: 'segment', text: 'hello there' } as CallEvent); await vi.advanceTimersByTimeAsync(SEND_DELAY_MS); });
  return view;
}

beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); playSentChime.mockClear(); sendText.mockClear(); fake.io = makeIo();
  vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('CompanionCall confirmed-send chime', () => {
  it('chimes once when the delivery is acknowledged, and not again on re-render', async () => {
    const view = await startedCallWithSentTurn();
    view.rerender(ui({ id: 'ob-1', acknowledged: false }));
    expect(playSentChime).not.toHaveBeenCalled();
    view.rerender(ui({ id: 'ob-1', acknowledged: true }));
    expect(playSentChime).toHaveBeenCalledTimes(1);
    view.rerender(ui({ id: 'ob-1', acknowledged: true }));
    expect(playSentChime).toHaveBeenCalledTimes(1);
  });

  it('a delivery error never chimes (and is shown as a delivery issue); a successful retry of the same id chimes exactly once', async () => {
    const view = await startedCallWithSentTurn();
    view.rerender(ui({ id: 'ob-1', acknowledged: false, deliveryError: 'Mac unreachable' }));
    expect(playSentChime).not.toHaveBeenCalled();
    expect(screen.queryAllByText('Delivery issue').length).toBeGreaterThan(0);
    // acknowledged alongside an error is not a confirmation
    view.rerender(ui({ id: 'ob-1', acknowledged: true, deliveryError: 'Mac unreachable' }));
    expect(playSentChime).not.toHaveBeenCalled();
    view.rerender(ui({ id: 'ob-1', acknowledged: true }));
    expect(playSentChime).toHaveBeenCalledTimes(1);
  });

  it('a delivery that never gets acknowledged (timeout, then cancelled) never chimes', async () => {
    const view = await startedCallWithSentTurn();
    view.rerender(ui({ id: 'ob-1', acknowledged: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    view.rerender(ui(undefined));
    expect(playSentChime).not.toHaveBeenCalled();
  });

  it('an acknowledged delivery that belongs to no voice turn of this call does not chime', async () => {
    const view = render(ui());
    await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); await vi.advanceTimersByTimeAsync(500); });
    view.rerender(ui({ id: 'ob-typed', acknowledged: true }));
    expect(playSentChime).not.toHaveBeenCalled();
  });
});
