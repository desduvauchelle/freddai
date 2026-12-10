import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), events: {} as Record<string, (event: { payload: unknown }) => void> }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { bridge.events[name] = handler; return () => { delete bridge.events[name]; }; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

// In-memory bridge only: never invokes a host, signs in or starts a provider turn.
let snapshot: Database;
const baseSnapshot: Database = {
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'fixed', account: 'unit-agent', last: null }],
  sessions: [{ id: 'old', project: 'p', account: 'unit-agent', title: 'Existing conversation', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Original conversation message' }] }],
};
beforeEach(() => {
  snapshot = baseSnapshot;
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); resetDrafts();
  window.history.replaceState(null, '', '/');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'launch') return new Promise<string>(() => {});
    return null;
  });
});
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); vi.unstubAllGlobals(); });

const sidebarRow = async () => (await within(screen.getByLabelText('Thread list')).findByText('Existing conversation')).closest('.task-row') as HTMLElement;
const sheet = () => screen.findByRole('dialog', { name: 'Thread' });

it('opens a sidebar thread in a right sheet while Home stays mounted underneath', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  expect(within(dialog).getByText('Original conversation message')).toBeTruthy();
  expect(dialog.getAttribute('data-testid')).toBe('thread-sheet');
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBeTruthy();
  expect((await sidebarRow()).getAttribute('aria-current')).toBe('true');
});

it('closes on Escape and leaves the page untouched', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(await screen.findByRole('region', { name: 'Home' })).toBeTruthy();
});

it('closes from the header close button', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  const close = within(await sheet()).getByRole('button', { name: 'Close' });
  expect(close.closest('.conversation-header-actions')?.querySelector('button:last-of-type')).toBe(close);
  fireEvent.click(close);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByRole('region', { name: 'Home' })).toBeTruthy();
});

it('"Open as page" closes the sheet and shows the conversation in the main pane', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.queryByRole('region', { name: 'Home' })).toBeNull();
  expect(screen.getByText('Original conversation message')).toBeTruthy();
});

it('"Open in new window" opens the thread window and closes the sheet', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in new window' }));
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('open_thread_window', { session: 'old' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByRole('region', { name: 'Home' })).toBeTruthy();
});

it('opens a thread from a Home tile in the sheet', async () => {
  render(<DesktopApp />);
  const home = await screen.findByRole('region', { name: 'Home' });
  fireEvent.click((await within(home).findAllByText('Existing conversation'))[0]);
  await sheet();
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBeTruthy();
});

it('opens a global search thread result in the sheet', async () => {
  render(<DesktopApp />);
  await sidebarRow();
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const input = await screen.findByRole('combobox');
  fireEvent.change(input, { target: { value: 'Existing' } });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(document.querySelector('[data-testid="thread-sheet"]')).toBeTruthy());
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBeTruthy();
});

it('keeps navigating in place inside a ?thread= window', async () => {
  window.history.replaceState(null, '', '/?thread=old');
  render(<DesktopApp />);
  expect(await screen.findByText('Original conversation message')).toBeTruthy();
  expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Home' })).toBeNull();
});

it('thread window title bar drags via a backdrop, never via the chat name, and double-click renames', async () => {
  window.history.replaceState(null, '', '/?thread=old');
  render(<DesktopApp />);
  const name = await screen.findByRole('button', { name: 'Rename thread: Existing conversation' });
  const bar = document.querySelector('.pane-title-thread') as HTMLElement;
  const backdrop = bar.querySelector(':scope > .pane-title-drag') as HTMLElement;
  // The backdrop carries data-tauri-drag-region; native_drag.rs handles the mouseDown natively (set_drag_regions).
  expect(backdrop).toBeTruthy();
  expect(backdrop.hasAttribute('data-tauri-drag-region')).toBe(true);
  expect(bar.querySelectorAll('[data-tauri-drag-region]').length).toBe(1);
  expect(name.hasAttribute('data-tauri-drag-region')).toBe(false);
  expect(bar.hasAttribute('data-tauri-drag-region')).toBe(false);
  fireEvent.doubleClick(name);
  expect(await screen.findByRole('textbox', { name: 'Thread name' })).toBeTruthy();
});

