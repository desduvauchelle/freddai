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

const mk = (id: string, title: string, text: string) => ({ id, project: 'p', account: 'cx', title, status: 'done', updated: 100, provider_id: `prov-${id}`, pending: null, error: null, messages: [{ id: `m-${id}`, role: 'assistant', text }] });
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' }] as Database['projects'],
  sessions: [mk('tx', 'Thread X', 'Reply in X'), mk('ty', 'Thread Y', 'Reply in Y')] as unknown as Database['sessions'],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('starting a call from the phone button in thread X replaces only X\'s composer with the call controls; other threads keep their composer; End call restores it', async () => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: null, status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
  const list = await screen.findByLabelText('Thread list');
  fireEvent.click(await within(list).findByText('Thread X'));
  const composerX = await screen.findByRole('textbox', { name: 'Message agent' });
  expect(composerX).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Start voice call' }));

  const controls = await screen.findByRole('region', { name: /^Call with / });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: 'Pause listening' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Message agent' })).toBeNull();
  expect(screen.getByText('Reply in X')).toBeTruthy();

  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: /^Call with / })).toBeNull());
  expect(await screen.findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
});

it('a thread that does not own the call shows its normal composer (leaving the owning thread ends the call)', async () => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: null, status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
  fireEvent.click(await within(await screen.findByLabelText('Thread list')).findByText('Thread X'));
  await screen.findByRole('textbox', { name: 'Message agent' });
  fireEvent.click(screen.getByRole('button', { name: 'Start voice call' }));
  await screen.findByRole('region', { name: /^Call with / });
  fireEvent.click(within(screen.getByLabelText('Thread list')).getByText('Thread Y'));
  expect(await screen.findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
  expect(screen.getByText('Reply in Y')).toBeTruthy();
  expect(screen.queryByRole('region', { name: /^Call with / })).toBeNull();
});
