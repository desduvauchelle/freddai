import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useImperativeHandle, useState, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { makeBoard, NOW } from '../boards/boards-test-utils';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), nonce: '' }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));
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
const boards = [
  makeBoard({ id: 'g1', title: 'Global overview' }),
  makeBoard({ id: 'g2', title: 'Second global', updatedAt: NOW - 30 * 60_000 }),
  makeBoard({ id: 'w1', title: 'Workspace pipeline', scope: { kind: 'workspace', id: 'w' }, scopeLabel: 'Work' }),
  makeBoard({ id: 'proj-1', title: 'Project board 1', scope: { kind: 'project', id: 'p' }, scopeLabel: 'Unit project' }),
];
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic');
  const listed = boards.map(p => ({ ...p, updatedAt: p.updatedAt + (Date.now() - NOW) }));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.nonce = '';
  bridge.invoke.mockReset().mockImplementation(async (command: string, args?: { id?: string; nonce?: string }) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'boards_list') return { boards: listed, revision: 1 };
    if (command === 'boards_get') return { board: listed.find(p => p.id === args?.id)!, html: '<p>x</p>' };
    if (command === 'board_frame_put') { bridge.nonce = args!.nonce!; return { url: 'boardframe://unit/' }; }
    return null;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const home = async () => await screen.findByRole('region', { name: 'Home' });
const boardDialog = () => screen.findByRole('dialog', { name: 'Board' });
const noBoardDialog = () => waitFor(() => expect(screen.queryByRole('dialog', { name: 'Board' })).toBeNull());
const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
const frameMessage = (win: unknown, data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { source: win as Window, data })); });
const frameWindow = async (dialog: HTMLElement) => (await waitFor(() => { const frame = dialog.querySelector('iframe'); expect(frame).toBeTruthy(); return frame!; })).contentWindow;

const chips = [
  ['global strip chip', async (view: HTMLElement) => await within(await within(view).findByRole('group', { name: 'Global boards' })).findByRole('button', { name: /^Open board Global overview/ })],
  ['workspace chip', async (view: HTMLElement) => await within(await within(view).findByRole('group', { name: 'Boards in Work' })).findByRole('button', { name: /^Open board Workspace pipeline/ })],
  ['project footer chip', async (view: HTMLElement) => await within(await within(view).findByRole('group', { name: 'Boards in Unit project' })).findByRole('button', { name: /^Open board Project board 1/ })],
] as const;

for (const [name, find] of chips) {
  it(`opens a ${name} in the sheet with the dashboard still mounted; Escape closes it and focus returns to the chip`, async () => {
    render(<DesktopApp />);
    const view = await home();
    const marker = view.querySelector('.home-boards')!;
    const chip = await find(view);
    chip.focus();
    fireEvent.click(chip);
    const dialog = await boardDialog();
    expect(dialog.getAttribute('data-testid')).toBe('board-sheet');
    expect(within(dialog).getByRole('region', { name: /.+/ })).toBeTruthy();
    // Not remounted: the very same dashboard nodes are still in the document, under the sheet.
    expect(document.contains(view) && screen.getByRole('region', { name: 'Home', hidden: true })).toBe(view);
    expect(view.querySelector('.home-boards')).toBe(marker);
    expect(dialog.contains(document.activeElement)).toBe(true);
    escape();
    await noBoardDialog();
    expect(await home()).toBe(view);
    expect(view.querySelector('.home-boards')).toBe(marker);
    await waitFor(() => expect(document.activeElement).toBe(chip));
  });
}

it('closes from the close button and from a click outside the sheet', async () => {
  render(<DesktopApp />);
  const view = await home();
  fireEvent.click(await within(view).findByRole('button', { name: /^Open board Global overview/ }));
  fireEvent.click(within(await boardDialog()).getByRole('button', { name: 'Close' }));
  await noBoardDialog();
  fireEvent.click(await within(view).findByRole('button', { name: /^Open board Global overview/ }));
  await boardDialog();
  const overlay = document.querySelector('[data-slot="sheet-overlay"]')!;
  fireEvent.pointerDown(overlay); fireEvent.pointerUp(overlay); fireEvent.click(overlay);
  await noBoardDialog();
});