it('ignores pending launch placeholders', async () => {
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole('button', { name: 'New task in Unit project' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Never acknowledged' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('launch', expect.anything()));
  const pending = await screen.findAllByLabelText('Starting new thread');
  for (const row of pending) await act(async () => { fireEvent.click(row); });
  expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull();
});

it('keeps the New thread draft mounted under the sheet and returns to it on Escape', async () => {
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole('button', { name: 'New thread' }));
  await screen.findByRole('textbox', { name: 'Task prompt' });
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  const draft = () => [...document.querySelectorAll('.new-conversation')].filter(el => !dialog.contains(el));
  expect(draft().length).toBe(1);
  expect(document.querySelector('.workbench-panes')?.className).toContain('has-detail');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(document.querySelectorAll('.new-conversation').length).toBe(1);
  expect(screen.getByRole('textbox', { name: 'Task prompt' })).toBeTruthy();
});

it('closes on Escape while the sheet composer has focus', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  const composer = await waitFor(() => { const el = dialog.querySelector<HTMLTextAreaElement>('.chat-composer textarea'); expect(el).toBeTruthy(); return el!; });
  composer.focus();
  expect(document.activeElement).toBe(composer);
  fireEvent.keyDown(composer, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
});

it('launching from the New thread draft off the dashboard opens the sheet over the dashboard, not a blank layout', async () => {
  bridge.invoke.mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'launch') return 'old';
    return null;
  });
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole('button', { name: 'New thread' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Project' }));
  fireEvent.click(await screen.findByRole('option', { name: /^Unit project/ }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Launch me' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('launch', expect.anything()));
  await sheet();
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBeTruthy();
});

it('focuses the pane instead of stacking a sheet when the thread is already in a split pane', async () => {
  const other = { ...baseSnapshot.sessions[0], id: 'other', title: 'Second conversation', messages: [{ id: 'm2', role: 'user', text: 'Second message' }] };
  snapshot = { ...baseSnapshot, sessions: [...baseSnapshot.sessions, other] };
  localStorage.setItem('freddai.split', JSON.stringify({ split: true, right: 'old' }));
  render(<DesktopApp />);
  const row = async (title: string) => (await within(screen.getByLabelText('Thread list')).findByText(title)).closest('.task-row') as HTMLElement;
  fireEvent.click(await row('Second conversation'));
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByLabelText('Conversation, left pane').className).toContain('split-pane-focused');
  fireEvent.click(await row('Existing conversation'));
  await new Promise(r => setTimeout(r, 50));
  expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull();
  expect(screen.getByLabelText('Conversation, right pane').className).toContain('split-pane-focused');
});

it('Escape in the sheet does not deselect the page thread underneath', async () => {
  const other = { ...baseSnapshot.sessions[0], id: 'other', title: 'Second conversation', messages: [{ id: 'm2', role: 'user', text: 'Second message' }] };
  snapshot = { ...baseSnapshot, sessions: [...baseSnapshot.sessions, other] };
  render(<DesktopApp />);
  const row = async (title: string) => (await within(screen.getByLabelText('Thread list')).findByText(title)).closest('.task-row') as HTMLElement;
  fireEvent.click(await row('Existing conversation'));
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  fireEvent.click(await row('Second conversation'));
  fireEvent.keyDown(await sheet(), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByText('Original conversation message')).toBeTruthy();
});

it('keeps the page thread mounted under the sheet while another thread opens in it', async () => {
  const other = { ...baseSnapshot.sessions[0], id: 'other', title: 'Second conversation', messages: [{ id: 'm2', role: 'user', text: 'Second message' }] };
  snapshot = { ...baseSnapshot, sessions: [...baseSnapshot.sessions, other] };
  render(<DesktopApp />);
  const row = async (title: string) => (await within(screen.getByLabelText('Thread list')).findByText(title)).closest('.task-row') as HTMLElement;
  fireEvent.click(await row('Existing conversation'));
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  fireEvent.click(await row('Second conversation'));
  const dialog = await sheet();
  expect(within(dialog).getByText('Second message')).toBeTruthy();
  const page = screen.getByText('Original conversation message');
  expect(dialog.contains(page)).toBe(false);
  expect(document.querySelector('.workbench-panes')?.className).toContain('has-detail');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByText('Original conversation message')).toBeTruthy();
  expect(document.querySelector('.workbench-panes')?.className).toContain('has-detail');
});

