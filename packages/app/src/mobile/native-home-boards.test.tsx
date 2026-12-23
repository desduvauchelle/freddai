import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { disconnectedClient, type CompanionClient, type CompanionSnapshot } from './companion';

// A fake native mobile shell: every bridge call is recorded and every event handler captured, so the test can "tap" native UI.
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return {
    handlers,
    setMode: vi.fn(async () => {}), setComposerText: vi.fn(async () => {}), discardFiles: vi.fn(async () => {}), pickOption: vi.fn(async () => null as string | null),
    setDashboard: vi.fn(async (_model: unknown) => {}),
    setVoice: vi.fn(async () => {}), appendComposerText: vi.fn(async () => {}),
    consumePendingNotification: vi.fn(async () => null as string | null),
    on,
  };
});
const callIo = vi.hoisted(() => ({
  handler: (_event: { type: string; text?: string }) => {},
  start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
}));
vi.mock('./companion-call', () => ({ companionCallIo: () => ({ ...callIo, listen: async (handler: typeof callIo.handler) => { callIo.handler = handler; return () => {}; } }) }));
vi.mock('./native-shell', () => ({
  nativeFocusFields: () => ({}),
  hasNativeVoiceCall: () => false, hasNativeDashboardContent: () => true, isNativeShell: () => true, probeNativeShell: async () => true, useNativeShell: () => true,
  setWebOverlay: async () => {}, onWebOverlayClosed: async () => () => {}, setMode: shell.setMode, setComposerText: shell.setComposerText, discardFiles: shell.discardFiles, pickOption: shell.pickOption,
  setVoice: shell.setVoice, appendComposerText: shell.appendComposerText, onVoiceRecorded: shell.on('voiceRecorded'), onVoiceError: shell.on('voiceError'),
  setDashboard: shell.setDashboard, onDashboardAction: shell.on('dashboardAction'), consumePendingNotification: shell.consumePendingNotification,
  setConnection: vi.fn(async () => {}), setThreads: vi.fn(async () => {}), setThreadMeta: vi.fn(async () => {}),
  onNavBack: shell.on('navBack'), onDiagBatch: shell.on('diagBatch'), onComposerSend: shell.on('composerSend'), onConnectionTap: shell.on('connectionTap'), onConnectionRetry: shell.on('connectionRetry'), onComposerDraft: shell.on('composerDraft'), onThreadAction: shell.on('threadAction'), onSelectThread: shell.on('selectThread'),
  onSearch: shell.on('search'), onSetFilter: shell.on('setFilter'), onNewThread: shell.on('newThread'), onMoveProject: shell.on('moveProject'), onShowOlder: shell.on('showOlder'), onShowLess: shell.on('showLess'), onSetView: shell.on('setView'), onRecentPage: shell.on('recentPage'), onDashboard: shell.on('dashboard'),
}));
import { MobileApp } from './MobileApp';
import { type BoardsClient } from '../boards/boards-api';
import { makeBoard } from '../boards/boards-test-utils';

