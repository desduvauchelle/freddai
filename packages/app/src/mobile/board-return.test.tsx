import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectedClient, type CompanionClient, type CompanionSnapshot } from './companion';

// Closing a board must land on exactly the page it was opened from. A fake native shell records every mode, so the tests tap what a finger taps
// and read what UIKit is told to show.
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  return { handlers, setMode: vi.fn(async () => {}), on: (name: string) => async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; } };
});
vi.mock('./native-platform', async original => ({ ...await original<object>(), nativePlatform: () => 'ios' }));
vi.mock('./native-shell', () => {
  const nothing = async () => {};
  return {
    nativeFocusFields: () => ({}), hasNativeVoiceCall: () => false, hasNativeDashboardContent: () => true, isNativeShell: () => true, probeNativeShell: async () => true, useNativeShell: () => true,
    setWebOverlay: nothing, onWebOverlayClosed: async () => () => {}, setMode: shell.setMode, setComposerText: nothing, discardFiles: nothing, pickOption: async () => null, setVoice: nothing, appendComposerText: nothing,
    setDashboard: nothing, consumePendingNotification: async () => null, setConnection: nothing, setThreads: nothing, setThreadMeta: nothing, setWidgetBoards: async () => ({ changed: false }), clearWidgetBoards: nothing,
    ...Object.fromEntries(['voiceRecorded', 'voiceError', 'dashboardAction', 'navBack', 'diagBatch', 'composerSend', 'connectionTap', 'connectionRetry', 'composerDraft', 'threadAction', 'selectThread', 'search', 'setFilter', 'newThread', 'moveProject', 'showOlder', 'showLess', 'setView', 'recentPage', 'dashboard']
      .map(name => [`on${name[0].toUpperCase()}${name.slice(1)}`, shell.on(name)])),
  };
});
import { MobileApp } from './MobileApp';
import { type BoardsClient } from '../boards/boards-api';
import { makeBoard } from '../boards/boards-test-utils';
import { SPLIT_EVENT } from './split-pane';

const BOARD = '7a1b1c8e-aaaa-4bbb-8ccc-0123456789ab', CHIEF = '1f2b1c8e-aaaa-4bbb-8ccc-0123456789ab', WORK = '2f2b1c8e-aaaa-4bbb-8ccc-0123456789ab', OTHER = '3f2b1c8e-aaaa-4bbb-8ccc-0123456789ab';
const say = (id: string, text: string) => ({ id, role: 'assistant' as const, text });
const row = (id: string, project: string, title: string, text: string) => ({ id, project, title, status: 'done', updated: 5, messages: [say(`${id}-m`, text)], messagesLoaded: true, canReply: true, queued: 0, error: null });
const data = {
  hostCapabilities: { boards: true },
  projects: [{ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' }, { id: 'p1', name: 'First', color: '#777', canStart: true }],
  threads: [
    row(CHIEF, 'chief', 'Chief', `See [the board](freddai://board/${BOARD}) and [the work](freddai://thread/${WORK})`),
    row(WORK, 'p1', 'Work thread', `Details on [the board](freddai://board/${BOARD})`),
    row(OTHER, 'p1', 'Other thread', 'Nothing here'),
  ],
} as unknown as CompanionSnapshot;
const board = makeBoard({ id: BOARD, title: 'Numbers' });
const html = `<!doctype html><html><head></head><body>x</body></html>`;
const boards = { list: async () => ({ boards: [structuredClone(board)], revision: 1 }), get: async () => ({ board: structuredClone(board), html }), refresh: async () => ({ board }), action: async () => ({ deleted: true }), data: async () => null, setScope: async () => ({ board }), pinToDashboard: async () => ({ board }), unpinFromDashboard: async () => ({ board }) } as unknown as BoardsClient;
const client = { ...disconnectedClient, snapshot: async () => structuredClone(data), models: async () => [], boards } as CompanionClient;

type Mode = [string, Record<string, unknown>];
const mode = () => (shell.setMode.mock.calls as unknown as Mode[]).at(-1)!;
/** What UIKit shows: the mode, whether it is a sheet and how deep. */
const place = () => { const [name, options] = mode(); return { name, title: options?.title, sheet: !!options?.threadSheet, depth: options?.threadSheetDepth, key: options?.threadSheetKey }; };
const fire = (name: string, payload: unknown) => act(async () => { (shell.handlers[name] as (p: unknown) => void)(payload); });
const home = (action: string, project?: string, thread?: string) => fire('dashboardAction', { action, project, thread });
const viewport = () => document.querySelector('.companion-body [data-slot="scroll-area-viewport"]') as HTMLElement;
const tapLink = async (name: string) => { const all = await screen.findAllByRole('button', { name: new RegExp(name) }); await act(async () => { all.filter(b => !b.closest('[hidden]')).at(-1)!.click(); }); };
const boardShows = async () => { await screen.findByRole('heading', { name: 'Numbers' }); };
const closeBoard = async () => { await act(async () => { (await screen.findByRole('button', { name: 'Close' })).click(); }); };
const swipeDown = () => fire('navBack', { project: '' });
async function start() { render(<MobileApp client={client} />); await waitFor(() => expect(mode()?.[0]).toBe('dashboard')); await act(async () => {}); }

beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); delete (window as { __freddaiSplit?: unknown }).__freddaiSplit; });

