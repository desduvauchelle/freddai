import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { openThreadFromHome } from './home-test-helpers';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: ({ className }: { className?: string }) => <button type="button" aria-label="Dictate" className={className}/>, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./voice', async importOriginal => ({ ...(await importOriginal<typeof import('./voice')>()), useVoice: () => ({ phase: 'idle', status: { ready: true, shortcut: 'None' } }) }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' }] as Database['projects'],
  sessions: [{ id: 'tx', project: 'p', account: 'cx', title: 'Thread X', status: 'done', updated: 100, provider_id: 'prov-tx', pending: null, error: null, messages: [{ id: 'm1', role: 'assistant', text: 'Reply in X' }] }] as unknown as Database['sessions'],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('thread composer: mic when empty, send once text is typed; calls live in the header, not the composer', async () => {
  localStorage.clear(); resetDrafts();
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel'); // Show and tell is macOS-only (canShowAndTell)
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
  const box = await screen.findByRole('textbox', { name: 'Message agent' });
  const composer = box.closest('form') as HTMLElement;
  expect(within(composer).getByRole('button', { name: 'Dictate' })).toBeTruthy();
  expect(within(composer).queryByRole('button', { name: /send message|queue message/i })).toBeNull();
  expect(within(composer).queryByRole('button', { name: 'Start voice call' })).toBeNull();
  expect(within(composer).queryByRole('button', { name: 'Show and tell' })).toBeNull();
  expect(within(composer).queryByRole('button', { name: 'Separate worktree' })).toBeNull();
  const header = screen.getByRole('heading', { level: 1 }).closest('.pane-title') as HTMLElement;
  expect(within(header).getByRole('button', { name: 'Start voice call' })).toBeTruthy();
  expect(within(header).getByRole('button', { name: 'Show and tell' })).toBeTruthy();
  fireEvent.change(box, { target: { value: 'hello' } });
  expect(within(composer).queryByRole('button', { name: 'Dictate' })).toBeNull();
  expect((within(composer).getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.change(box, { target: { value: '   ' } });
  expect(within(composer).getByRole('button', { name: 'Dictate' })).toBeTruthy();
});
