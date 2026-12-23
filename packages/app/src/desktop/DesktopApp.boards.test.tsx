import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useImperativeHandle, useState, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { makeBoard, NOW } from '../boards/boards-test-utils';
import { homeThreadButton } from './home-test-helpers';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('../boards/BoardFrame', () => ({ BoardFrame: ({ title }: { title: string }) => <div data-testid="board-frame">{title}</div> }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));
// jsdom has no layout, so the real panel never collapses: this stand-in honours collapse()/expand() and reports the size.
vi.mock('@freddai/ui/components/resizable', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ResizablePanel: ({ children, panelRef, onResize }: { children?: ReactNode; panelRef?: Ref<unknown>; onResize?: (size: { asPercentage: number }) => void }) => {
      const [collapsed, setCollapsed] = useState(false);
      useImperativeHandle(panelRef, () => ({
        isCollapsed: () => collapsed,
        collapse: () => { setCollapsed(true); onResize?.({ asPercentage: 0 }); },
        expand: () => { setCollapsed(false); onResize?.({ asPercentage: 42 }); },
      }), [collapsed, onResize]);
      return <div hidden={collapsed}>{children}</div>;
    },
  };
});


const snapshot: Database = {
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'fixed', account: 'unit-agent', last: null }],
  preferences: { ...empty.preferences, workspaces: [{ id: 'w', name: 'Work', color: '#112233', projects: ['p'] }] },
  sessions: [{ id: 'old', project: 'p', account: 'unit-agent', title: 'Existing conversation', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Original conversation message' }] }],
};
const project = (n: number, over = {}) => makeBoard({ id: `proj-${n}`, title: `Project board ${n}`, scope: { kind: 'project', id: 'p' }, scopeLabel: 'Unit project', updatedAt: NOW - n * 60_000, ...over });
const boards = [
  makeBoard({ id: 'g1', title: 'Global overview' }),
  makeBoard({ id: 'g2', title: 'Global broken', status: 'failed', updatedAt: NOW - 5 * 60_000 }),
  makeBoard({ id: 'gold', title: 'Global archived', archived: true }),
  makeBoard({ id: 'w1', title: 'Workspace pipeline', scope: { kind: 'workspace', id: 'w' }, scopeLabel: 'Work' }),
  project(1), project(2), project(3), project(4, { status: 'failed' }), project(5),
];
const shift = (list: typeof boards) => list.map(p => ({ ...p, updatedAt: p.updatedAt + (Date.now() - NOW) }));
let listed = boards;
beforeEach(() => {
  localStorage.clear();
  listed = shift(boards);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string, args?: { id?: string }) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'boards_list') return { boards: listed, revision: 1 };
    if (command === 'boards_get') { const board = listed.find(p => p.id === args?.id)!; return { board, html: '<p>x</p>' }; }
    return null;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const home = async () => await screen.findByRole('region', { name: 'Home' });
const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

it('places global boards between the office and the project list, with an All boards link', async () => {
  render(<DesktopApp />);
  const view = await home();
  const strip = await within(view).findByRole('group', { name: 'Global boards' });
  const names = within(strip).getAllByRole('button').map(b => b.getAttribute('aria-label') ?? b.textContent);
  expect(names).toEqual(['Open board Global broken, refresh failed', 'Open board Global overview, updated 20 minutes ago', 'All boards']);
  expect(within(strip).queryByText('Global archived')).toBeNull();
  expect(within(strip).getByText('Refresh failed')).toBeTruthy();
  const projects = view.querySelector('.studio-grid')!;
  expect(before(strip, projects)).toBe(true);
  expect(before(view.querySelector('.studio-office')!, strip)).toBe(true);
});

it('shows the workspace boards under the workspace heading and above its project cards', async () => {
  render(<DesktopApp />);
  const view = await home();
  fireEvent.click(await within(view).findByRole('radio', { name: 'By project' }));
  const group = await within(view).findByRole('region', { name: 'Work' });
  const chips = await within(group).findByRole('group', { name: 'Boards in Work' });
  expect(within(chips).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['Open board Workspace pipeline, updated 20 minutes ago']);
  expect(before(group.querySelector('.studio-group-head')!, chips)).toBe(true);
  expect(before(chips, within(group).getByRole('article', { name: 'Project Unit project' }))).toBe(true);
});

it('puts project boards in the card footer: three, then +N more opening the hub filtered to that project', async () => {
  render(<DesktopApp />);
  const card = await within(await home()).findByRole('article', { name: 'Project Unit project' });
  const footer = await within(card).findByRole('group', { name: 'Boards in Unit project' });
  expect(within(footer).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['Open board Project board 1, updated 1 minute ago', 'Open board Project board 2, updated 2 minutes ago', 'Open board Project board 3, updated 3 minutes ago', 'Show 2 more boards']);
  fireEvent.click(within(footer).getByRole('button', { name: 'Show 2 more boards' }));
  const hub = await screen.findByRole('region', { name: 'Boards · Unit project' });
  expect(within(hub).getByText('Project board 5')).toBeTruthy();
  expect(within(hub).queryByText('Global overview')).toBeNull();
});

it('opens a board from a chip in the sheet over the dashboard and closes back to it; All boards opens the hub in the sheet', async () => {
  render(<DesktopApp />);
  const view = await home();
  fireEvent.click(await within(view).findByRole('button', { name: /^Open board Global overview/ }));
  const sheet = await screen.findByRole('dialog', { name: 'Board' });
  const board = await within(sheet).findByRole('region', { name: 'Global overview' });
  expect(screen.getByRole('region', { name: 'Home', hidden: true })).toBe(view);
  fireEvent.click(within(board).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Board' })).toBeNull());
  const back = await home();
  expect(back).toBe(view);
  fireEvent.click(await within(back).findByRole('button', { name: 'All boards' }));
  const hub = await within(await screen.findByRole('dialog', { name: 'Board' })).findByRole('region', { name: 'Boards' });
  expect(within(hub).getByText('Global overview')).toBeTruthy();
  fireEvent.click(within(hub).getByRole('button', { name: 'Close boards' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Board' })).toBeNull());
  expect(await home()).toBe(view);
});

it('keeps boards out of the sidebar: no Boards tile, badge, rows or menu item', async () => {
  render(<DesktopApp />);
  const view = await home();
  await within(view).findByRole('group', { name: 'Global boards' });
  expect(screen.queryByRole('button', { name: /Open Boards/ })).toBeNull();
  expect(screen.queryByTestId('boards-failed-badge')).toBeNull();
  expect(document.querySelector('.board-nav-row, .board-nav-label, .dashboard-boards, .board-nav-badge')).toBeNull();
  // Every board link on screen lives in the dashboard; none in the sidebar.
  const links = screen.getAllByRole('button', { name: /^Open board / });
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) expect(view.contains(link)).toBe(true);
  expect(screen.queryByRole('menuitem', { name: /^Boards \(/ })).toBeNull();
});

it('renders nothing for boards when there are none, and only the All boards link when only non-global boards exist', async () => {
  listed = [];
  const { unmount } = render(<DesktopApp />);
  const view = await home();
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('boards_list', expect.anything()));
  expect(within(view).queryByRole('group', { name: /boards/i })).toBeNull();
  expect(view.querySelector('.home-boards')).toBeNull();
  unmount();
  listed = shift([project(1)]);
  render(<DesktopApp />);
  const strip = await screen.findByRole('group', { name: 'Global boards' });
  expect(within(strip).getAllByRole('button').map(b => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['All boards']);
});

it('keeps threads started by a board refresh out of the thread list unless they need you', async () => {
  const run = (id: string, over = {}) => ({ ...snapshot.sessions[0], id, title: `Run ${id}`, schedule_id: 'sched-board', ...over });
  const withRuns = { ...snapshot, sessions: [...snapshot.sessions, run('ok'), run('stuck', { status: 'waiting' }), run('broke', { status: 'failed' })] };
  listed = shift([makeBoard({ id: 'g1', title: 'Global overview', refresh: { ...makeBoard().refresh!, scheduleId: 'sched-board' } })]);
  bridge.invoke.mockImplementation(async (command: string, args?: { id?: string }) => {
    if (command === 'snapshot_since') return { ...withRuns, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'boards_list') return { boards: listed, revision: 1 };
    if (command === 'boards_get') return { board: listed.find(p => p.id === args?.id)!, html: '<p>x</p>' };
    return null;
  });
  render(<DesktopApp />);
  const view = await home();
  await homeThreadButton('Existing conversation');
  await waitFor(() => expect(within(view).queryByText('Run ok')).toBeNull());
  expect(await homeThreadButton('Run stuck')).toBeTruthy();
  expect(await homeThreadButton('Run broke')).toBeTruthy();
});

const NOTICE = 'Boards are unavailable until Freddai finishes updating. Restart Freddai on your Mac to see them.';
it('shows a status notice in place of the global strip when the host does not know Boards, and clears it once a later poll succeeds', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let stale = true;
    const base = bridge.invoke.getMockImplementation()!;
    bridge.invoke.mockImplementation(async (command: string, args?: { id?: string }) => {
      if (command === 'boards_list' && stale) throw 'Unknown host command: boards_list (the background host is still running the previous version)';
      return base(command, args);
    });
    render(<DesktopApp />);
    const view = await home();
    const notice = await within(view).findByText(NOTICE);
    expect(notice.getAttribute('role')).toBe('status');
    expect(within(view).queryByRole('group', { name: 'Global boards' })).toBeNull();
    expect(warn.mock.calls.filter(call => String(call[0]).includes('boards.unavailable_stale_host'))).toHaveLength(1);
    stale = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await within(view).findByRole('group', { name: 'Global boards' });
    expect(within(view).queryByText(NOTICE)).toBeNull();
  } finally { vi.useRealTimers(); warn.mockRestore(); }
});

it('shows no notice when boards load or when the list is empty', async () => {
  const { unmount } = render(<DesktopApp />);
  const view = await home();
  await within(view).findByRole('group', { name: 'Global boards' });
  expect(within(view).queryByText(NOTICE)).toBeNull();
  unmount();
  listed = [];
  render(<DesktopApp />);
  const empty = await home();
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('boards_list', expect.anything()));
  expect(within(empty).queryByText(NOTICE)).toBeNull();
});

it('opens a board in its own window from the board header and shows the failure when the host refuses', async () => {
  render(<DesktopApp />);
  fireEvent.click(await within(await home()).findByRole('button', { name: /^Open board Global overview/ }));
  const board = await within(await screen.findByRole('dialog', { name: 'Board' })).findByRole('region', { name: 'Global overview' });
  fireEvent.click(within(board).getByRole('button', { name: 'Open in new window' }));
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('open_board_window', { board: 'g1' }));
  const open = bridge.invoke.getMockImplementation()!;
  bridge.invoke.mockImplementation(async (command: string, args?: { id?: string }) => { if (command === 'open_board_window') throw 'Board no longer exists'; return open(command, args); });
  fireEvent.click(within(board).getByRole('button', { name: 'Open in new window' }));
  expect((await within(board).findByRole('alert')).textContent).toContain('Board no longer exists');
});
