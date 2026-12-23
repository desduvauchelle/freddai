import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryViewCacheInvoke, createViewCache, listKey } from '../cache';
import type { ViewCacheInvoke } from '../cache';
import { currentViewScope } from './companion-cache';
import { disconnectedClient, type CompanionSnapshot } from './companion';
import { stripSnapshot } from './cached-view';

// Launch gate: until the disk cache read has settled the app shows a neutral background, never the connecting / empty UI, and native hears nothing.
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return {
    handlers,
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
  setConnection: vi.fn(async () => {}), setThreads: vi.fn(async () => {}), setThreadMeta: vi.fn(async () => {}),
  onNavBack: shell.on('navBack'), onDiagBatch: shell.on('diagBatch'), onComposerSend: shell.on('composerSend'), onConnectionTap: shell.on('connectionTap'), onConnectionRetry: shell.on('connectionRetry'), onComposerDraft: shell.on('composerDraft'), onThreadAction: shell.on('threadAction'), onSelectThread: shell.on('selectThread'),
  onSearch: shell.on('search'), onSetFilter: shell.on('setFilter'), onNewThread: shell.on('newThread'), onMoveProject: shell.on('moveProject'), onShowOlder: shell.on('showOlder'), onShowLess: shell.on('showLess'), onSetView: shell.on('setView'), onRecentPage: shell.on('recentPage'), onDashboard: shell.on('dashboard'),
}));
import { MobileApp } from './MobileApp';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia; });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const snap: CompanionSnapshot = { projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: true }, { id: 'b', name: 'Beta', color: '#445566', canStart: true }], threads: [{ id: 't1', project: 'a', title: 'Fix login', status: 'done', updated: 5, canReply: true, queued: 0, error: null, messages: [] }] };
const pending = () => new Promise<CompanionSnapshot>(() => {});
const modes = () => shell.setMode.mock.calls.map(c => c[0]);
const FLASH = ['Connecting to your Mac…', 'Check progress, reply, and start work from your iPhone.', 'Your Mac has no projects yet'];

/** A cache whose reads answer after `delay` ms (or never), like the real encrypted disk read. */
function slowCache(delay: number | 'never') {
  const base = createMemoryViewCacheInvoke();
  const invoke: ViewCacheInvoke = async (cmd, args) => {
    if (cmd === 'view_cache_get') { if (delay === 'never') return new Promise(() => {}); await new Promise(r => setTimeout(r, delay)); }
    return base(cmd, args);
  };
  return { base, invoke };
}
/** Records every DOM state: the flash UI must never exist in any of them. */
function watchForFlash() {
  const seen: string[] = [];
  const check = () => { const text = document.body.textContent ?? ''; for (const f of FLASH) if (text.includes(f) && !seen.includes(f)) seen.push(f); if (document.querySelector('.companion-project-skeleton')) seen.push('skeleton'); };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { seen, check, stop: () => observer.disconnect() };
}

it('cache present, boot read slow: no connecting UI at any point, native hears dashboard first and its first model has the cached cards', async () => {
  const { base, invoke } = slowCache(150);
  await createViewCache(base, currentViewScope()).put(listKey(), stripSnapshot(snap));
  const watch = watchForFlash();
  render(<MobileApp client={{ ...disconnectedClient, snapshot: pending }} viewCacheInvoke={invoke} />);
  watch.check();
  await waitFor(() => expect(shell.setMode).toHaveBeenCalled(), { timeout: 3000 });
  await waitFor(() => expect(shell.setDashboard).toHaveBeenCalled(), { timeout: 3000 });
  await act(async () => { await new Promise(r => setTimeout(r, 100)); });
  watch.stop();
  expect(watch.seen).toEqual([]);
  expect(modes()[0]).toBe('dashboard');
  expect(modes()).not.toContain('other');
  expect(shell.setDashboard.mock.calls[0][0].projects).toHaveLength(2);
});

it('no cache: the connecting screen still shows after the read settles (true first load), and native gets no empty model', async () => {
  const { invoke } = slowCache(50);
  render(<MobileApp client={{ ...disconnectedClient, snapshot: pending }} viewCacheInvoke={invoke} />);
  expect(await screen.findByText('Connecting to your Mac…')).toBeTruthy();
  await waitFor(() => expect(modes()).toContain('other'));
  expect(shell.setDashboard).not.toHaveBeenCalled();
});

it('a boot read that never answers falls through after the timeout with a named event', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const { invoke } = slowCache('never');
  render(<MobileApp client={{ ...disconnectedClient, snapshot: pending }} viewCacheInvoke={invoke} />);
  expect(screen.queryByText('Connecting to your Mac…')).toBeNull();
  expect(shell.setMode).not.toHaveBeenCalled();
  expect(await screen.findByText('Connecting to your Mac…', {}, { timeout: 3000 })).toBeTruthy();
  expect(info.mock.calls.some(c => String(c[1]).includes('mobile.boot.read_timeout'))).toBe(true);
});

it('a boot cache that errors settles the launch (the cache layer logs view_cache.error itself)', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const failing: ViewCacheInvoke = async () => { throw new Error('keychain locked'); };
  render(<MobileApp client={{ ...disconnectedClient, snapshot: pending }} viewCacheInvoke={failing} />);
  expect(await screen.findByText('Connecting to your Mac…', {}, { timeout: 3000 })).toBeTruthy();
  expect(info.mock.calls.some(c => String(c[1]).includes('view_cache.error') && String(c[1]).includes('keychain locked'))).toBe(true);
});

it('polls that change nothing visible push no further dashboard models', async () => {
  const { base, invoke } = slowCache(10);
  await createViewCache(base, currentViewScope()).put(listKey(), stripSnapshot(snap));
  render(<MobileApp client={{ ...disconnectedClient, snapshot: async () => structuredClone(snap) }} viewCacheInvoke={invoke} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenCalled(), { timeout: 3000 });
  await act(async () => { await new Promise(r => setTimeout(r, 1500)); });
  const settled = shell.setDashboard.mock.calls.length;
  await act(async () => { await new Promise(r => setTimeout(r, 3500)); });
  expect(shell.setDashboard.mock.calls.length).toBe(settled);
}, 15000);
