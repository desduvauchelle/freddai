import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { openThreadFromHome } from './home-test-helpers';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
  bridge.listeners.set(name, handler);
  return () => { bridge.listeners.delete(name); };
} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const mk = (id: string, title: string, text: string) => ({ id, project: 'p', account: 'cx', title, status: 'done', updated: 100, provider_id: `prov-${id}`, pending: null, error: null, messages: [{ id: `m-${id}`, role: 'assistant', text }] });
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' }] as Database['projects'],
  sessions: [mk('tx', 'Thread X', 'Reply in X'), mk('ty', 'Thread Y', 'Reply in Y')] as unknown as Database['sessions'],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('starting a call from the phone button in thread X replaces only X\'s composer with the call controls; other threads keep their composer; End call restores it', async () => {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: null, status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
  await openThreadFromHome('Thread X');
  const composerX = await screen.findByRole('textbox', { name: 'Message agent' });
  expect(composerX).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Start voice call' }));

  const controls = await screen.findByRole('region', { name: /^Call with / });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: 'Mute' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Message agent' })).toBeNull();
  expect(screen.getByText('Reply in X')).toBeTruthy();

  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: /^Call with / })).toBeNull());
  expect(await screen.findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
});

it('keeps calling thread X while another conversation is open and returns to X', async () => {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: null, status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
  await openThreadFromHome('Thread X');
  await screen.findByRole('textbox', { name: 'Message agent' });
  fireEvent.click(screen.getByRole('button', { name: 'Start voice call' }));
  await screen.findByRole('region', { name: /^Call with / });
  await waitFor(() => expect(bridge.invoke.mock.calls.filter(([command]) => command === 'voice_call_start')).toHaveLength(1));
  await openThreadFromHome('Thread Y');
  expect(await screen.findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
  expect(screen.getByText('Reply in Y')).toBeTruthy();
  expect(screen.queryByRole('region', { name: /^Call with / })).toBeNull();
  expect(bridge.invoke).not.toHaveBeenCalledWith('voice_call_stop');
  bridge.listeners.get('voice-call://state')?.({ payload: { state: 'listening' } });
  await waitFor(() => expect(screen.getByRole('complementary', { name: 'Active voice call' }).textContent).toContain('Listening'));
  // Switching away from the app must not stop the capture or change the destination.
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  try {
    expect(document.documentElement.dataset.hidden).toBe('true');
    bridge.listeners.get('voice-call://segment')?.({ payload: { id: 's1', text: 'Keep calling.', durationMs: 1000, turnComplete: 1 } });
    await waitFor(() => expect(bridge.invoke.mock.calls.some(([command, args]) => ['launch', 'queue_message'].includes(command)
      && args?.session === 'tx' && args?.prompt === 'Keep calling.')).toBe(true), { timeout: 5000 });
  } finally {
    hidden.mockRestore();
    fireEvent(document, new Event('visibilitychange'));
  }
  fireEvent.click(await screen.findByRole('button', { name: /return to call/i }));
  const controls = await screen.findByRole('region', { name: /^Call with / });
  expect(screen.getByText('Reply in X')).toBeTruthy();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(bridge.invoke.mock.calls.filter(([command]) => command === 'voice_call_stop')).toHaveLength(1));
});

it('the call shows the composer\'s own agent picker: same markup, same options, and a choice made in the call is what the composer shows after it', async () => {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const accounts = [...base.accounts, { id: 'cl', name: 'Studio', provider: 'claude', color: '#d99573' }];
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, accounts, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: null, status: 'idle' };
    if (command === 'commander_proposals') return [];
    if (command === 'account_models') return [{ model: 'gpt-x', displayName: 'GPT X', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
    return null;
  });
  render(<DesktopApp />);
  await openThreadFromHome('Thread X');
  const composer = (await screen.findByRole('textbox', { name: 'Message agent' })).closest('form') ?? document.body;
  const clean = (html: string) => html.replace(/(id|for|aria-[a-z]+by|aria-controls)="[^"]*"/g, '');
  const surface = async (root: HTMLElement) => {
    const trigger = within(root).getByRole('button', { name: 'Assistant and difficulty' }), label = trigger.textContent;
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog');
    const customButton = await within(dialog).findByRole('button', { name: /^Custom/ }), levels = clean(dialog.innerHTML);
    fireEvent.click(customButton);
    await within(dialog).findByRole('button', { name: 'GPT X' });
    const models = clean(dialog.innerHTML);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    return { label, levels, models };
  };
  const before = await surface(composer as HTMLElement);
  fireEvent.click(screen.getByRole('button', { name: 'Start voice call' }));
  const controls = await screen.findByRole('region', { name: /^Call with / });
  expect(await surface(controls)).toEqual(before);

  fireEvent.click(within(controls).getByRole('button', { name: 'Assistant and difficulty' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Smart' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Done' }));
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await screen.findByRole('textbox', { name: 'Message agent' });
  expect(screen.getAllByRole('button', { name: 'Assistant and difficulty' }).some(button => button.textContent?.includes('Smart'))).toBe(true);
});
