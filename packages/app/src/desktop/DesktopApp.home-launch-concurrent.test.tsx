import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
// Card mics dictate "Dictated <label>"; the composer mic (target) is not rendered.
vi.mock('./VoiceControls', () => ({
  MicButton: ({ label, target, onText }: { label?: string; target?: boolean; onText: (text: string, button: HTMLElement) => void }) =>
    target ? null : <button aria-label={label ?? 'Dictate'} onClick={e => onText('Dictated ' + (label ?? 'card'), e.currentTarget)} />,
  VoiceNotice: () => null, useHoldToTalk: () => {},
}));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const project = (id: string, name: string) => ({ id, name, path: `/${id}`, color: '#777', policy: 'fixed' as const, account: 'unit-agent', last: null });
const snapshot: Database = {
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [project('a', 'Alpha project'), project('b', 'Beta project')],
  sessions: [],
};
let launches: { args: Record<string, unknown>; resolve: (id: string) => void; reject: (error: Error) => void }[] = [];
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); resetDrafts(); launches = [];
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'launch') return new Promise<string>((resolve, reject) => { launches.push({ args, resolve, reject }); });
    return null;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const launchCalls = () => bridge.invoke.mock.calls.filter(([command]) => command === 'launch');

it('dictates on card B while card A is still launching, with no error on either card', async () => {
  render(<DesktopApp />);
  const home = await screen.findByRole('region', { name: 'Home' });
  const cardA = await within(home).findByRole('article', { name: 'Project Alpha project' });
  const cardB = await within(home).findByRole('article', { name: 'Project Beta project' });
  fireEvent.click(within(cardA).getByRole('button', { name: 'Dictate' }));
  await waitFor(() => expect(launchCalls()).toHaveLength(1));
  const plusB = within(cardB).getByRole('button', { name: 'New thread in Beta project' }) as HTMLButtonElement;
  expect(plusB.disabled).toBe(false);
  expect((within(cardA).getByRole('button', { name: 'New thread in Alpha project' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(within(cardB).getByRole('button', { name: 'Dictate' }));
  await waitFor(() => expect(launchCalls()).toHaveLength(2));
  expect(launchCalls().map(([, args]) => (args as { project: string }).project)).toEqual(['a', 'b']);
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { launches[0].resolve('thread-a'); launches[1].resolve('thread-b'); });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a failed launch on card B surfaces on B only while A keeps going', async () => {
  render(<DesktopApp />);
  const home = await screen.findByRole('region', { name: 'Home' });
  const cardA = await within(home).findByRole('article', { name: 'Project Alpha project' });
  const cardB = await within(home).findByRole('article', { name: 'Project Beta project' });
  fireEvent.click(within(cardA).getByRole('button', { name: 'Dictate' }));
  fireEvent.click(within(cardB).getByRole('button', { name: 'Dictate' }));
  await waitFor(() => expect(launchCalls()).toHaveLength(2));
  await act(async () => { launches[1].reject(new Error('host refused B')); });
  await act(async () => { launches[0].resolve('thread-a'); });
  expect(within(cardB).getByRole('alert').textContent).toContain('host refused B');
  expect(within(cardA).queryByRole('alert')).toBeNull();
});

it('starts a second composer thread for project B while project A is still launching', async () => {
  render(<DesktopApp />);
  const home = await screen.findByRole('region', { name: 'Home' });
  fireEvent.click(within(await within(home).findByRole('article', { name: 'Project Alpha project' })).getByRole('button', { name: 'New thread in Alpha project' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'First task' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(launchCalls()).toHaveLength(1));
  expect((screen.getByRole('textbox', { name: 'Task prompt' }) as HTMLTextAreaElement).disabled).toBe(true);
  // The new-thread sheet is modal; the sidebar plus for B opens a fresh composer even though A has not been acknowledged.
  fireEvent.click(screen.getByRole('button', { name: 'New task in Beta project', hidden: true }));
  const prompt = await screen.findByRole('textbox', { name: 'Task prompt' });
  await waitFor(() => expect((screen.getByRole('textbox', { name: 'Task prompt' }) as HTMLTextAreaElement).disabled).toBe(false));
  fireEvent.change(prompt, { target: { value: 'Second task' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(launchCalls()).toHaveLength(2));
  expect(launchCalls().map(([, args]) => (args as { project: string; prompt: string }).prompt)).toEqual(['First task', 'Second task']);
  await act(async () => { launches[0].resolve('thread-a'); launches[1].resolve('thread-b'); });
  expect(screen.queryByRole('alert')).toBeNull();
});
