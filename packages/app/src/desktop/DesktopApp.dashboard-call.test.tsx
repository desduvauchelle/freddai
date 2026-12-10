import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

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

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('a dashboard call opens the Master Chief thread and swaps only its composer for the call controls; End call restores it', async () => {
  localStorage.clear(); resetDrafts(); localStorage.setItem('freddai.home.layout', 'classic');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
  // On the Dashboard: no Master Chief thread is open yet.
  const call = await screen.findByRole('button', { name: 'Call Master Chief' });
  expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull();
  fireEvent.click(call);

  const chief = await screen.findByRole('region', { name: 'Master Chief' });
  // Composer replaced by the call controls, inside the thread.
  const controls = await within(chief).findByRole('region', { name: 'Call with Master Chief' });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: 'Pause listening' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeTruthy();
  expect(within(chief).queryByRole('textbox', { name: 'Message agent' })).toBeNull();
  // The thread itself stays: transcript, and the sidebar / header around it.
  expect(within(chief).getByText('Streaming reply text')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Dashboard' }).length).toBeGreaterThan(0);
  expect(screen.getAllByRole('button', { name: 'Open Master Chief' }).length).toBeGreaterThan(0);

  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(within(chief).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull());
  expect(await within(chief).findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
  expect(within(chief).getByText('Streaming reply text')).toBeTruthy();
});

function setup() {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView ??= () => {};
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
}
const sideChat = () => document.querySelector('[data-studio-chief-thread]') as HTMLElement;
async function expectCallInSideChat() {
  const controls = await within(sideChat()).findByRole('region', { name: 'Call with Master Chief' });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeTruthy();
  expect(within(sideChat()).queryByRole('textbox', { name: 'Message agent' })).toBeNull();
  // Still on the dashboard: the side chat is mounted and no full Master Chief page took over.
  expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull();
  return controls;
}

it('the side chat phone button starts the call inside the side chat without leaving the dashboard', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  const controls = await expectCallInSideChat();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  expect(await within(sideChat()).findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
});

it('the top-right call button with the new dashboard showing starts the call in the side chat', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await screen.findByRole('button', { name: 'Call Master Chief' }));
  const controls = await expectCallInSideChat();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(within(sideChat()).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull());
});

it('the top-right call button from another page opens the Master Chief thread and starts the call there', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  // Leave the dashboard for another thread page.
  fireEvent.click((await screen.findAllByText('Other chat'))[0]);
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByText('Other thread text')).toBeTruthy();
  expect(document.querySelector('[data-studio-chief-thread]')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Call Master Chief' }));
  const chief = await screen.findByRole('region', { name: 'Master Chief' });
  const controls = await within(chief).findByRole('region', { name: 'Call with Master Chief' });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(within(chief).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull());
});
