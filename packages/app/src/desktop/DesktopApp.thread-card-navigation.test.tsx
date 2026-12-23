import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from '@freddai/ui/components/sonner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { homeThreadButton } from './home-test-helpers';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), events: {} as Record<string, (event: { payload: unknown }) => void> }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { bridge.events[name] = handler; return () => { delete bridge.events[name]; }; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

// A real "Project task" card: the origin transcript holds a freddai_start_task call + result (Claude shape), parsed by conversation/startTask.ts.
const startTask = (target: string, project: string) => [
  { id: 'tu', role: 'tool', text: JSON.stringify({ type: 'tool_use', id: 't1', name: 'mcp__freddai__freddai_start_task', input: { prompt: 'x' } }) },
  { id: 'tr', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: JSON.stringify({ thread: target, project, title: 'Linked task' }) }] }) },
];
const session = (id: string, project: string, title: string, messages: { id: string; role: string; text: string }[]) =>
  ({ id, project, account: 'unit-agent', title, status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages }) as Database['sessions'][number];
const withLinked: Database = {
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p1', name: 'Origin project', path: '/one', color: '#777', policy: 'fixed', account: 'unit-agent', last: null },
    { id: 'p2', name: 'Other project', path: '/two', color: '#777', policy: 'fixed', account: 'unit-agent', last: null },
  ],
  sessions: [
    session('origin', 'p1', 'Origin conversation', [{ id: 'm', role: 'user', text: 'Origin transcript text' }, ...startTask('linked', 'p2')]),
    session('linked', 'p2', 'Linked conversation', [{ id: 'm', role: 'user', text: 'Linked transcript text' }]),
  ],
};
let snapshot: Database;
let gate: Promise<void> | null;
beforeEach(() => {
  toast.dismiss(); snapshot = withLinked; gate = null;
  localStorage.clear(); resetDrafts();
  window.history.replaceState(null, '', '/');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') { if (gate) await gate; return { ...snapshot, revision: 1, hostId: 'unit-host', full: true }; }
    if (command === 'launch') return new Promise<string>(() => {});
    return null;
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); window.history.replaceState(null, '', '/'); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const card = () => screen.findByRole('button', { name: /^Open thread:/ });
const sheetEl = () => document.querySelector<HTMLElement>('[data-testid="thread-sheet"]');
const closeSheet = async () => {
  fireEvent.click(within(sheetEl()!).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(sheetEl()).toBeNull());
};

it('thread window: a Project task card opens the other-project thread in a sheet over the window, without Open as page', async () => {
  window.history.replaceState(null, '', '/?thread=origin');
  render(<DesktopApp />);
  fireEvent.click(await card());
  await waitFor(() => expect(sheetEl()?.getAttribute('data-thread-id')).toBe('linked'));
  expect(within(sheetEl()!).getByText('Linked transcript text')).toBeTruthy();
  expect(snapshot.sessions.find(t => t.id === 'linked')!.project).not.toBe(snapshot.sessions.find(t => t.id === 'origin')!.project);
  // The window's own conversation stays mounted under the sheet.
  expect(screen.getAllByText('Origin transcript text').length).toBe(1);
  fireEvent.keyDown(within(sheetEl()!).getByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  expect(await screen.findByRole('menuitem', { name: 'Open in new window' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Open as page' })).toBeNull();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await closeSheet();
  expect(screen.getByText('Origin transcript text')).toBeTruthy();
  expect(screen.queryByText('Linked transcript text')).toBeNull();
});

it('main window: a card in the page conversation opens the sheet, the page stays selected and closing returns to it', async () => {
  render(<DesktopApp />);
  fireEvent.click(await homeThreadButton('Origin conversation'));
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(sheetEl()).toBeNull());
  fireEvent.click(await card());
  await waitFor(() => expect(sheetEl()?.getAttribute('data-thread-id')).toBe('linked'));
  expect(screen.getAllByText('Origin transcript text').length).toBe(1);
  expect(screen.queryByRole('region', { name: 'Home' })).toBeNull();
  await closeSheet();
  expect(screen.getByText('Origin transcript text')).toBeTruthy();
});

it('main window: a card inside the sheet swaps it to the linked thread and Back returns to the origin', async () => {
  render(<DesktopApp />);
  fireEvent.click(await homeThreadButton('Origin conversation'));
  await waitFor(() => expect(sheetEl()?.getAttribute('data-thread-id')).toBe('origin'));
  expect(within(sheetEl()!).queryByRole('button', { name: /^Back to/ })).toBeNull();
  fireEvent.click(await within(sheetEl()!).findByRole('button', { name: /^Open thread:/ }));
  await waitFor(() => expect(sheetEl()?.getAttribute('data-thread-id')).toBe('linked'));
  const back = await within(sheetEl()!).findByRole('button', { name: 'Back to Origin conversation' });
  expect(back.getAttribute('title')).toBe('Back to Origin conversation');
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBeTruthy();
  fireEvent.click(back);
  await waitFor(() => expect(sheetEl()?.getAttribute('data-thread-id')).toBe('origin'));
  expect(within(sheetEl()!).getByText('Origin transcript text')).toBeTruthy();
  expect(within(sheetEl()!).queryByRole('button', { name: /^Back to/ })).toBeNull();
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBeTruthy();
});

const ghost: Database = { ...withLinked, sessions: [session('origin', 'p1', 'Origin conversation', [{ id: 'm', role: 'user', text: 'Origin transcript text' }, ...startTask('ghost', 'p2')])] };

it('a card for a thread missing from the snapshot logs, shows an error and closes after 4 seconds', async () => {
  snapshot = ghost;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.replaceState(null, '', '/?thread=origin');
  render(<DesktopApp />);
  const button = await card();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(button);
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(screen.queryByText('Could not open that thread: it is not available here.')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  expect(await screen.findByText('Could not open that thread: it is not available here.')).toBeTruthy();
  expect(sheetEl()).toBeNull();
  expect(errors.mock.calls.some(([line]) => typeof line === 'string' && line.includes('"event":"desktop.thread_sheet_unavailable"') && line.includes('"thread":"ghost"') && line.includes('"window":"origin"'))).toBe(true);
});

it('a thread that arrives in a later snapshot before 4 seconds opens the sheet with no error', async () => {
  snapshot = ghost;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.replaceState(null, '', '/?thread=origin');
  render(<DesktopApp />);
  const button = await card();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  fireEvent.click(button);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(sheetEl()).toBeNull();
  snapshot = { ...ghost, sessions: [...ghost.sessions, session('ghost', 'p2', 'Late thread', [{ id: 'm', role: 'user', text: 'Late transcript text' }])] };
  gate = null; release();
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  await waitFor(() => expect(sheetEl()?.getAttribute('data-thread-id')).toBe('ghost'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(sheetEl()?.getAttribute('data-thread-id')).toBe('ghost');
  expect(screen.queryByText('Could not open that thread: it is not available here.')).toBeNull();
  expect(errors.mock.calls.some(([line]) => typeof line === 'string' && line.includes('thread_sheet_unavailable'))).toBe(false);
});
