import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useImperativeHandle, useState, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { makeBoard, NOW } from '../boards/boards-test-utils';
import { homeThreadButton } from './home-test-helpers';

const bridge = vi.hoisted(() => { (globalThis as { Path2D?: unknown }).Path2D ??= class {}; return { invoke: vi.fn() }; });
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('../boards/BoardFrame', () => ({ BoardFrame: ({ title }: { title: string }) => <div data-testid="board-frame">{title}</div> }));
vi.mock('./VoiceControls', () => ({ MicButton: () => <button type="button" aria-label="Dictate"/>, VoiceNotice: () => null, useHoldToTalk: () => {} }));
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



let sessions: Database['sessions'] = [];
const snapshot = (): Database => ({
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'fixed', account: 'unit-agent', last: null },
    { id: 'chief', name: 'Master Chief', path: '/chief', color: '#777', policy: 'fixed', account: 'unit-agent', last: null, kind: 'commander' },
  ],
  sessions,
});
const HTML = '<p>BOARD-HTML-SECRET</p>';
const projectBoard = makeBoard({ id: 'proj-1', title: 'Project board 1', scope: { kind: 'project', id: 'p' }, scopeLabel: 'Unit project', updatedAt: NOW, refresh: null, refreshable: false });
const globalBoard = makeBoard({ id: 'g1', title: 'Global overview', refresh: null, refreshable: false });
const refreshedGlobal = makeBoard({ id: 'g2', title: 'Global refreshed', refresh: { ...makeBoard().refresh!, project: 'p' } });
let listed: ReturnType<typeof makeBoard>[] = [];
const launches = () => bridge.invoke.mock.calls.filter(c => c[0] === 'launch').map(c => c[1] as { project: string; account: string | null; prompt: string; existing: string | null; options: Record<string, unknown> });
beforeEach(() => {
  localStorage.clear();
  sessions = [];
  listed = [projectBoard, globalBoard, refreshedGlobal].map(b => ({ ...b, updatedAt: b.updatedAt + (Date.now() - NOW) }));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string, args?: { id?: string }) => {
    if (command === 'snapshot_since') return { ...snapshot(), revision: 1, hostId: 'unit-host', full: true };
    if (command === 'boards_list') return { boards: listed, revision: 1 };
    if (command === 'boards_get') { const board = listed.find(p => p.id === args?.id)!; return { board, html: HTML }; }
    if (command === 'launch') return 'new-thread';
    return null;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openBoardInSheet(name: RegExp) {
  render(<DesktopApp />);
  const view = await screen.findByRole('region', { name: 'Home' });
  fireEvent.click(await within(view).findByRole('button', { name }));
  const sheet = await screen.findByRole('dialog', { name: 'Board' });
  await within(sheet).findByRole('button', { name: 'Chat about this board' });
  return sheet;
}
async function ask(sheet: HTMLElement, text: string) {
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  const box = await within(sheet).findByRole('textbox', { name: 'Message about this board' });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click(within(sheet).getByRole('button', { name: 'Start thread' }));
}

it('project board: Chat launches a new thread in that project with options.board and exactly the typed text', async () => {
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  await ask(sheet, 'why is this stale?');
  await waitFor(() => expect(launches()).toHaveLength(1));
  const [call] = launches();
  expect(call.project).toBe('p');
  expect(call.prompt).toBe('why is this stale?');
  expect(call.prompt).not.toContain('BOARD-HTML-SECRET');
  expect(call.options.board).toBe('proj-1');
  expect(call.existing).toBeNull();
  // The user stays on the board: the chat column replaces the composer, and the board sheet is still the open dialog.
  expect(screen.getByRole('dialog', { name: 'Board' })).toBeTruthy();
  await within(sheet).findByText('Starting the chat…');
});

it('the empty chat is the real new-thread composer: dictation, attachments, agent picker, permission, worktree', async () => {
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  const box = await within(sheet).findByRole('textbox', { name: 'Message about this board' });
  const composer = box.closest('form') as HTMLElement;
  expect(within(composer).getByRole('button', { name: 'Dictate' })).toBeTruthy();
  expect(within(composer).getByRole('button', { name: 'Attach files' })).toBeTruthy();
  expect(within(composer).getByRole('button', { name: 'Separate worktree' })).toBeTruthy();
  expect(within(composer).getByRole('button', { name: 'Assistant and difficulty' })).toBeTruthy();
  expect(within(composer).getByRole('button', { name: 'Start thread' }).hasAttribute('disabled')).toBe(true);
  // Sending without a draft does nothing; Enter with text launches like the Start thread button.
  fireEvent.change(box, { target: { value: 'via enter' } });
  expect(within(composer).getByRole('button', { name: 'Start thread' }).hasAttribute('disabled')).toBe(false);
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(launches()).toHaveLength(1));
  expect(launches()[0].prompt).toBe('via enter');
  expect(launches()[0].options.board).toBe('proj-1');
  // The New thread draft is untouched by the board chat.
  expect(localStorage.getItem('freddai.composer-drafts') ?? '').not.toContain('via enter');
});

it('the empty chat has a call button: it launches the board thread (options.board) with no typed text, and shows no error', async () => {
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  fireEvent.click(await within(sheet).findByRole('button', { name: 'Start a call' }));
  await waitFor(() => expect(launches()).toHaveLength(1));
  const [call] = launches();
  expect(call.project).toBe('p');
  expect(call.options.board).toBe('proj-1');
  expect(call.prompt.length).toBeGreaterThan(0);
  expect(within(sheet).queryByText(/Could not start the call/)).toBeNull();
});

it('with an existing board thread only the thread\'s own call button shows (no duplicate in the chat header) and it does not launch a new thread', async () => {
  sessions = [{ id: 'board-thread', project: 'p', account: 'unit-agent', title: 'Board chat', status: 'done', updated: 20, provider_id: null, pending: null, error: null, board: 'proj-1', messages: [{ id: 'm1', role: 'user', text: 'What does this board say?' }] }];
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  await within(sheet).findByText('What does this board say?');
  const chat = within(sheet).getByRole('region', { name: 'Board chat' });
  expect(within(chat).queryByRole('button', { name: 'Start a call' })).toBeNull();
  fireEvent.click(within(chat).getByRole('button', { name: 'Start voice call' }));
  await new Promise(r => setTimeout(r, 50));
  expect(launches()).toHaveLength(0);
  expect(within(sheet).queryByText(/Could not start the call/)).toBeNull();
});

it('global board without a refresh project starts a new Master Chief thread (not the main one)', async () => {
  const sheet = await openBoardInSheet(/^Open board Global overview/);
  await ask(sheet, 'summarise');
  await waitFor(() => expect(launches()).toHaveLength(1));
  const [call] = launches();
  expect(call.project).toBe('chief');
  expect(call.existing).toBeNull();
  expect(call.account).toBe('unit-agent');
  expect(call.options.board).toBe('g1');
});

it('global board with a refresh project launches in that project', async () => {
  const sheet = await openBoardInSheet(/^Open board Global refreshed/);
  await ask(sheet, 'update it');
  await waitFor(() => expect(launches()).toHaveLength(1));
  expect(launches()[0].project).toBe('p');
  expect(launches()[0].options.board).toBe('g2');
});

it('a launch failure is shown in the chat column', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const base = bridge.invoke.getMockImplementation()!;
  bridge.invoke.mockImplementation(async (command: string, args?: unknown) => { if (command === 'launch') throw new Error('Project not found'); return base(command, args); });
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  await ask(sheet, 'hello');
  expect((await within(sheet).findByText(/Could not start the chat/)).textContent).toContain('Project not found');
  error.mockRestore();
});

