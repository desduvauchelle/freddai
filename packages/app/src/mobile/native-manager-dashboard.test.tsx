import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient, withLatency } from './fixture-client';
import { navDiagnostics } from './nav-diagnostics';

// Native iOS shell with a recorded bridge; the fake Mac answers with relay-like latency.
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return { handlers, setMode: vi.fn(async (..._args: unknown[]) => {}), setComposerText: vi.fn(async () => {}), discardFiles: vi.fn(async () => {}), pickOption: vi.fn(async () => null as string | null),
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
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); navDiagnostics.reset(); });
afterEach(cleanup);
const sleep = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const dashboardAction = (event: { action: string; project?: string }) => act(async () => { (shell.handlers.dashboardAction as (p: typeof event) => void)(event); });
const navBack = () => act(async () => { (shell.handlers.navBack as () => void)(); });
const modes = () => shell.setMode.mock.calls.map(([mode, options]) => `${mode}${(options as { threadSheet?: boolean })?.threadSheet ? '+sheet' : ''}`);

it('dashboard Manager button over a slow link: opens the first run directly, keeps the pills, swipe-down returns to the dashboard, no request loop', async () => {
  const events: { event: string; detail: Record<string, unknown> }[] = [];
  const client = withLatency(createFixtureClient(), [300, 900]);
  client.log = (event, detail = {}) => { events.push({ event, detail }); };
  const requests: { op: string; at: number }[] = [];
  const count = (op: string, fn: (...a: never[]) => unknown) => (...args: never[]) => { requests.push({ op, at: Date.now() }); return fn(...args); };
  client.summaries = { ...client.summaries!, get: count('day_summary', client.summaries!.get as never) as never };
  client.commander = { ...client.commander!, state: count('commander_state', client.commander!.state as never) as never };
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard.mock.calls.length).toBeGreaterThan(0), { timeout: 5000 });
  await waitFor(() => expect(modes().at(-1)).toBe('dashboard'), { timeout: 5000 });
  const modesBefore = shell.setMode.mock.calls.length;

  await dashboardAction({ action: 'manager', project: 'lucy-web' });
  // Sample what the sheet shows while the Mac answers: never the project's thread list.
  const frames: string[] = [];
  for (let i = 0; i < 25; i++) {
    frames.push(screen.queryByText(/(This is|What should I be doing for) Lucy Web/) ? 'first-run' : screen.queryByRole('tablist', { name: 'Project sections' }) ? 'thread-list' : 'other');
    await sleep(100);
  }
  const navModes = modes().slice(modesBefore);
  console.info('[repro] frames', frames.join(','), 'modes', navModes.join(' > '));
  expect.soft(frames).not.toContain('thread-list');
  expect.soft(navModes).not.toContain('project+sheet');
  expect.soft(frames.at(-1)).toBe('first-run');

  // The pills stay while the user reads: 6 s of polling later they are still there.
  const pills: string[] = [];
  for (let i = 0; i < 12; i++) { await sleep(500); pills.push(screen.queryByRole('group', { name: 'Suggestions' }) ? 'P' : '-'); }
  console.info('[repro] pills', pills.join(''));
  expect.soft(pills.join('')).toBe('P'.repeat(12));

  // Swipe-down: the native sheet is already gone and reports navBack; the web layer must land on the dashboard and tell native so.
  const beforeBack = shell.setMode.mock.calls.length;
  await navBack();
  await sleep(300);
  const afterBack = modes().slice(beforeBack);
  console.info('[repro] after swipe', afterBack.join(' > '));
  expect.soft(afterBack.at(-1)).toBe('dashboard');
  expect.soft(afterBack.some(m => m.endsWith('+sheet'))).toBe(false);

  // No request loop at any point: per one-second window, at most 3 day_summary (one poll of three dates) and 3 commander_state
  // (Master Chief's dashboard poll, the manager's poll and the one open check can coincide once; a loop would be sustained).
  const perSecond = (op: string) => { const at = requests.filter(r => r.op === op).map(r => r.at); return Math.max(0, ...at.map(t => at.filter(u => u >= t && u < t + 1000).length)); };
  console.info('[repro] max/s day_summary', perSecond('day_summary'), 'commander_state', perSecond('commander_state'));
  expect(perSecond('day_summary')).toBeLessThanOrEqual(3);
  expect(perSecond('commander_state')).toBeLessThanOrEqual(3);
  expect(events.filter(e => e.event === 'perf.loop')).toEqual([]);
  console.info('[repro] nav', events.filter(e => e.event === 'nav').map(e => JSON.stringify(e.detail)).join('\n'));
}, 30000);
