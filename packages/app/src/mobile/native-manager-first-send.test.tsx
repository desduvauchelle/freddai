import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient } from './fixture-client';

// Native iOS shell with a recorded bridge: the manager first-run runs in native mode on the phone (floating web header, native composer).
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return { handlers, setMode: vi.fn(async () => {}), setComposerText: vi.fn(async () => {}), discardFiles: vi.fn(async () => {}), pickOption: vi.fn(async () => null as string | null),
    setDashboard: vi.fn(async (_model: unknown) => {}), setVoice: vi.fn(async () => {}), appendComposerText: vi.fn(async () => {}), consumePendingNotification: vi.fn(async () => null as string | null), on };
});
vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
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

beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(cleanup);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const dashboardAction = (event: { action: string; project?: string }) => act(async () => { (shell.handlers.dashboardAction as (p: typeof event) => void)(event); });
const composerSend = (text: string) => act(async () => { (shell.handlers.composerSend as (t: string, f: unknown[]) => void)(text, []); });

function frame() {
  const firstRun = !!screen.queryByText(/(This is|What should I be doing for) Lucy Web/);
  const bubble = screen.queryAllByText('status please').length > 0;
  const header = !!screen.queryByRole('banner', { name: /Lucy Web manager header/ });
  const alert = screen.queryAllByRole('alert').map(a => a.textContent).join('|');
  return { firstRun, bubble, header, alert };
}

it('native: a first manager message shows the sent bubble and keeps the manager header, including while the thread is missing from snapshots', async () => {
  const client = createFixtureClient();
  const ensureOriginal = client.commander!.ensureManager!.bind(client.commander);
  client.commander!.ensureManager = async project => { await sleep(150); return ensureOriginal(project); };
  const startOriginal = client.start.bind(client);
  let startedAt = 0, startedId = '';
  client.start = async input => { await sleep(150); startedId = await startOriginal(input); startedAt = Date.now(); return startedId; };
  const snapshotOriginal = client.snapshot.bind(client);
  client.snapshot = async (signal, thread) => { const snap = await snapshotOriginal(signal, thread); if (startedId && Date.now() - startedAt < 2500) snap.threads = snap.threads.filter(t => t.id !== startedId); return snap; };
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.handlers.dashboardAction).toBeTruthy());
  await waitFor(() => expect((shell.setDashboard.mock.calls.length)).toBeGreaterThan(0));
  await dashboardAction({ action: 'manager', project: 'lucy-web' });
  await waitFor(() => expect(frame().firstRun).toBe(true));
  expect(frame().header).toBe(true);
  await composerSend('status please');
  const frames: string[] = [];
  const end = Date.now() + 3800;
  while (Date.now() < end) { const f = frame(); frames.push(`${f.firstRun ? 'R' : '-'}${f.bubble ? 'B' : '-'}${f.header ? 'H' : '-'}${f.alert ? '!' : ''}`); await act(async () => { await sleep(100); }); }
  // At every moment after the send the user sees something of theirs: the sent bubble or (before ensure returns) the first-run state; the header never goes away.
  expect(frames.every(f => f.includes('H'))).toBe(true);
  expect(frames.every(f => f.includes('R') || f.includes('B'))).toBe(true);
}, 20000);
