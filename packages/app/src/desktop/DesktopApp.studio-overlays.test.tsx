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

const chiefThread = { id: 'chief-thread', project: 'mc', account: 'cx', title: 'Chief chat', status: 'done', updated: 10, provider_id: 'p1', pending: null, error: null, messages: [{ id: 'm', role: 'assistant', text: 'Streaming reply text' }] };
const otherThread = { id: 'other-thread', project: 'p', account: 'cx', title: 'Other chat', status: 'done', updated: 9, provider_id: 'p2', pending: null, error: null, messages: [{ id: 'o', role: 'assistant', text: 'Other thread text' }] };
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, color: '#777', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [chiefThread, otherThread] as unknown as Database['sessions'],
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup() {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView ??= () => {};
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: { needs_you: 0, running: 0, done_today: 0 } };
    if (command === 'commander_proposals') return [];
    if (command === 'commander_todos') return [];
    return null;
  });
  render(<DesktopApp />);
}
const home = () => screen.getByRole('region', { name: 'Home', hidden: true });
const header = () => document.querySelector('header.app-titlebar') as HTMLElement;

it('Studio: a dashboard thread row opens the thread sheet and the dashboard stays mounted', async () => {
  setup();
  fireEvent.click((await screen.findAllByText('Other chat'))[0]);
  expect(await screen.findByRole('button', { name: 'Thread actions' })).toBeTruthy();
  expect(home()).toBeTruthy();
});

it('Studio: the titlebar Master Chief button opens its work sheet over the dashboard instead of navigating', async () => {
  setup();
  await screen.findAllByText('Other chat');
  fireEvent.click(await within(header()).findByRole('button', { name: 'Open Master Chief' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('tab', { name: /Needs you/ }).getAttribute('aria-selected')).toBe('true');
  expect(home()).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull();
});

it('Studio: the titlebar Needs-you bell opens the Needs you tab over the dashboard', async () => {
  setup();
  await screen.findAllByText('Other chat');
  fireEvent.click(await within(header()).findByRole('button', { name: /nothing needs you|need you/ }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('tab', { name: /Needs you/ }).getAttribute('aria-selected')).toBe('true');
  expect(home()).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull();
});

it('Studio: from Settings the bell keeps its old behaviour and opens the Master Chief page', async () => {
  setup();
  await screen.findAllByText('Other chat');
  fireEvent.click(within(header()).getByRole('button', { name: 'Settings' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  fireEvent.click(await within(header()).findByRole('button', { name: /nothing needs you|need you/ }));
  expect(await screen.findByRole('region', { name: 'Master Chief' })).toBeTruthy();
});