it('switching the sheet to another thread keeps one dialog, shows the new thread, and still closes', async () => {
  const other = { ...baseSnapshot.sessions[0], id: 'other', title: 'Second conversation', messages: [{ id: 'm2', role: 'user', text: 'Second message' }] };
  snapshot = { ...baseSnapshot, sessions: [...baseSnapshot.sessions, other] };
  render(<DesktopApp />);
  const row = async (title: string) => (await within(screen.getByLabelText('Thread list')).findByText(title)).closest('.task-row') as HTMLElement;
  fireEvent.click(await row('Existing conversation'));
  const first = await sheet();
  expect(within(first).getByText('Original conversation message')).toBeTruthy();
  fireEvent.click(await row('Second conversation'));
  await waitFor(() => expect(document.querySelector('[data-testid="thread-sheet"]')?.getAttribute('data-thread-id')).toBe('other'));
  expect(screen.getAllByRole('dialog', { name: 'Thread' }).length).toBe(1);
  const dialog = await sheet();
  expect(within(dialog).getByText('Second message')).toBeTruthy();
  expect(within(dialog).queryByText('Original conversation message')).toBeNull();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
});

it('switching threads during the exit animation re-opens the sheet instead of closing it', async () => {
  const other = { ...baseSnapshot.sessions[0], id: 'other', title: 'Second conversation', messages: [{ id: 'm2', role: 'user', text: 'Second message' }] };
  snapshot = { ...baseSnapshot, sessions: [...baseSnapshot.sessions, other] };
  render(<DesktopApp />);
  const row = async (title: string) => (await within(screen.getByLabelText('Thread list')).findByText(title)).closest('.task-row') as HTMLElement;
  fireEvent.click(await row('Existing conversation'));
  fireEvent.click(within(await sheet()).getByRole('button', { name: 'Close' }));
  fireEvent.click(await row('Second conversation'));
  await new Promise(r => setTimeout(r, 400));
  expect(within(await sheet()).getByText('Second message')).toBeTruthy();
});


it.each(['Home', 'new draft', 'page thread'] as const)('attaches a native file drop only to the thread sheet over %s, even above sidebar bounds', async background => {
  bridge.invoke.mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'stage_attachments') return [{ id: 'drop-file', name: 'dropped.txt', bytes: 5, mime: 'text/plain', sha256: 'fixture' }];
    return null;
  });
  snapshot = { ...baseSnapshot, sessions: [...baseSnapshot.sessions, { ...baseSnapshot.sessions[0], id: 'other', title: 'Background conversation', messages: [] }] };
  render(<DesktopApp />);
  if (background === 'new draft') fireEvent.click(await screen.findByRole('button', { name: 'New thread' }));
  if (background === 'page thread') {
    fireEvent.click((await within(screen.getByLabelText('Thread list')).findByText('Background conversation')).closest('.task-row')!);
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  }
  const navigation = document.querySelector<HTMLElement>('.project-navigation')!;
  vi.spyOn(navigation, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 2000, top: 0, bottom: 2000 } as DOMRect);
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  await waitFor(() => expect(bridge.events['tauri://drag-drop']).toBeTruthy());
  await act(async () => { bridge.events['tauri://drag-drop']({ payload: { paths: ['/unit/dropped.txt'], position: { x: 700, y: 300 } } }); });
  expect(bridge.invoke).toHaveBeenCalledWith('stage_attachments', { paths: ['/unit/dropped.txt'] });
  expect(await within(dialog).findByText('dropped.txt')).toBeTruthy();
  expect(screen.getAllByText('dropped.txt')).toHaveLength(1);
  expect(bridge.invoke.mock.calls.filter(([command]) => command === 'stage_attachments')).toHaveLength(1);
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'import_project')).toBe(false);
});