describe.each([['Close', closeBoard], ['swipe down', swipeDown]])('closing a board with %s', (_name, leave) => {
  it('returns to the Overview from a board row', async () => {
    await start();
    const before = place();
    await home('board', BOARD); await boardShows();
    await leave();
    await waitFor(() => expect(place()).toEqual(before));
  });

  it('returns to Master Chief, at the same scroll position, from a link in its chat', async () => {
    await start();
    await fire('selectThread', { id: 'commander:open' });
    await waitFor(() => expect(place().name).toBe('commander'));
    const before = place();
    viewport().scrollTop = 137;
    await tapLink('Numbers|the board'); await boardShows();
    viewport().scrollTop = 0;
    await leave();
    await waitFor(() => expect(place()).toEqual(before));
    expect(viewport().scrollTop).toBe(137);
  });

  it('returns to the thread sheet, not the page under it, from a link in a thread', async () => {
    await start();
    await home('thread', 'p1', WORK);
    await waitFor(() => expect(place().name).toBe('conversation'));
    const before = place();
    viewport().scrollTop = 88;
    await tapLink('Numbers|the board'); await boardShows();
    expect(place()).toMatchObject({ name: 'board', sheet: true, depth: 2 });
    viewport().scrollTop = 0;
    await leave();
    await waitFor(() => expect(place()).toEqual(before));
    expect(viewport().scrollTop).toBe(88);
    // And the page under the thread is still the one it was opened from.
    await swipeDown();
    await waitFor(() => expect(place().name).toBe('dashboard'));
  });

  it('returns through every sheet: Master Chief, a thread over it, a board over that', async () => {
    await start();
    await fire('selectThread', { id: 'commander:open' });
    await waitFor(() => expect(place().name).toBe('commander'));
    const chief = place();
    await tapLink('Work thread|the work');
    await waitFor(() => expect(place()).toMatchObject({ name: 'conversation', key: WORK }));
    const thread = place();
    await tapLink('Numbers|the board'); await boardShows();
    await leave();
    await waitFor(() => expect(place()).toEqual(thread));
    await swipeDown();
    await waitFor(() => expect(place()).toEqual(chief));
  });

  it('returns to the project sheet when the widget opened the board over it', async () => {
    await start();
    await home('open', 'p1');
    await waitFor(() => expect(place().name).toBe('project'));
    const before = place();
    await home('board', BOARD); await boardShows();
    await leave();
    await waitFor(() => expect(place()).toEqual(before));
  });
});

it('returns from All boards to the Overview, through the list', async () => {
  await start();
  await home('boards');
  await act(async () => { (await screen.findByRole('button', { name: /Numbers/ })).click(); });
  await boardShows();
  await act(async () => { screen.getByRole('button', { name: 'Back to boards' }).click(); });
  await act(async () => { screen.getByRole('button', { name: 'Back' }).click(); });
  await waitFor(() => expect(place().name).toBe('dashboard'));
});

it('split screen: a board opened from the chat or the Office pane stays in the pane, and closing it leaves the chat alone', async () => {
  await start();
  await fire('selectThread', { id: 'commander:open' });
  await waitFor(() => expect(place().name).toBe('commander'));
  const before = place();
  const state = { available: true, enabled: true, active: true, paneWidth: 400, chatWidth: 500 };
  await act(async () => { (window as { __freddaiSplit?: unknown }).__freddaiSplit = state; window.dispatchEvent(new CustomEvent(SPLIT_EVENT, { detail: state })); });
  const pane = await screen.findByTestId('split-pane');
  for (const open of [() => tapLink('Numbers|the board'), () => home('board', BOARD)]) {
    await open();
    await waitFor(() => expect(pane.getAttribute('data-detail')).toBe('true'));
    expect(place()).toEqual(before);
    await act(async () => { within(pane).getByRole('button', { name: 'Close pane' }).click(); });
    expect(pane.getAttribute('data-detail')).toBeNull();
    expect(place()).toEqual(before);
  }
});

it('a thread opened from a board closes back to the board, and the board back to where it was opened', async () => {
  await start();
  await fire('selectThread', { id: 'commander:open' });
  await waitFor(() => expect(place().name).toBe('commander'));
  const chief = place();
  await tapLink('Numbers|the board'); await boardShows();
  const onBoard = place();
  const frame = await waitFor(() => { const f = document.querySelector('iframe.board-frame-iframe') as HTMLIFrameElement | null; if (!f) throw new Error('no frame'); return f; });
  const nonce = /var N="([^"]+)"/.exec(frame.srcdoc)![1];
  await act(async () => { window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow as Window, data: { source: 'freddai-board', nonce, type: 'link', href: `freddai://thread/${WORK}` } })); });
  await waitFor(() => expect(place()).toMatchObject({ name: 'conversation', key: WORK, depth: 2 }));
  // Another board from that thread must not lose the way back.
  const thread = place();
  await tapLink('Numbers|the board'); await waitFor(() => expect(place().name).toBe('board'));
  await swipeDown();
  await waitFor(() => expect(place()).toEqual(thread));
  await swipeDown();
  await waitFor(() => expect(place()).toEqual(onBoard)); await boardShows();
  await swipeDown();
  await waitFor(() => expect(place()).toEqual(chief));
});
