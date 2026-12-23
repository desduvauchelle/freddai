import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { disconnectedClient, type CompanionClient, type CompanionSnapshot } from './companion';
import type { CallEvent } from '../desktop/voiceCall';
import type { setMode } from './native-shell';

// A fake native mobile shell: every bridge call is recorded and every event handler captured, so the test can "tap" native UI.
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return {
    handlers,
    setMode: vi.fn<UseNativeMode>(async () => {}), setComposerText: vi.fn(async () => {}), discardFiles: vi.fn(async () => {}), pickOption: vi.fn(async () => null as string | null),
    setDashboard: vi.fn(async (_model: unknown) => {}),
    setVoice: vi.fn(async () => {}), appendComposerText: vi.fn(async () => {}),
    consumePendingNotification: vi.fn(async () => null as string | null),
    on,
  };
});
const callIo = vi.hoisted(() => ({
  handler: (_event: CallEvent) => {},
  start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
}));
type UseNativeMode = typeof setMode;
vi.mock('./companion-call', () => ({ companionCallIo: () => ({ ...callIo, listen: async (handler: typeof callIo.handler) => { callIo.handler = handler; return () => {}; } }) }));
vi.mock('./native-shell', () => ({
  hasNativeVoiceCall: () => false, hasNativeDashboardContent: () => true, isNativeShell: () => true, probeNativeShell: async () => true, useNativeShell: () => true,
  setWebOverlay: async () => {}, onWebOverlayClosed: async () => () => {}, setMode: shell.setMode, setComposerText: shell.setComposerText, discardFiles: shell.discardFiles, pickOption: shell.pickOption,
  setVoice: shell.setVoice, appendComposerText: shell.appendComposerText, onVoiceRecorded: shell.on('voiceRecorded'), onVoiceError: shell.on('voiceError'),
  setDashboard: shell.setDashboard, onDashboardAction: shell.on('dashboardAction'), consumePendingNotification: shell.consumePendingNotification,
  setConnection: vi.fn(async () => {}), setThreads: vi.fn(async () => {}), setThreadMeta: vi.fn(async () => {}),
  onNavBack: shell.on('navBack'), onDiagBatch: shell.on('diagBatch'), onComposerSend: shell.on('composerSend'), onConnectionTap: shell.on('connectionTap'), onConnectionRetry: shell.on('connectionRetry'), onComposerDraft: shell.on('composerDraft'), onThreadAction: shell.on('threadAction'), onSelectThread: shell.on('selectThread'),
  onSearch: shell.on('search'), onSetFilter: shell.on('setFilter'), onNewThread: shell.on('newThread'), onMoveProject: shell.on('moveProject'), onShowOlder: shell.on('showOlder'), onShowLess: shell.on('showLess'), onSetView: shell.on('setView'), onRecentPage: shell.on('recentPage'), onDashboard: shell.on('dashboard'),
}));
import { MobileApp } from './MobileApp';
import { COMPANION_RECENT_PAGING } from '../recentThreads';


class TestPointerEvent extends MouseEvent {
  pointerType: string; isPrimary: boolean;
  constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerType = init.pointerType ?? 'mouse'; this.isPrimary = init.isPrimary ?? true; }
}
const assistants = [{ id: 'a', name: 'Personal', provider: 'claude' }];
const snapshotWith = (quotes: boolean): CompanionSnapshot => ({
  hostCapabilities: quotes ? { quotes: true } : {},
  projects: [{ id: 'p1', name: 'First', color: '#777', canStart: true, resolvedAssistant: 'a', assistants }],
  threads: [{ id: 't1', project: 'p1', title: 'Old thread', status: 'done', updated: 5, canReply: true, queued: 0, error: null,
    messages: [{ id: 'm1', role: 'user', text: 'Question' }, { id: 'm2', role: 'assistant', text: 'The **answer** is 42' }] }],
});
const clientWith = (snapshot: CompanionSnapshot, extra: Partial<CompanionClient> = {}): CompanionClient => ({ ...disconnectedClient, snapshot: async () => structuredClone(snapshot), models: async () => [], start: vi.fn(async () => 'x'), ...extra });
const send = (text: string) => act(async () => { (shell.handlers.composerSend as (t: string, f: unknown[], steer?: boolean) => void)(text, []); });
async function openThread(client: CompanionClient) {
  render(<MobileApp client={client} />);
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  return screen.findByLabelText('Assistant message');
}
async function longPress(el: Element) {
  fireEvent.pointerDown(el, { pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5 });
  await act(async () => { await new Promise(r => setTimeout(r, 520)); });
}

