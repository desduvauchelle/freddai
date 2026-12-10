import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
const push = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>(), changed(revision = 1) { push.handlers.get('host://changed')?.({ payload: { revision } }); } }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (event: string, handler: (e: { payload: unknown }) => void) => { push.handlers.set(event, handler); return () => push.handlers.delete(event); } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }, { id: 'cl', name: 'Claude', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'mc', name: 'Master Chief', path: '/mc', color: '#777', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [],
};
const chiefState = { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: null, model: null }, thread_id: null, status: 'idle' };
const COMMANDER_KEY = 'freddai.commander-agent-selection';

function setup(stored?: object) {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); resetDrafts();
  if (stored) localStorage.setItem(COMMANDER_KEY, JSON.stringify(stored));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx', new_thread_policy: 'last_selected', last_selected: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return chiefState;
    if (command === 'commander_proposals') return [];
    if (command === 'launch') return new Promise<string>(() => {});
    return null;
  });
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const launches = () => bridge.invoke.mock.calls.filter(c => c[0] === 'launch').map(c => c[1] as { project: string; account: string; options: { model: string | null } });
async function startThread(open: () => void | Promise<void>, expected: number) {
  await open();
  fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Hello' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(launches()).toHaveLength(expected));
  return launches()[expected - 1];
}
const openChief = async () => { fireEvent.click((await screen.findAllByRole('button', { name: 'Open Master Chief' }))[0]); };
const openOrdinary = async () => { fireEvent.click(await screen.findByRole('button', { name: 'New task in Unit project' })); };

it('a new Master Chief thread opens with its stored agent and model, not the shared last-used', async () => {
  setup({ account: 'cl', model: 'opus', effort: 'high' });
  render(<DesktopApp />);
  const launch = await startThread(openChief, 1);
  expect(launch).toMatchObject({ project: 'mc', account: 'cl', options: { model: 'opus' } });
});

it('starting a Master Chief thread writes only the commander store, never the shared stores or last_selected', async () => {
  setup({ account: 'cl', model: 'opus', effort: 'high' });
  render(<DesktopApp />);
  await startThread(openChief, 1);
  expect(JSON.parse(localStorage.getItem('freddai.home-agent-selections') ?? '{}')).toEqual({});
  expect(JSON.parse(localStorage.getItem(COMMANDER_KEY)!)).toMatchObject({ account: 'cl', model: 'opus', effort: 'high' });
  const saves = bridge.invoke.mock.calls.filter(c => c[0] === 'save_preferences' && 'last_selected' in (c[1] as { patch: object }).patch);
  expect(saves).toEqual([]);
});

it('an ordinary new thread still uses the shared last-used after a Master Chief pick', async () => {
  setup({ account: 'cl', model: 'opus', effort: 'high' });
  render(<DesktopApp />);
  await startThread(openChief, 1);
  const ordinary = await startThread(openOrdinary, 2);
  expect(ordinary).toMatchObject({ project: 'p', account: 'cx', options: { model: null } });
  expect(JSON.parse(localStorage.getItem(COMMANDER_KEY)!).account).toBe('cl');
});

it('reopening Master Chief from the Dashboard with its thread already selected keeps the transcript in the snapshot scope', async () => {
  setup();
  const thread = { id: 'chief-thread', project: 'mc', account: 'cl', title: 'Chief chat', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Hello chief' }] };
  bridge.invoke.mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, sessions: [thread], preferences: { ...base.preferences, last: 'cx', new_thread_policy: 'last_selected', last_selected: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { ...chiefState, thread_id: 'chief-thread' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  const scopes = () => bridge.invoke.mock.calls.filter(c => c[0] === 'snapshot_since').map(c => (c[1] as { openThreads: string[] }).openThreads);
  render(<DesktopApp />);
  await openChief();
  await screen.findByRole('region', { name: 'Master Chief' });
  // Back to the Dashboard: the commander thread stays `selected`, so only the Master Chief view can scope it in.
  fireEvent.click((await screen.findAllByRole('button', { name: 'Dashboard' }))[0]);
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull());
  bridge.invoke.mockClear();
  await openChief();
  await screen.findByRole('region', { name: 'Master Chief' });
  push.changed(); // a pushed change, as the host would send
  await waitFor(() => expect(scopes().some(s => s.includes('chief-thread'))).toBe(true));
});

const withUsage = { context_tokens: 600, context_window: 1000, input_tokens: 600, cached_input_tokens: null };
const usageSnapshot = (sessions: object[]) => bridge.invoke.mockImplementation(async (command: string) => {
  if (command === 'snapshot_since') return { ...base, sessions, preferences: { ...base.preferences, last: 'cx', new_thread_policy: 'last_selected', last_selected: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
  if (command === 'commander_state') return { ...chiefState, thread_id: 'chief-usage' };
  if (command === 'commander_proposals') return [];
  return null;
});
const usageThread = (id: string, project: string) => ({
  id, project, account: 'cx', title: `${id} chat`, status: 'done', updated: 10, provider_id: `${id}-provider`, pending: null, error: null,
  messages: [{ id: 'm', role: 'assistant', text: `Visible history of ${id}` }], usage: withUsage,
});

it('Master Chief never shows the context usage indicator or the Compact context button, even with usage data', async () => {
  setup();
  usageSnapshot([usageThread('chief-usage', 'mc')]);
  render(<DesktopApp />);
  await openChief();
  await screen.findByText('Visible history of chief-usage');
  expect(screen.queryByLabelText(/Context 40% left/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Compact context' })).toBeNull();
});

it('a normal thread with the same usage data still shows the indicator and the Compact context button', async () => {
  setup();
  usageSnapshot([usageThread('ordinary-usage', 'p')]);
  render(<DesktopApp />);
  fireEvent.click((await within(screen.getByLabelText('Thread list')).findByText('ordinary-usage chat')).closest('.task-row') as HTMLElement);
  await screen.findByText('Visible history of ordinary-usage');
  expect(await screen.findByLabelText(/Context 40% left/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Compact context' })).toBeTruthy();
});

it('a level picked inside an ordinary thread becomes the model the next new thread starts with', async () => {
  setup({ account: 'cl', model: 'opus', effort: 'high' });
  const thread = { id: 'ordinary', project: 'p', account: 'cx', title: 'Ordinary chat', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Hi' }] };
  const impl = bridge.invoke.getMockImplementation()!;
  bridge.invoke.mockImplementation(async (command: string, args?: unknown) => command === 'snapshot_since'
    ? { ...base, sessions: [thread], preferences: { ...base.preferences, last: 'cx', new_thread_policy: 'last_selected', last_selected: 'cx' }, revision: 1, hostId: 'unit-host', full: true }
    : impl(command, args));
  render(<DesktopApp />);
  fireEvent.click((await within(screen.getByLabelText('Thread list')).findByText('Ordinary chat')).closest('.task-row') as HTMLElement);
  fireEvent.click(await screen.findByRole('button', { name: 'Assistant and difficulty' }));
  const dialog = await screen.findByRole('dialog');
  const assistant = within(dialog).queryByRole('button', { name: /Codex/ });
  if (assistant) fireEvent.click(assistant);
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Smart' }));
  await waitFor(() => expect(JSON.parse(localStorage.getItem('freddai.home-agent-selections') ?? '{}').cx?.model).toBe('freddai-level:smart'));
  expect(JSON.parse(localStorage.getItem(COMMANDER_KEY)!)).toMatchObject({ account: 'cl', model: 'opus' });
});
