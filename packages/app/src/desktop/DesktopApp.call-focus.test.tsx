import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { resetCommanderStore } from './commander/useCommander';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';
import { resetCallFocusErrors } from './useCallFocus';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), segment: undefined as undefined | ((event: { payload: { text: string; turnComplete: number } }) => void), changed: undefined as undefined | ((event: { payload: unknown }) => void) }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, listener: never) => { if (name === 'voice-call://segment') bridge.segment = listener; if (name === 'call-focus://changed') bridge.changed = listener; return () => {}; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));
afterEach(() => { resetCommanderStore(); resetCallFocusErrors(); cleanup(); vi.unstubAllGlobals(); });

const thread = { id: 'chief-thread', project: 'mc', account: 'cx', title: 'Chief chat', status: 'done', updated: 10, provider_id: 'p1', pending: null, error: null, messages: [{ id: 'm', role: 'assistant', text: 'Streaming reply text' }] };
const otherThread = { id: 'other-thread', project: 'p', account: 'cx', title: 'Other chat', status: 'done', updated: 9, provider_id: 'p2', pending: null, error: null, messages: [{ id: 'o', role: 'assistant', text: 'Other thread text' }] };
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'mc', name: 'Master Chief', path: '/mc', color: '#777', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [thread, otherThread] as unknown as Database['sessions'],
};
const mac = { state: 'thread', reason: null, thread_id: 'other-thread', thread_title: 'Other chat', project_id: 'p', project_name: 'Unit project', also_visible: [], surface: 'mac-main', captured_at_ms: 1, changed_to: null };

function setup(current: unknown | Error) {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView ??= () => {};
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'call_focus_current') { if (current instanceof Error) throw current; return current; }
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
}
const sideChat = () => document.querySelector('[data-studio-chief-thread]') as HTMLElement;
async function startCall() {
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  return within(sideChat()).findByRole('region', { name: 'Call with Master Chief' });
}

it('every window reports what it shows to the Mac', async () => {
  setup(mac);
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('call_focus_report', { focus: expect.objectContaining({ state: 'none', reason: 'home' }) }), { timeout: 3000 });
  const report = bridge.invoke.mock.calls.find(([c]) => c === 'call_focus_report')![1].focus;
  expect(report).not.toHaveProperty('surface');
  expect(report).not.toHaveProperty('captured_at_ms');
});

it('a call utterance carries the Mac focus locked at speech start; the chip shows it', async () => {
  setup(mac);
  const controls = await startCall();
  await waitFor(() => expect(within(controls).getByTestId('call-focus-chip').textContent).toContain('Other chat'));
  await act(async () => { bridge.segment!({ payload: { text: 'Use this one.', turnComplete: 1 } }); });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('queue_message', expect.objectContaining({
    session: 'chief-thread', options: expect.objectContaining({ focus: expect.objectContaining({ state: 'thread', thread_id: 'other-thread', thread_title: 'Other chat', project_id: 'p', surface: 'mac-main', changed_to: null }) }),
  })), { timeout: 7000 });
});

it('a failing call_focus_current is loud: console.error once, chip says Focus unavailable, none/unknown is sent', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  setup(new Error('no registry'));
  const controls = await startCall();
  await waitFor(() => expect(within(controls).getByTestId('call-focus-chip').textContent).toContain('Focus unavailable'));
  expect(error.mock.calls.filter(([name]) => name === 'call_focus_error')).toHaveLength(1);
  await act(async () => { bridge.segment!({ payload: { text: 'Use this one.', turnComplete: 1 } }); });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('queue_message', expect.objectContaining({
    options: expect.objectContaining({ focus: expect.objectContaining({ state: 'none', reason: 'unknown' }) }),
  })), { timeout: 7000 });
  error.mockRestore();
});