it('stages a native file drop into a thread rendered inside the Home project sheet', async () => {
  bridge.invoke.mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'stage_attachments') return [{ id: 'drop-file', name: 'dropped.txt', bytes: 5, mime: 'text/plain', sha256: 'fixture' }];
    return null;
  });
  render(<DesktopApp />);
  const home = await screen.findByRole('region', { name: 'Home' });
  fireEvent.click((await within(home).findAllByText('Unit project'))[0]);
  const projectSheet = await waitFor(() => { const el = document.querySelector<HTMLElement>('[data-slot="sheet-content"][data-state="open"]'); expect(el).toBeTruthy(); return el!; });
  fireEvent.click(await within(projectSheet).findByText('Existing conversation'));
  await waitFor(() => expect(projectSheet.querySelector('textarea[data-thread-id="old"]')).toBeTruthy());
  expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull();
  await waitFor(() => expect(bridge.events['tauri://drag-drop']).toBeTruthy());
  await act(async () => { bridge.events['tauri://drag-drop']({ payload: { paths: ['/unit/dropped.txt'], position: { x: 700, y: 300 } } }); });
  expect(bridge.invoke).toHaveBeenCalledWith('stage_attachments', { paths: ['/unit/dropped.txt'] });
  expect(await within(projectSheet).findByText('dropped.txt')).toBeTruthy();
});

it('shows a notice and stages nothing when a file is dropped with no open conversation', async () => {
  render(<DesktopApp />);
  await screen.findByRole('region', { name: 'Home' });
  await waitFor(() => expect(bridge.events['tauri://drag-drop']).toBeTruthy());
  await act(async () => { bridge.events['tauri://drag-drop']({ payload: { paths: ['/unit/dropped.txt'], position: { x: 700, y: 300 } } }); });
  expect(await screen.findByText('Open a conversation first, then drop the file onto it.')).toBeTruthy();
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'stage_attachments')).toBe(false);
});

it('marks the open thread composer droppable while a native drag hovers and clears on leave', async () => {
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  await waitFor(() => expect(bridge.events['tauri://drag-enter']).toBeTruthy());
  const form = () => dialog.querySelector('textarea[data-thread-id="old"]')!.closest('form')!;
  expect(form().getAttribute('data-drop-active')).toBeNull();
  await act(async () => { bridge.events['tauri://drag-enter']({ payload: { paths: ['/unit/dropped.txt'], position: { x: 700, y: 300 } } }); });
  expect(form().getAttribute('data-drop-active')).toBe('true');
  expect(within(form()).getByText('Drop to attach')).toBeTruthy();
  await act(async () => { bridge.events['tauri://drag-leave']({ payload: {} }); });
  expect(form().getAttribute('data-drop-active')).toBeNull();
  expect(within(form()).queryByText('Drop to attach')).toBeNull();
});

it('renders a dropped file as an attachment card with a remove button and no status text', async () => {
  bridge.invoke.mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'stage_attachments') return [{ id: 'drop-file', name: 'dropped.txt', bytes: 5, mime: 'text/plain', sha256: 'fixture' }];
    return null;
  });
  render(<DesktopApp />);
  fireEvent.click(await sidebarRow());
  const dialog = await sheet();
  await waitFor(() => expect(bridge.events['tauri://drag-drop']).toBeTruthy());
  await act(async () => { bridge.events['tauri://drag-drop']({ payload: { paths: ['/unit/dropped.txt'], position: { x: 700, y: 300 } } }); });
  const card = await waitFor(() => { const el = dialog.querySelector<HTMLElement>('.attachment-card'); expect(el).toBeTruthy(); return el!; });
  expect(within(card).getByText('dropped.txt')).toBeTruthy();
  expect(within(card).getByText('1 KB')).toBeTruthy();
  expect(within(card).getByRole('button', { name: 'Remove dropped.txt' })).toBeTruthy();
  expect(screen.queryByText(/files? ready/)).toBeNull();
  expect(screen.queryByText(/Copying attachments/)).toBeNull();
  expect(dialog.querySelector('form')!.getAttribute('data-drop-active')).toBeNull();
});