beforeAll(() => {
  // matches: true makes every media query true, including (pointer: coarse): the web layer behaves like an iPhone.
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  (window as unknown as { PointerEvent: unknown }).PointerEvent = TestPointerEvent;
  Element.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(cleanup);

it.each([false, true])('Master Chief delegated report after a newer request: %s', async newer => {
  const snapshot = snapshotWith(true);
  snapshot.projects[0].kind = 'commander';
  snapshot.threads[0].messages = [
    { id: 'u', role: 'user', text: 'Check the brief' },
    { id: 'ack', role: 'assistant', text: 'Started review' },
    ...(newer ? [{ id: 'u2', role: 'user', text: 'Check dates' }] : []),
    { id: 'wake', role: 'user', origin: 'host', text: 'Delegated notice (not a user message): finished' },
    { id: 'report', role: 'assistant', text: 'Review complete', quotes: [{ id: 'u', author: 'user', excerpt: 'Check the brief' }] },
  ];
  render(<MobileApp client={clientWith(snapshot)} />);
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await screen.findByText('Review complete');
  expect(document.querySelectorAll('[data-message-id="report"] .quote-block')).toHaveLength(newer ? 1 : 0);
});

it('keeps the original thread call connected from Overview and returns to its controls', async () => {
  const reply = vi.fn(async () => {});
  await openThread(clientWith(snapshotWith(true), { reply, transcribe: vi.fn() }));
  const action = (name: string) => act(async () => {
    (shell.handlers.threadAction as (p: { action: string }) => void)({ action: name });
  });
  const hasCall = (inline: boolean) => shell.setMode.mock.calls.some(([, options]) => options?.call?.active && options.call.inline === inline);
  await action('call');
  await waitFor(() => expect(callIo.start).toHaveBeenCalledOnce());
  await act(async () => callIo.handler({ type: 'state', state: 'listening' }));
  await waitFor(() => expect(hasCall(true)).toBe(true));
  await act(async () => shell.handlers.dashboard());
  await waitFor(() => expect(hasCall(false)).toBe(true));
  expect(callIo.stop).not.toHaveBeenCalled();
  await act(async () => callIo.handler({ type: 'segment', text: 'Still in the call.' }));
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: expect.stringContaining('Still in the call.') })), { timeout: 5000 });
  shell.setMode.mockClear();
  await action('openCall');
  expect(await screen.findByLabelText('Assistant message')).toBeTruthy();
  await waitFor(() => expect(hasCall(true)).toBe(true));
  expect(callIo.start).toHaveBeenCalledOnce();
  await action('hangup');
  await waitFor(() => expect(callIo.stop).toHaveBeenCalledOnce());
});

it('quotes via long-press, shows the chip above the native composer, and sends options.quote with the native text', async () => {
  const reply = vi.fn(async () => {});
  const assistantBubble = await openThread(clientWith(snapshotWith(true), { reply }));
  await longPress(assistantBubble);
  fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
  const chip = await screen.findByRole('group', { name: 'Quoting Assistant' });
  expect(chip.textContent).toContain('The answer is 42');
  // Docked in the web layer's bottom strip, which sits directly above the native composer.
  expect(chip.parentElement?.className).toContain('companion-compose-area');
  expect(chip.parentElement?.getAttribute('data-native-composer')).toBe('true');

  await send('What about 43?');
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: 'What about 43?',
    options: expect.objectContaining({ quote: { id: 'm2', author: 'assistant', excerpt: 'The answer is 42' } }) })));
  expect(screen.queryByRole('group', { name: /Quoting/ })).toBeNull();
  // The optimistic bubble shows the quote immediately.
  const outbox = JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]');
  expect(outbox.every((m: { options?: { quote?: unknown } }) => m.options?.quote)).toBe(true);
});

it('dismissing the chip sends without a quote', async () => {
  const reply = vi.fn(async () => {});
  await longPress(await openThread(clientWith(snapshotWith(true), { reply })));
  fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove quote' }));
  expect(screen.queryByRole('group', { name: /Quoting/ })).toBeNull();
  await send('Plain follow up');
  await waitFor(() => expect(reply).toHaveBeenCalled());
  expect((reply.mock.calls[0] as unknown as [{ options: { quote?: unknown } }])[0].options.quote).toBeUndefined();
});

it('keeps an offline-queued quote in the outbox', async () => {
  const reply = vi.fn(async () => { throw new Error('Relay unavailable'); });
  await longPress(await openThread(clientWith(snapshotWith(true), { reply })));
  fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
  await send('Will retry');
  await waitFor(() => expect(reply).toHaveBeenCalled());
  await waitFor(() => {
    const outbox = JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]');
    expect(outbox).toHaveLength(1);
    expect(outbox[0].options.quote).toEqual({ id: 'm2', author: 'assistant', excerpt: 'The answer is 42' });
  });
});

it('tells the person to update the Mac when the host cannot quote, instead of dropping the quote', async () => {
  const reply = vi.fn(async () => {});
  await longPress(await openThread(clientWith(snapshotWith(false), { reply })));
  fireEvent.click(await screen.findByRole('button', { name: 'Quote' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Update Freddai on your Mac to quote messages');
  expect(screen.queryByRole('group', { name: /Quoting/ })).toBeNull();
  expect(reply).not.toHaveBeenCalled();
});
