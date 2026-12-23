import { act, cleanup, render, screen, within } from '@testing-library/react';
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
  hasNativeVoiceCall: () => false, hasNativeDashboardContent: () => true, isNativeShell: () => true, probeNativeShell: async () => true, useNativeShell: () => true,
  setWebOverlay: async () => {}, onWebOverlayClosed: async () => () => {}, setMode: shell.setMode, setComposerText: shell.setComposerText, discardFiles: shell.discardFiles, pickOption: shell.pickOption,
  setVoice: shell.setVoice, appendComposerText: shell.appendComposerText, onVoiceRecorded: shell.on('voiceRecorded'), onVoiceError: shell.on('voiceError'),
  setDashboard: shell.setDashboard, onDashboardAction: shell.on('dashboardAction'), consumePendingNotification: shell.consumePendingNotification,
  setConnection: vi.fn(async () => {}), setThreads: vi.fn(async () => {}), setThreadMeta: vi.fn(async () => {}),
  onNavBack: shell.on('navBack'), onDiagBatch: shell.on('diagBatch'), onComposerSend: shell.on('composerSend'), onConnectionTap: shell.on('connectionTap'), onConnectionRetry: shell.on('connectionRetry'), onComposerDraft: shell.on('composerDraft'), onThreadAction: shell.on('threadAction'), onSelectThread: shell.on('selectThread'),
  onSearch: shell.on('search'), onSetFilter: shell.on('setFilter'), onNewThread: shell.on('newThread'), onMoveProject: shell.on('moveProject'), onShowOlder: shell.on('showOlder'), onShowLess: shell.on('showLess'), onSetView: shell.on('setView'), onRecentPage: shell.on('recentPage'), onDashboard: shell.on('dashboard'),
}));
import { MobileApp } from './MobileApp';
import { ThreadHeader } from './ThreadHeader';
import { setNativePlatform } from './native-platform';

const snapshot: CompanionSnapshot = {
  projects: [
    { id: 'p1', name: 'Lucy Web', color: '#2fa37a', canStart: true },
    { id: 'cmd', name: 'Master Chief', color: '#777', kind: 'commander', canStart: true } as never,
  ],
  threads: [{ id: 't1', project: 'p1', title: 'Pricing page copy', status: 'done', updated: 5, canReply: true, queued: 0, error: null, messages: [{ id: 'm1', role: 'user', text: 'Hi' }] }],
};
const client = (): CompanionClient => ({ ...disconnectedClient, snapshot: async () => structuredClone(snapshot), models: async () => [] });
async function openThread() {
  render(<MobileApp client={client()} />);
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  return screen.findByRole('banner', { name: 'Pricing page copy header' });
}

beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; Element.prototype.scrollIntoView = vi.fn(); });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); setNativePlatform(null); });

it('iOS: a regular thread header has no avatar and shows the project name and the thread title', async () => {
  setNativePlatform('ios');
  const header = await openThread();
  expect(header.querySelector('.companion-fh-avatar-wrap, .companion-fh-avatar, .companion-fh-open')).toBeNull();
  expect(within(header).queryByRole('button')).toBeNull();
  expect(header.querySelector('.companion-fh-center')?.getAttribute('data-avatarless')).toBe('true');
  expect(within(header).getByText('Lucy Web')).toBeTruthy();
  expect(within(header).getByText('Pricing page copy')).toBeTruthy();
});

it('a native shell that does not report iOS (Android) keeps the avatar in a regular thread header', async () => {
  const header = await openThread();
  expect(header.querySelector('.companion-fh-avatar-wrap')).not.toBeNull();
  expect(within(header).getByRole('button', { name: 'Open Master Chief' })).toBeTruthy();
  expect(header.querySelector('[data-avatarless]')).toBeNull();
  expect(within(header).getByText(/Lucy Web/)).toBeTruthy();
});

it('ThreadHeader draws the avatar by default and omits it with showAvatar={false} (Master Chief keeps the default)', () => {
  const props = { title: 'Master Chief', mood: 0, mascotLabel: 'Ready', avatarLabel: 'Open Master Chief', onAvatar: () => {} };
  const { container, rerender } = render(<ThreadHeader {...props} />);
  expect(container.querySelector('.companion-fh-avatar-wrap')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Open Master Chief' })).toBeTruthy();
  rerender(<ThreadHeader {...props} showAvatar={false} project={{ name: 'Lucy Web', color: '#2fa37a' }} attention="Failed" />);
  expect(container.querySelector('.companion-fh-avatar-wrap')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(container.querySelector('small')?.textContent).toBe('Failed · Lucy Web');
});
