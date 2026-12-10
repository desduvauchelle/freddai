import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall } from './CompanionCall';
import { CALL_PROBLEM_EVENT } from './call-diagnostics';
import type { CompanionClient, CompanionThread } from './companion';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="dormouse">{label}</span> }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles: vi.fn(), useNativeShell: () => true }));
afterEach(cleanup);

function setup(over: { connected?: boolean; thread?: Partial<CompanionThread>; ready?: boolean; transcribe?: boolean } = {}) {
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), ...(over.transcribe === false ? {} : { transcribe: vi.fn() }) } as unknown as CompanionClient;
  const problems: string[] = [];
  const listener = (e: Event) => problems.push((e as CustomEvent<string>).detail);
  window.addEventListener(CALL_PROBLEM_EVENT, listener);
  const thread = over.thread ? ({ id: 't1', status: 'idle', messages: [], canReply: true, ...over.thread } as unknown as CompanionThread) : undefined;
  const onStage = vi.fn();
  render(<CompanionCall client={client} thread={thread} ready={over.ready} connected={over.connected ?? true} sendText={async () => {}} onActive={() => {}} onStage={onStage} agent={{ name: 'Claude Code', mood: 0, label: 'Ready' }} />);
  return { problems, onStage, tap: async () => { await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); }); }, off: () => window.removeEventListener(CALL_PROBLEM_EVENT, listener) };
}

describe('CompanionCall start guards fail loudly', () => {
  it.each([
    ['not connected', { connected: false, thread: {} }, 'not connected to your Mac'],
    ['read-only thread', { thread: { canReply: false } }, 'cannot be replied to'],
    ['thread still loading', { thread: { messagesLoaded: false } }, 'still loading'],
    ['new thread not ready', { ready: false }, 'choose a project'],
    ['no transcription', { thread: {}, transcribe: false }, 'voice transcription is not available'],
  ])('%s', async (_name, over, text) => {
    const { problems, tap, off } = setup(over);
    await tap();
    off();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Can't start call");
    expect(problems[0]).toContain(text);
  });

  it('does not report a guard problem when the call can start (later start errors still surface)', async () => {
    const { problems, tap, off } = setup({ thread: {} });
    await tap();
    off();
    expect(problems.filter(p => p.startsWith("Can't start call"))).toEqual([]);
  });

  it('opens the call stage by itself with this thread\'s messages, minimises to the strip, reopens from the strip and closes when the call ends', async () => {
    const { tap, onStage, off } = setup({ thread: { messages: [{ id: 'u1', role: 'user', text: 'Hi from the thread' }, { id: 'a1', role: 'assistant', text: 'Reply from the agent' }] } });
    expect(screen.queryByRole('region', { name: 'Call with Claude Code' })).toBeNull();
    await tap();
    off();
    const stage = screen.getByRole('region', { name: 'Call with Claude Code' });
    expect(within(stage).getByRole('heading', { name: 'Claude Code' })).toBeTruthy();
    expect(within(stage).getByText('Hi from the thread')).toBeTruthy();
    expect(within(stage).getByText('Reply from the agent')).toBeTruthy();
    expect(onStage).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Minimise call' }));
    expect(screen.queryByRole('heading', { name: 'Claude Code' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Minimise call' })).toBeNull();
    expect(onStage).toHaveBeenLastCalledWith(false);
    // Minimised: the same composer-variant call controls stay on screen; tapping the bar reopens the stage.
    const strip = screen.getByRole('region', { name: 'Call with Claude Code' });
    fireEvent.click(strip);
    expect(screen.getByRole('heading', { name: 'Claude Code' })).toBeTruthy();
    expect(onStage).toHaveBeenLastCalledWith(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'End call' })); });
    expect(screen.queryByRole('region', { name: 'Call with Claude Code' })).toBeNull();
    expect(onStage).toHaveBeenLastCalledWith(false);
  });

  it('opens the stage on a new-thread screen with an empty transcript', async () => {
    const { tap, off } = setup({ ready: true });
    await tap();
    off();
    const stage = screen.getByRole('region', { name: 'Call with Claude Code' });
    expect(within(stage).getByRole('region', { name: 'Conversation messages' }).querySelectorAll('article')).toHaveLength(0);
  });
});
