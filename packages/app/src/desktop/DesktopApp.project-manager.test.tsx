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

const thread = (id: string, project: string, title: string, extra: object = {}) => ({ id, project, account: 'cx', title, status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [], ...extra });
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }] as Database['accounts'],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'q', name: 'Other project', path: '/other', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'mgr-p', name: 'Unit project manager', path: '/unit', color: '#777', policy: 'inherit', account: null, last: null, kind: 'manager', manages: 'p' },
  ] as Database['projects'],
  sessions: [
    thread('t1', 'p', 'Ordinary thread'),
    thread('mt', 'mgr-p', 'Manager conversation'),
    thread('mt2', 'mgr-p', 'Manager side chat'),
  ] as Database['sessions'],
};
const managerState = { project: { id: 'mgr-p', name: 'Unit project manager', path: '/unit', objective: null, account: null, model: null }, thread_id: null, manages: 'p', status: { needs_you: 0, running: 0 } };

function setup(managerExists: boolean) {
  localStorage.clear(); localStorage.setItem('freddai.office.version.v1', 'v1'); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  let ensured = managerExists;
  bridge.invoke.mockReset().mockImplementation(async (command: string, args?: { project?: string }) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx', new_thread_policy: 'last_selected', last_selected: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return args?.project === 'p' && ensured ? managerState : null;
    if (command === 'manager_ensure') { ensured = true; return managerState; }
    if (command === 'commander_proposals' || command === 'commander_todos' || command === 'commander_activity') return [];
    if (command === 'launch') return new Promise<string>(() => {});
    return null;
  });
}
/** Studio cards have no Manager button: it is reached from a project's room in the Virtual Office (classic SVG office here, the default campus is a canvas). */
async function clickManager() {
  fireEvent.click((await screen.findAllByRole('button', { name: 'Give an order to Unit project' }))[0]);
  fireEvent.click(await screen.findByRole('button', { name: 'Manager for Unit project' }));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('manager projects and their conversation threads never appear as ordinary projects or threads', async () => {
  setup(true);
  render(<DesktopApp />);
  await screen.findByRole('article', { name: 'Project Unit project', hidden: true });
  expect(await screen.findAllByText('Ordinary thread')).not.toHaveLength(0);
  expect(screen.queryByText('Unit project manager')).toBeNull();
  expect(screen.queryByText('Manager conversation')).toBeNull();
  expect(screen.queryByText('Manager side chat')).toBeNull();
  expect(screen.queryByRole('button', { name: /Manager for Unit project manager/ })).toBeNull();
});

it('the Manager button opens the project manager without creating it', async () => {
  setup(false);
  render(<DesktopApp />);
  await clickManager();
  await screen.findByRole('region', { name: 'Unit project manager' });
  expect(await screen.findByLabelText("Message Unit project's manager")).toBeTruthy();
  expect(bridge.invoke.mock.calls.some(c => c[0] === 'manager_ensure')).toBe(false);
  expect(bridge.invoke.mock.calls.some(c => c[0] === 'commander_state' && (c[1] as { project?: string })?.project === 'p')).toBe(true);
});

it('the first message creates the manager, then launches a normal thread in the manager project', async () => {
  setup(false);
  render(<DesktopApp />);
  await clickManager();
  const box = await screen.findByLabelText("Message Unit project's manager");
  fireEvent.change(box, { target: { value: 'Keep an eye on releases' } });
  fireEvent.click(within(box.closest('form')!).getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(bridge.invoke.mock.calls.some(c => c[0] === 'launch')).toBe(true));
  const names = bridge.invoke.mock.calls.map(c => c[0]);
  expect(names.indexOf('manager_ensure')).toBeGreaterThan(-1);
  expect(names.indexOf('manager_ensure')).toBeLessThan(names.indexOf('launch'));
  const launch = bridge.invoke.mock.calls.find(c => c[0] === 'launch')![1] as { project: string; prompt: string; existing: string | null };
  expect(launch).toMatchObject({ project: 'mgr-p', prompt: 'Keep an eye on releases', existing: null });
});

it('a failing manager_ensure is shown to the user and never launches', async () => {
  setup(false);
  const impl = bridge.invoke.getMockImplementation()!;
  bridge.invoke.mockImplementation(async (command: string, args?: unknown) => { if (command === 'manager_ensure') throw new Error('boom: no manager'); return impl(command, args as never); });
  render(<DesktopApp />);
  await clickManager();
  const box = await screen.findByLabelText("Message Unit project's manager");
  fireEvent.change(box, { target: { value: 'Hello' } });
  fireEvent.click(within(box.closest('form')!).getByRole('button', { name: 'Start thread' }));
  expect(await screen.findByText(/Couldn't start the project manager: boom: no manager/)).toBeTruthy();
  expect(bridge.invoke.mock.calls.some(c => c[0] === 'launch')).toBe(false);
});

it('clicking a thread in the Manager view opens the side panel and keeps the manager view mounted', async () => {
  setup(true);
  render(<DesktopApp />);
  await clickManager();
  const manager = await screen.findByRole('region', { name: 'Unit project manager' });
  const tools = within(manager).queryByRole('tab', { name: 'Threads' }) ?? (await within(manager).findByRole('button', { name: /tools/i }));
  fireEvent.click(tools);
  fireEvent.click(await within(manager).findByRole('tab', { name: 'Threads' }));
  fireEvent.click(await within(manager).findByRole('button', { name: 'Ordinary thread' }));
  await waitFor(() => expect(document.querySelector('[data-testid="thread-sheet"]')).toBeTruthy());
  expect(screen.getByRole('region', { name: 'Unit project manager', hidden: true })).toBeTruthy();
});