const THREAD = '3f2b1c8e-aaaa-4bbb-8ccc-0123456789ab';
const data: CompanionSnapshot = {
  hostCapabilities: { boards: true },
  projects: [{ id: 'p1', name: 'First', color: '#777', canStart: true }],
  threads: [{ id: THREAD, project: 'p1', title: 'Old thread', status: 'done', updated: 5, messages: [], canReply: true, queued: 0, error: null }],
};
const now = Date.now();
const global = makeBoard({ id: 'board_now', title: 'Now', updatedAt: now - 20 * 60_000, checkedAt: now - 5 * 60_000 });
const html = `<!doctype html><html><head></head><body><a href="freddai://thread/${THREAD}">t</a></body></html>`;
const boardsClient = (boards = [global], over: Partial<BoardsClient> = {}): BoardsClient => ({
  list: vi.fn(async () => ({ boards: structuredClone(boards), revision: 1 })),
  get: vi.fn(async id => ({ board: structuredClone(boards.find(p => p.id === id)!), html })),
  refresh: vi.fn(async id => ({ board: boards.find(p => p.id === id)! })),
  action: vi.fn(async () => ({ deleted: true as const })),
  data: vi.fn(async () => null),
  setScope: vi.fn(async id => ({ board: boards.find(p => p.id === id)! })),
  pinToDashboard: vi.fn(async id => ({ board: boards.find(p => p.id === id)! })), unpinFromDashboard: vi.fn(async id => ({ board: boards.find(p => p.id === id)! })), ...over,
});
const clientWith = (boards: BoardsClient | undefined): CompanionClient => ({ ...disconnectedClient, snapshot: async () => structuredClone(data), models: async () => [], ...(boards ? { boards } : {}) });
type BoardRow = { id: string; title: string; updated: string; status: string };
const lastModel = () => (shell.setDashboard.mock.calls.at(-1)?.[0] ?? null) as { boardLinks: BoardRow[]; globalBoards: BoardRow[]; boards: boolean; boardsError: string; projectGroups: { id: string; boards?: BoardRow[] }[]; projects: { id: string; boards: BoardRow[] }[] } | null;
const modeCalls = () => shell.setMode.mock.calls as unknown as [string, Record<string, unknown>][];
const tap = (action: string, project: string) => act(async () => { (shell.handlers.dashboardAction as (p: { action: string; project: string }) => void)({ action, project }); });
const tapEvent = (event: { action: string; project?: string; workspace?: string }) => act(async () => { (shell.handlers.dashboardAction as (p: typeof event) => void)(event); });

beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(cleanup);

it('sends one row per non-archived global board, newest first, to the native home', async () => {
  const older = makeBoard({ id: 'older', title: 'Older', updatedAt: now - 3 * 3_600_000 });
  const boards = [older, global, makeBoard({ id: 'ws', title: 'Workspace board', scope: { kind: 'workspace', id: 'w' } }), makeBoard({ id: 'gone', title: 'Archived', archived: true })];
  render(<MobileApp client={clientWith(boardsClient(boards))} />);
  await waitFor(() => expect(lastModel()?.boardLinks.map(p => p.id)).toEqual(['board_now', 'older']));
  expect(lastModel()!.boardLinks[0]).toMatchObject({ title: 'Now', updated: 'Updated 20 minutes ago', status: 'ok' });
  expect(lastModel()!.boardsError).toBe('');
});

it('sends no board rows when there are no global boards', async () => {
  render(<MobileApp client={clientWith(boardsClient([makeBoard({ id: 'ws', scope: { kind: 'workspace', id: 'w' } })]))} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await waitFor(() => expect(client_listed()).toBe(true));
  expect(lastModel()!.boardLinks).toEqual([]);
});
const client_listed = () => shell.setDashboard.mock.calls.length > 0;

it('marks a failed refresh and a running refresh on the row, never hiding the failure', async () => {
  const failed = makeBoard({ id: 'f', title: 'Failing', status: 'failed', statusDetail: { reason: 'boom', at: now } });
  const running = makeBoard({ id: 'r', title: 'Running', status: 'refreshing', updatedAt: now - 3_600_000 });
  render(<MobileApp client={clientWith(boardsClient([failed, running]))} />);
  await waitFor(() => expect(lastModel()?.boardLinks.length).toBe(2));
  expect(Object.fromEntries(lastModel()!.boardLinks.map(p => [p.id, p.status]))).toEqual({ f: 'failed', r: 'refreshing' });
});

it('shows why the board list could not be loaded instead of nothing', async () => {
  render(<MobileApp client={clientWith(boardsClient([], { list: vi.fn(async () => { throw new Error('Mac said no'); }) }))} />);
  await waitFor(() => expect(lastModel()?.boardsError).toBe('Mac said no'));
  expect(lastModel()!.boardLinks).toEqual([]);
});

it('sends nothing when the Mac does not offer Boards', async () => {
  const client = clientWith(boardsClient());
  render(<MobileApp client={{ ...client, snapshot: async () => ({ ...structuredClone(data), hostCapabilities: {} }) }} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await waitFor(() => expect(client_listed()).toBe(true));
  expect(lastModel()!.boardLinks).toEqual([]);
});

it('opens the board in the native sheet on tap and routes a thread link inside to the thread sheet', async () => {
  const boards = boardsClient();
  render(<MobileApp client={clientWith(boards)} />);
  await waitFor(() => expect(lastModel()?.boardLinks.length).toBe(1));
  await tap('board', 'board_now');
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['board', expect.objectContaining({ title: 'Board', threadSheet: true })]));
  expect(await screen.findByRole('heading', { name: 'Now' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
  const frame = await waitFor(() => { const f = document.querySelector('iframe.board-frame-iframe') as HTMLIFrameElement | null; if (!f) throw new Error('no frame'); return f; });
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  const nonce = /var N="([^"]+)"/.exec(frame.srcdoc)![1];
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow as Window, data: { source: 'freddai-board', nonce, type: 'link', href: `freddai://thread/${THREAD}` } })); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  expect(modeCalls().at(-1)![1]).toMatchObject({ threadSheet: true });
});