it('closes on an accepted escape message from the board iframe, and ignores forged ones', async () => {
  render(<DesktopApp />);
  fireEvent.click(await within(await home()).findByRole('button', { name: /^Open board Global overview/ }));
  const dialog = await boardDialog();
  const win = await frameWindow(dialog);
  const nonce = bridge.nonce;
  expect(nonce).toMatch(/^[A-Za-z0-9_-]{24,}$/);
  frameMessage(win, { source: 'freddai-board', nonce: 'wrong', type: 'escape' });
  frameMessage(window, { source: 'freddai-board', nonce, type: 'escape' });
  frameMessage(win, { source: 'other', nonce, type: 'escape' });
  frameMessage(win, { source: 'freddai-board', nonce, type: 'ready', key: 'Escape' });
  expect(screen.getByRole('dialog', { name: 'Board' })).toBeTruthy();
  frameMessage(win, { source: 'freddai-board', nonce, type: 'escape' });
  await noBoardDialog();
  expect(await home()).toBeTruthy();
});

it('a thread link inside a board opens the thread sheet over it; Escape steps back thread, then board, then dashboard', async () => {
  render(<DesktopApp />);
  const view = await home();
  fireEvent.click(await within(view).findByRole('button', { name: /^Open board Global overview/ }));
  const dialog = await boardDialog();
  frameMessage(await frameWindow(dialog), { source: 'freddai-board', nonce: bridge.nonce, type: 'link', href: 'freddai://thread/old' });
  const thread = await screen.findByRole('dialog', { name: 'Thread' });
  expect(within(thread).getByText('Original conversation message')).toBeTruthy();
  expect(document.querySelector('[data-testid="board-sheet"][data-state="open"]')).toBeTruthy();
  escape();
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(await boardDialog()).toBeTruthy();
  escape();
  await noBoardDialog();
  expect(await home()).toBe(view);
});

it('a board link inside a board swaps the board in the same sheet; Escape then returns to the dashboard (no board stack)', async () => {
  render(<DesktopApp />);
  const view = await home();
  fireEvent.click(await within(view).findByRole('button', { name: /^Open board Global overview/ }));
  const dialog = await boardDialog();
  frameMessage(await frameWindow(dialog), { source: 'freddai-board', nonce: bridge.nonce, type: 'link', href: 'freddai://board/g2' });
  expect(await within(dialog).findByRole('region', { name: 'Second global' })).toBeTruthy();
  expect(screen.getAllByRole('dialog', { name: 'Board' })).toHaveLength(1);
  escape();
  await noBoardDialog();
  expect(await home()).toBe(view);
});

it('All boards and +N more open the hub in the sheet; choosing a board shows it with back-to-hub, and Escape steps back to the hub then the dashboard', async () => {
  render(<DesktopApp />);
  const view = await home();
  fireEvent.click(await within(view).findByRole('button', { name: 'All boards' }));
  const dialog = await boardDialog();
  const hub = await within(dialog).findByRole('region', { name: 'Boards' });
  fireEvent.click(within(hub).getByText('Second global'));
  const board = await within(dialog).findByRole('region', { name: 'Second global' });
  expect(within(board).getByRole('button', { name: 'Back to boards' })).toBeTruthy();
  escape();
  expect(await within(dialog).findByRole('region', { name: 'Boards' })).toBeTruthy();
  escape();
  await noBoardDialog();
  expect(await home()).toBe(view);
});

it('an escape from the iframe of a board opened from the hub steps back to the hub', async () => {
  render(<DesktopApp />);
  fireEvent.click(await within(await home()).findByRole('button', { name: 'All boards' }));
  const dialog = await boardDialog();
  fireEvent.click(within(await within(dialog).findByRole('region', { name: 'Boards' })).getByText('Second global'));
  const win = await frameWindow(dialog);
  frameMessage(win, { source: 'freddai-board', nonce: bridge.nonce, type: 'escape' });
  expect(await within(dialog).findByRole('region', { name: 'Boards' })).toBeTruthy();
});
