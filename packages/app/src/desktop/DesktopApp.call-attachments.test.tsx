import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';
import { callAttachmentNote } from './callDelivery';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), handlers: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { bridge.handlers.set(name, handler); return () => { bridge.handlers.delete(name); }; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const thread = { id: 'chief-thread', project: 'mc', account: 'cx', title: 'Chief chat', status: 'done', updated: 10, provider_id: 'p1', pending: null, error: null, messages: [{ id: 'm', role: 'assistant', text: 'Streaming reply text' }] };
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'mc', name: 'Master Chief', path: '/mc', color: '#777', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [thread] as unknown as Database['sessions'],
};
const shot = { id: 'att-1', name: 'shot.png', bytes: 2048, sha256: 'abc', mime: 'image/png', kind: 'image' };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); bridge.handlers.clear(); });

async function startCall({ queueFails = false }: { queueFails?: boolean } = {}) {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView ??= () => {};
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: 'idle' };
    if (command === 'commander_proposals') return [];
    if (command === 'stage_attachments') return [shot];
    if (command === 'queue_message' && queueFails) throw new Error('queue offline');
    return null;
  });
  render(<DesktopApp />);
  const sideChat = () => document.querySelector('[data-studio-chief-thread]') as HTMLElement;
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  await within(sideChat()).findByRole('region', { name: 'Call with Master Chief' });
  await waitFor(() => expect(bridge.handlers.has('tauri://drag-drop')).toBe(true));
  return sideChat;
}
const drop = (paths: string[]) => act(async () => { bridge.handlers.get('tauri://drag-drop')!({ payload: { paths, position: { x: 1, y: 1 } } }); });
const say = (text: string) => act(async () => { bridge.handlers.get('voice-call://segment')!({ payload: { text } }); });
const queued = () => bridge.invoke.mock.calls.filter(([command]) => command === 'queue_message');

describe('files dropped during a Master Chief call', () => {
  it('stages the drop as a chip above the call controls without ending the call', async () => {
    const sideChat = await startCall();
    await drop(['/tmp/shot.png']);
    const chips = await within(sideChat()).findByTestId('call-attachments');
    expect(within(chips).getByText('shot.png')).toBeTruthy();
    expect(within(sideChat()).getByRole('region', { name: 'Call with Master Chief' })).toBeTruthy();
    expect(bridge.invoke.mock.calls.some(([command]) => command === 'voice_call_stop')).toBe(false);
  });

  it('delivers the ids and the note with the next transcribed turn, then clears the chips', async () => {
    const sideChat = await startCall();
    await drop(['/tmp/shot.png']);
    await within(sideChat()).findByTestId('call-attachments');
    await say('what is in this picture?');
    await waitFor(() => expect(queued()).toHaveLength(1), { timeout: 6000 });
    const [, args] = queued()[0] as [string, { prompt: string; options: { attachments?: string[] } }];
    expect(args.options.attachments).toEqual(['att-1']);
    expect(args.prompt).toContain('what is in this picture');
    expect(args.prompt).toContain(callAttachmentNote([shot]));
    await waitFor(() => expect(within(sideChat()).queryByTestId('call-attachments')).toBeNull());
    expect(within(sideChat()).getByRole('region', { name: 'Call with Master Chief' })).toBeTruthy();
  });

  it('keeps the chips when the send fails', async () => {
    const sideChat = await startCall({ queueFails: true });
    await drop(['/tmp/shot.png']);
    await within(sideChat()).findByTestId('call-attachments');
    await say('look at this.');
    await waitFor(() => expect(queued()).toHaveLength(1), { timeout: 6000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(within(sideChat()).getByTestId('call-attachments')).toBeTruthy();
    expect(within(sideChat()).getByText('shot.png')).toBeTruthy();
  });

  it('a turn without attachments is unchanged: no note and no attachments option', async () => {
    await startCall();
    await say('just talking.');
    await waitFor(() => expect(queued()).toHaveLength(1), { timeout: 6000 });
    const [, args] = queued()[0] as [string, { prompt: string; options: Record<string, unknown> }];
    expect(args.prompt).not.toContain('Call attachments');
    expect('attachments' in args.options).toBe(false);
  });

  it('formats the note exactly', () => {
    expect(callAttachmentNote([{ id: 'a', name: 'one.png' }, { id: 'b', name: 'two.pdf' }])).toBe('\n\n[Call attachments: one.png (id: a), two.pdf (id: b) — to give these to a project agent, pass their ids in the "attachments" argument of freddai_start_task or freddai_send_message.]');
  });
});