it('closes the board sheet back to the dashboard', async () => {
  render(<MobileApp client={clientWith(boardsClient())} />);
  await waitFor(() => expect(lastModel()?.boardLinks.length).toBe(1));
  await tap('board', 'board_now');
  await act(async () => { (await screen.findByRole('button', { name: 'Close' })).click(); });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['dashboard', expect.objectContaining({ title: 'Dashboard' })]));
});

it('does not open a thread a board links to when the thread is unknown', async () => {
  render(<MobileApp client={clientWith(boardsClient())} />);
  await waitFor(() => expect(lastModel()?.boardLinks.length).toBe(1));
  await tap('board', 'board_now');
  const frame = await waitFor(() => { const f = document.querySelector('iframe.board-frame-iframe') as HTMLIFrameElement | null; if (!f) throw new Error('no frame'); return f; });
  const nonce = /var N="([^"]+)"/.exec(frame.srcdoc)![1];
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow as Window, data: { source: 'freddai-board', nonce, type: 'link', href: 'freddai://thread/does-not-exist' } })); });
  expect(modeCalls().at(-1)?.[0]).toBe('board');
});

it('sends workspace boards with their group and project boards with their project, never archived ones, and keeps the All boards flag', async () => {
  const withWorkspace: CompanionSnapshot = { ...data, workspaces: [{ id: 'w', name: 'Work', color: '#777', projects: ['p1'] }] };
  const boards = [global, makeBoard({ id: 'ws', title: 'Pipeline', scope: { kind: 'workspace', id: 'w' } }), makeBoard({ id: 'pp', title: 'Status', scope: { kind: 'project', id: 'p1' } }),
    makeBoard({ id: 'gone', title: 'Archived', scope: { kind: 'project', id: 'p1' }, archived: true })];
  render(<MobileApp client={{ ...clientWith(boardsClient(boards)), snapshot: async () => structuredClone(withWorkspace) }} />);
  await waitFor(() => expect(lastModel()?.projects[0]?.boards.map(p => p.id)).toEqual(['pp']));
  expect(lastModel()!.projectGroups.find(g => g.id === 'w')?.boards?.map(p => p.id)).toEqual(['ws']);
  expect(lastModel()!.globalBoards.map(p => p.id)).toEqual(['board_now']);
  expect(lastModel()!.boards).toBe(true);
});

it('opens the Boards hub from the dashboard "boards" action, filtered to the project when the action names one', async () => {
  const boards = [global, makeBoard({ id: 'pp', title: 'Status', scope: { kind: 'project', id: 'p1' } }), makeBoard({ id: 'pq', title: 'Other project board', scope: { kind: 'project', id: 'p2' } })];
  render(<MobileApp client={clientWith(boardsClient(boards))} />);
  await waitFor(() => expect(lastModel()?.boardLinks.length).toBe(1));
  await tapEvent({ action: 'boards', project: 'p1' });
  expect(await screen.findByText('Status')).toBeTruthy();
  expect(screen.queryByText('Other project board')).toBeNull();
});
