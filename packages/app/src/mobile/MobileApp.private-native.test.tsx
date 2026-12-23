import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache';
import type { CompanionClient } from './companion';
import { createTestHost, msg, row } from './test-companion-host';

// Native iOS shell entry points for private threads (the native menu sends the `newPrivateThread` action through `threadAction`).
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return {
    handlers,
    setThreadMeta: vi.fn(async (_meta: Record<string, unknown>) => {}),
    setMode: vi.fn(async (_mode: string, _opts?: unknown) => {}), setComposerText: vi.fn(async () => {}), discardFiles: vi.fn(async () => {}), pickOption: vi.fn(async () => null as string | null),
    setDashboard: vi.fn(async (_model: { projects: unknown[] }) => {}),
    setVoice: vi.fn(async () => {}), appendComposerText: vi.fn(async () => {}),
    consumePendingNotification: vi.fn(async () => null as string | null),
    on,
  };
});
vi.mock('./companion-call', () => ({ companionCallIo: () => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: async () => () => {} }) }));
vi.mock('./native-shell', () => ({
  hasNativeVoiceCall: () => false, hasNativeDashboardContent: () => true, isNativeShell: () => true, probeNativeShell: async () => true, useNativeShell: () => true,
  setWebOverlay: async () => {}, onWebOverlayClosed: async () => () => {}, setMode: shell.setMode, setComposerText: shell.setComposerText, discardFiles: shell.discardFiles, pickOption: shell.pickOption,
  setVoice: shell.setVoice, appendComposerText: shell.appendComposerText, onVoiceRecorded: shell.on('voiceRecorded'), onVoiceError: shell.on('voiceError'),
  setDashboard: shell.setDashboard, onDashboardAction: shell.on('dashboardAction'), consumePendingNotification: shell.consumePendingNotification,
  setConnection: vi.fn(async () => {}), setThreads: vi.fn(async () => {}), setThreadMeta: shell.setThreadMeta,
  onNavBack: shell.on('navBack'), onDiagBatch: shell.on('diagBatch'), onComposerSend: shell.on('composerSend'), onConnectionTap: shell.on('connectionTap'), onConnectionRetry: shell.on('connectionRetry'), onComposerDraft: shell.on('composerDraft'), onThreadAction: shell.on('threadAction'), onSelectThread: shell.on('selectThread'),
  onSearch: shell.on('search'), onSetFilter: shell.on('setFilter'), onNewThread: shell.on('newThread'), onMoveProject: shell.on('moveProject'), onShowOlder: shell.on('showOlder'), onShowLess: shell.on('showLess'), onSetView: shell.on('setView'), onRecentPage: shell.on('recentPage'), onDashboard: shell.on('dashboard'),
}));
import { MobileApp } from './MobileApp';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia; });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const clientWith = (rows: ReturnType<typeof row>[]): CompanionClient => {
  const host = createTestHost(rows);
  return { ...host.client, action: vi.fn(async () => {}) as never,
    snapshot: async (...args) => { const r = await host.client.snapshot(...args); return { ...r, ...(r.projects ? { projects: r.projects.map(p => ({ ...p, provider: 'claude' })) } : {}) }; } };
};
const metaCalls = () => shell.setThreadMeta.mock.calls.map(c => c[0]);

it('the native newPrivateThread action opens the private new-thread composer', async () => {
  render(<MobileApp client={clientWith([row('a', 'Alpha thread', [msg('a1', 'hi')])])} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await waitFor(() => expect(shell.handlers.threadAction).toBeTruthy(), { timeout: 3000 });
  await waitFor(() => expect(shell.setMode).toHaveBeenCalled(), { timeout: 3000 });
  await act(async () => { shell.handlers.threadAction({ action: 'newPrivateThread' } as never); });
  await waitFor(() => expect(shell.setMode.mock.calls.some(c => c[0] === 'new' && (c[1] as { title?: string })?.title === 'New private thread')).toBe(true), { timeout: 3000 });
});

it('an open private thread tells the native bar it is private and turns off pin, rename and archive', async () => {
  render(<MobileApp client={clientWith([row('priv', 'Private thread', [msg('p1', 'secret hello')], { private: true, privateOwner: 'd1', pinned: false })])} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await waitFor(() => expect(shell.handlers.selectThread).toBeTruthy(), { timeout: 3000 });
  await act(async () => { shell.handlers.selectThread({ id: 'priv' } as never); });
  await waitFor(() => expect(metaCalls().some(m => m.isPrivate === true)).toBe(true), { timeout: 3000 });
  const meta = metaCalls().filter(m => m.isPrivate === true).at(-1)!;
  expect(meta).toMatchObject({ canPin: false, canRename: false, canArchive: false });
});
