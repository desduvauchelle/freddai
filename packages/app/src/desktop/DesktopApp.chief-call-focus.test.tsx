import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { openThreadFromHome } from './home-test-helpers';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';
import { resetCallFocusErrors } from './useCallFocus';
import { resetCommanderStore } from './commander/useCommander';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { bridge.listeners.set(name, handler); return () => { bridge.listeners.delete(name); }; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));
afterEach(() => { window.history.pushState({}, '', '/'); cleanup(); vi.unstubAllGlobals(); resetCallFocusErrors(); resetCommanderStore(); });

const mk = (id: string, title: string, project: string) => ({ id, project, account: 'cx', title, status: 'done', updated: 100, provider_id: `prov-${id}`, pending: null, error: null, messages: [{ id: `m-${id}`, role: 'assistant', text: `Reply in ${id}` }] });
const base = (kind?: string): Database => ({
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx', ...(kind ? { kind, manages: kind === 'manager' ? 'q' : undefined } : {}) }] as Database['projects'],
  sessions: [mk('tx', 'Thread X', 'p')] as unknown as Database['sessions'],
});
const mac = { state: 'thread', reason: null, thread_id: 'elsewhere', thread_title: 'Elsewhere', project_id: 'q', project_name: 'Q', also_visible: [], surface: 'mac-main', captured_at_ms: 1, changed_to: null };

async function callThread(kind?: string) {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'call_focus_current') return mac;
    if (command === 'snapshot_since') return { ...base(kind), preferences: { ...base().preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: null, status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  // Manager threads are not in any list: open it the way a pop-out window does.
  if (kind) window.history.pushState({}, '', '/?thread=tx');
  render(<DesktopApp />);
  if (!kind) await openThreadFromHome('Thread X');
  await screen.findByRole('textbox', { name: 'Message agent' });
  fireEvent.click(screen.getByRole('button', { name: 'Start voice call' }));
  const controls = await screen.findByRole('region', { name: /^Call with / });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('call_focus_current'));
  await act(async () => { bridge.listeners.get('voice-call://segment')!({ payload: { text: 'Use this one.', turnComplete: 1 } }); });
  return controls;
}
const sentOptions = () => bridge.invoke.mock.calls.find(([c]) => c === 'queue_message' || c === 'steer_message' || c === 'launch')?.[1]?.options;

it('a thread call to an ordinary thread carries no focus and shows no chip', async () => {
  const controls = await callThread();
  await waitFor(() => expect(sentOptions()).toBeTruthy(), { timeout: 7000 });
  expect(sentOptions()).not.toHaveProperty('focus');
  expect(within(controls).queryByTestId('call-focus-chip')).toBeNull();
});

it('a thread call to a project manager thread carries the Mac focus and shows the chip', async () => {
  const controls = await callThread('manager');
  await waitFor(() => expect(sentOptions()).toBeTruthy(), { timeout: 7000 });
  expect(sentOptions().focus).toMatchObject({ state: 'thread', thread_id: 'elsewhere', surface: 'mac-main' });
  expect(within(controls).getByTestId('call-focus-chip').textContent).toContain('Elsewhere');
});
