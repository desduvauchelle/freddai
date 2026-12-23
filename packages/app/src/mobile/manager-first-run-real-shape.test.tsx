import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient, withLatency } from './fixture-client';
import { applyRealShape, REAL_SHAPE_PROJECT } from './fixture-real-shape';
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
const composerSend = (text: string) => act(async () => { (shell.handlers.composerSend as (t: string, f: unknown[]) => void)(text, []); });
const navBack = () => act(async () => { (shell.handlers.navBack as () => void)(); });
const modes = () => shell.setMode.mock.calls.map(([mode, options]) => `${mode}${(options as { threadSheet?: boolean })?.threadSheet ? '+sheet' : ''}`);

// The phone froze ~1.5 s after the dashboard Manager button opened a first run on a heavy real account (2026-12-08): pills shown, then gone,
// no further request from the web layer. This replays that account's data shape (fixture-real-shape.ts, placeholder text) through the same flow.
it('heavy real-shaped account: dashboard Manager opens the first run, pills stay through the polls, no stall or loop, send and swipe-down work', async () => {
  const events: { event: string; detail: Record<string, unknown> }[] = [];
  const client = withLatency(applyRealShape(createFixtureClient()), [300, 900]);
  client.log = (event, detail = {}) => { events.push({ event, detail }); };
  const requests: { op: string; at: number }[] = [];
  const count = <F extends (...a: never[]) => unknown>(op: string, fn: F) => ((...args: never[]) => { requests.push({ op, at: Date.now() }); return fn(...args); }) as unknown as F;
  client.summaries = { ...client.summaries!, get: count('day_summary', client.summaries!.get) };
  client.commander = { ...client.commander!, state: count('commander_state', client.commander!.state), proposals: count('commander_proposals', client.commander!.proposals) };
  const started: string[] = [];
  const start = client.start.bind(client);
  client.start = async input => { started.push(input.project); return start(input); };
  render(<MobileApp client={client} />);
  await waitFor(() => expect(modes().at(-1)).toBe('dashboard'), { timeout: 5000 });
  // Let the dashboard polls (Master Chief, day summaries) answer at least once, as on the phone.
  await sleep(1500);

  await dashboardAction({ action: 'manager', project: REAL_SHAPE_PROJECT });
  // ~8 s: covers the moment of the freeze (the next Master Chief + day summary poll, 1.5-2 s in) and another poll after it.
  // Each 250 ms step must come back on time: a synchronous hang or a render storm shows up as a late step.
  const pills: string[] = [], late: number[] = [];
  for (let i = 0; i < 32; i++) {
    const t0 = performance.now();
    await sleep(250);
    const took = performance.now() - t0;
    if (took > 1000) late.push(Math.round(took));
    pills.push(screen.queryByRole('group', { name: 'Suggestions' }) ? 'P' : '-');
  }
  expect(late).toEqual([]);
  expect(pills.join('').replace(/^-{0,4}/, '')).toMatch(/^P+$/);
  expect(screen.getByText(/What should I be doing for Lucy Web/)).toBeTruthy();
  expect(events.filter(e => e.event === 'perf.loop')).toEqual([]);
  const perSecond = (op: string) => { const at = requests.filter(r => r.op === op).map(r => r.at); return Math.max(0, ...at.map(t => at.filter(u => u >= t && u < t + 1000).length)); };
  expect(perSecond('day_summary')).toBeLessThanOrEqual(3);
  expect(perSecond('commander_state')).toBeLessThanOrEqual(3);
  expect(perSecond('commander_proposals')).toBeLessThanOrEqual(3);

  // The first send creates the manager and starts its conversation.
  await composerSend('status please');
  await waitFor(() => expect(started).toEqual([`${REAL_SHAPE_PROJECT}-manager`]), { timeout: 8000 });
  await waitFor(() => expect(screen.queryAllByText('status please').length).toBeGreaterThan(0), { timeout: 8000 });

  // Swipe-down returns to a working dashboard.
  const beforeBack = shell.setMode.mock.calls.length;
  await navBack();
  await sleep(400);
  expect(modes().slice(beforeBack).at(-1)).toBe('dashboard');
}, 40000);