it('shows the existing conversation about the board instead of the empty composer', async () => {
  sessions = [
    { id: 'older', project: 'p', account: 'unit-agent', title: 'Old board chat', status: 'done', updated: 5, provider_id: null, pending: null, error: null, board: 'proj-1', messages: [{ id: 'm0', role: 'user', text: 'Older board question' }] },
    { id: 'board-thread', project: 'p', account: 'unit-agent', title: 'Board chat', status: 'done', updated: 20, provider_id: null, pending: null, error: null, board: 'proj-1', messages: [{ id: 'm1', role: 'user', text: 'What does this board say?' }] },
    { id: 'other', project: 'p', account: 'unit-agent', title: 'Unrelated', status: 'done', updated: 99, provider_id: null, pending: null, error: null, messages: [{ id: 'm2', role: 'user', text: 'Unrelated message' }] },
  ];
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  expect(await within(sheet).findByText('What does this board say?')).toBeTruthy();
  expect(within(sheet).queryByText('Older board question')).toBeNull();
  expect(within(sheet).queryByRole('textbox', { name: 'Message about this board' })).toBeNull();
  expect(launches()).toHaveLength(0);
});

it('puts the board thread in the snapshot scope (openThreads) when Chat opens it', async () => {
  sessions = [{ id: 'board-thread', project: 'p', account: 'unit-agent', title: 'Board chat', status: 'done', updated: 20, provider_id: null, pending: null, error: null, board: 'proj-1', messages: [{ id: 'm1', role: 'user', text: 'What does this board say?' }] }];
  const scoped = () => bridge.invoke.mock.calls.filter(c => c[0] === 'snapshot_since' && (c[1] as { openThreads: string[] }).openThreads.includes('board-thread'));
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  expect(scoped()).toHaveLength(0);
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  expect(await within(sheet).findByText('What does this board say?')).toBeTruthy();
  await waitFor(() => expect(scoped().length).toBeGreaterThan(0));
  expect(screen.queryByText(/did not load/i)).toBeNull();
});

it('a board version bump refetches the html while the chat is open', async () => {
  const sheet = await openBoardInSheet(/^Open board Project board 1/);
  fireEvent.click(within(sheet).getByRole('button', { name: 'Chat about this board' }));
  await within(sheet).findByRole('textbox', { name: 'Message about this board' });
  const gets = () => bridge.invoke.mock.calls.filter(c => c[0] === 'boards_get').length;
  await waitFor(() => expect(gets()).toBeGreaterThan(0));
  const before = gets();
  listed = listed.map(b => b.id === 'proj-1' ? { ...b, version: b.version + 1 } : b);
  await waitFor(() => expect(gets()).toBeGreaterThan(before), { timeout: 8000 });
  expect(within(sheet).getByRole('region', { name: 'Board chat' })).toBeTruthy();
}, 15000);
