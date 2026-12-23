/**
 * Just listen across the things the phone app does to a call mid-session: the connection drops and returns, and the `client` prop changes identity
 * (which recreates the VoiceCallController). Nothing is submitted until the explicit Send, and Send submits every part once, in order.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall, CALL_CONTROL_EVENT } from './CompanionCall';
import { clearListenSessions, SEND_DELAY_MS, type CallEvent } from '../desktop/voiceCall';
import type { NativeCallState } from './native-shell';
import type { CompanionClient, CompanionThread } from './companion';

let handler: (e: CallEvent) => void = () => {};
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => true }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: async (h: (e: CallEvent) => void) => { handler = h; return () => {}; } }),
}));
beforeEach(() => { clearListenSessions(); localStorage.clear(); });
afterEach(cleanup);

const makeClient = () => ({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() }) as unknown as CompanionClient;
const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as never;
const settle = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const control = (detail: string) => act(async () => { window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail })); });
const say = (text: string) => act(async () => { handler({ type: 'segment', text }); });

it('sends response progress and outbox errors to native call controls', async () => {
  const client = makeClient();
  const onActive = vi.fn();
  const onCallState = vi.fn<(state: NativeCallState | null) => void>();
  const sendText = vi.fn(async () => {});
  const user = { id: 'u', role: 'user', text: 'Tell me more' };
  const idle: CompanionThread = { id: 't1', status: 'idle', project: 'p', title: 'Call', messages: [], canReply: true, updated: 0, queued: 0, error: null };
  const ui = (current = idle, callDelivery?: { id: string; acknowledged: boolean; deliveryError?: string }) => (
    <CompanionCall client={client} thread={current} connected sendText={sendText} onActive={onActive} onCallState={onCallState} callDelivery={callDelivery} />
  );
  const view = render(ui());
  const now = () => onCallState.mock.lastCall?.[0];
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
  await act(async () => { handler({ type: 'state', state: 'listening' }); });
  await say(user.text);
  await settle(SEND_DELAY_MS + 100);
  expect(sendText).toHaveBeenCalledOnce();
  expect(now()).toMatchObject({ phase: 'working', label: 'Thinking…' });
  view.rerender(ui(idle, { id: 'delivery', acknowledged: false, deliveryError: 'Mac is busy' }));
  expect(now()).toMatchObject({ phase: 'deliveryIssue', label: 'Delivery issue' });
  const running = { ...idle, status: 'running', messages: [user] };
  view.rerender(ui(running, { id: 'delivery', acknowledged: true }));
  expect(now()).toMatchObject({ phase: 'working', label: 'Thinking…' });
  view.rerender(ui({ ...running, messages: [user, { id: 'a', role: 'assistant', text: 'Here is more' }] }));
  expect(now()).toMatchObject({ phase: 'responding', label: 'Responding…' });
  view.rerender(ui({ ...running, status: 'interrupted' }));
  expect(now()).toMatchObject({ phase: 'listening', label: 'Listening' });
  await control('hangup');
  expect(now()).toBeNull();
});

describe('CompanionCall keeps a Just listen session unsent across connection blips and controller recreation', () => {
  it('connected false then true, then a new client identity, mid-session: zero sends until Send, then one message with every part in order', async () => {
    const sendText = vi.fn(async (_text: string) => {});
    const states: Array<NativeCallState | null> = [];
    const onCallState = (s: NativeCallState | null) => { states.push(s); };
    const ui = (client: CompanionClient, connected: boolean) => (
      <CompanionCall client={client} thread={thread} connected={connected} sendText={sendText} onActive={() => {}} onCallState={onCallState} agent={{ name: 'Claude Code', mood: 0, label: 'Ready' }} />
    );
    const clientA = makeClient();
    const view = render(ui(clientA, true));
    await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
    await settle(0);
    await control('listenOnly'); // tap Just listen
    expect(states.at(-1)).toMatchObject({ active: true, listenOnly: true });
    await say('part one');

    // The connection drops: the call tears down, nothing is submitted.
    view.rerender(ui(clientA, false));
    await settle(1000);
    expect(sendText).not.toHaveBeenCalled();
    expect(states.at(-1)).toBeNull();

    // It returns: the call resumes by itself with the mode still on and part one still there.
    view.rerender(ui(clientA, true));
    await settle(0);
    expect(states.at(-1)).toMatchObject({ active: true, listenOnly: true, listenWords: 2 });
    await say('part two');

    // A new client identity recreates the controller mid-session.
    view.rerender(ui(makeClient(), true));
    await settle(0);
    expect(states.at(-1)).toMatchObject({ active: true, listenOnly: true, listenWords: 4 });
    await say('part three');
    await settle(1500); // longer than the auto-send delay
    expect(sendText).not.toHaveBeenCalled();
    expect(states.at(-1)).toMatchObject({ listenOnly: true });

    await settle(500); // the second tap is a deliberate one, past the duplicate window
    await control('listenOnly'); // Send
    await settle(50);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(String(sendText.mock.calls[0][0]).split('\n\n')[0]).toBe('part one part two part three');
    await settle(1500);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it('hangup with notes hands them to onKeepNotes and sends nothing', async () => {
    const sendText = vi.fn(async (_text: string) => {});
    const onKeepNotes = vi.fn(() => true);
    render(<CompanionCall client={makeClient()} thread={thread} connected sendText={sendText} onActive={() => {}} onCallState={() => {}} onKeepNotes={onKeepNotes} agent={{ name: 'Claude Code', mood: 0, label: 'Ready' }} />);
    await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
    await settle(0);
    await control('listenOnly');
    await say('half a thought');
    await control('hangup');
    await settle(1500);
    expect(sendText).not.toHaveBeenCalled();
    expect(onKeepNotes).toHaveBeenCalledWith('t1', 'half a thought');
  });
});
