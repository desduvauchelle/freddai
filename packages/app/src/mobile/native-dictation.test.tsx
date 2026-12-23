import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { disconnectedClient, type CompanionClient, type CompanionSnapshot } from './companion';

// Composer dictation decisions: a plain release only fills the composer; only an explicit send (armed release) sends, exactly once, to the thread captured at release.
const shell = vi.hoisted(() => {
  const handlers: Record<string, (...args: never[]) => void> = {};
  const on = (name: string) => vi.fn(async (handler: (...args: never[]) => void) => { handlers[name] = handler; return () => {}; });
  return {
    handlers,
    setMode: vi.fn(async () => {}), setComposerText: vi.fn(async (_text: string, _files?: unknown[]) => {}), discardFiles: vi.fn(async () => {}), pickOption: vi.fn(async () => null as string | null),
    setDashboard: vi.fn(async (_model: unknown) => {}),
    setVoice: vi.fn(async () => {}), appendComposerText: vi.fn(async (_text: string, _submit?: boolean) => {}),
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

type Transcript = { text: string; durationMs: number; model: string };
const data: CompanionSnapshot = {
  projects: [{ id: 'p1', name: 'First', color: '#777', canStart: true, resolvedAssistant: 'a', assistants: [{ id: 'a', name: 'Personal', provider: 'claude' }] }],
  threads: [
    { id: 't1', project: 'p1', title: 'Old thread', status: 'done', updated: 5, messages: [], canReply: true, queued: 0, error: null },
    { id: 't2', project: 'p1', title: 'Other thread', status: 'done', updated: 4, messages: [], canReply: true, queued: 0, error: null },
  ],
};
const photo = { path: '/tmp/freddai-attachments/x/photo.jpg', name: 'photo.jpg', mime: 'image/jpeg', bytes: 1000 };
const clientWith = (extra: Partial<CompanionClient> = {}): CompanionClient => ({
  ...disconnectedClient, snapshot: async () => structuredClone(data), models: async () => [], voice: vi.fn(async () => ({ enabled: true, ready: true })),
  attachPath: vi.fn(async f => ({ id: `att-${f.name}`, name: f.name, bytes: 1000, mime: f.mime, sha256: '' })),
  reply: vi.fn(async () => {}), start: vi.fn(async () => 'new-thread'),
  transcribe: vi.fn(async (): Promise<Transcript> => ({ text: 'dictated words', durationMs: 900, model: 'fixture' })), ...extra,
});
const rawModeCalls = () => shell.setMode.mock.calls as unknown as [string, Record<string, unknown>][];
const lastMode = () => rawModeCalls().at(-1)?.[0];
type Record_ = (path: string, ms: number, draft?: { text: string; files: unknown[]; send?: boolean; id?: string }) => unknown;
const record: Record_ = (path, ms, draft) => (shell.handlers.voiceRecorded as unknown as Record_)(path, ms, draft);
async function openThread(client: CompanionClient, id = 't1') {
  render(<MobileApp client={client} />);
  await waitFor(() => expect(lastMode()).toBe('dashboard'));
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id }); });
  await waitFor(() => expect(lastMode()).toBe('conversation'));
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
}
const voiceLines = () => (vi.mocked(console.info).mock.calls as unknown[][]).filter(call => call[0] === '[voice]');
const decisions = () => voiceLines().filter(call => call[1] === 'dictate.decision').map(call => (call[2] as { outcome: string }).outcome);

beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('a plain release puts the draft plus transcript back in the composer with its attachments and sends nothing', async () => {
  const client = clientWith();
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 900, { text: 'Typed before', files: [photo], send: false, id: 'rec-1' }); });
  await waitFor(() => expect(shell.setComposerText).toHaveBeenCalledWith('Typed before dictated words', [photo]));
  expect(client.reply).not.toHaveBeenCalled();
  expect(client.start).not.toHaveBeenCalled();
  expect(client.attachPath).not.toHaveBeenCalled();
  expect(decisions()).toEqual(['drafted']);
});

it('an armed release sends the draft, transcript and attachments to the thread exactly once', async () => {
  const client = clientWith();
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 900, { text: 'Typed before', files: [photo], send: true, id: 'rec-1' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(1));
  expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: 'Typed before dictated words', options: expect.objectContaining({ attachments: ['att-photo.jpg'] }) }));
  expect(shell.setComposerText).not.toHaveBeenCalled();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(client.reply).toHaveBeenCalledTimes(1);
  expect(decisions()).toEqual(['sent']);
});

it('the same recording id never produces a second send, however many native paths report it', async () => {
  const client = clientWith();
  await openThread(client);
  await act(async () => {
    record('/tmp/a.m4a', 900, { text: 'Once', files: [], send: true, id: 'rec-dup' });
    record('/tmp/a.m4a', 900, { text: '', files: [], send: true, id: 'rec-dup' });
  });
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(1));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(client.transcribe).toHaveBeenCalledTimes(1);
  expect(client.reply).toHaveBeenCalledTimes(1);
  expect(voiceLines().some(call => call[1] === 'dictate.duplicate_ignored')).toBe(true);
});

it('an armed send still goes to the original thread when the user navigated elsewhere before transcription finished', async () => {
  let finish!: (value: Transcript) => void;
  const client = clientWith({ transcribe: vi.fn(() => new Promise<Transcript>(resolve => { finish = resolve; })) });
  await openThread(client, 't1');
  await act(async () => { record('/tmp/a.m4a', 900, { text: 'Typed', files: [], send: true, id: 'rec-away' }); });
  await act(async () => { shell.handlers.navBack(); });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't2' }); });
  await waitFor(() => expect(lastMode()).toBe('conversation'));
  await act(async () => { finish({ text: 'words', durationMs: 900, model: 'fixture' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(1));
  expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: 'Typed words' }));
  expect(client.reply).not.toHaveBeenCalledWith(expect.objectContaining({ thread: 't2' }));
  expect(client.start).not.toHaveBeenCalled();
  expect(shell.setComposerText).not.toHaveBeenCalled();
});

it('an armed release that tap-Send would refuse keeps the text as a draft and says it was not sent', async () => {
  const client = clientWith();
  render(<MobileApp client={client} />);
  await waitFor(() => expect(lastMode()).toBe('dashboard'));
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
  await act(async () => { record('/tmp/a.m4a', 900, { text: 'Typed', files: [photo], send: true, id: 'rec-refused' }); });
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('Dictation was not sent: No conversation is open') })));
  expect(shell.setComposerText).toHaveBeenCalledWith('Typed dictated words', [photo]);
  expect(client.reply).not.toHaveBeenCalled();
  expect(client.start).not.toHaveBeenCalled();
  expect(decisions()).toEqual(['errored']);
});

it('an empty transcript is never sent: it says so and hands the draft and attachments back', async () => {
  const client = clientWith({ transcribe: vi.fn(async () => ({ text: '  ', durationMs: 300, model: 'fixture' })) });
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 300, { text: 'Typed', files: [photo], send: true, id: 'rec-empty' }); });
  expect((await screen.findByRole('alert')).textContent).toContain("Didn't catch anything");
  expect(shell.setComposerText).toHaveBeenCalledWith('Typed', [photo]);
  expect(client.reply).not.toHaveBeenCalled();
  expect(decisions()).toEqual(['empty']);
});

it('a failed transcription is never sent: it reports the failure and hands the draft and attachments back', async () => {
  const client = clientWith({ transcribe: vi.fn(async () => { throw new Error('model missing'); }) });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 900, { text: 'Typed', files: [photo], send: true, id: 'rec-fail' }); });
  expect((await screen.findByRole('alert')).textContent).toContain('Dictation failed: model missing');
  expect(shell.setComposerText).toHaveBeenCalledWith('Typed', [photo]);
  expect(client.reply).not.toHaveBeenCalled();
  expect(decisions()).toEqual(['failed']);
});

it('an older native bundle without the send flag leaves the transcript in the composer and logs it', async () => {
  const client = clientWith();
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 900, { text: 'Typed', files: [] }); });
  await waitFor(() => expect(shell.setComposerText).toHaveBeenCalledWith('Typed dictated words', []));
  expect(client.reply).not.toHaveBeenCalled();
  expect(voiceLines().some(call => call[1] === 'dictate.legacy_no_send_flag')).toBe(true);
});

it('an older native bundle that owns the draft gets the transcript appended, never submitted', async () => {
  const client = clientWith();
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 900); });
  await waitFor(() => expect(shell.appendComposerText).toHaveBeenCalledWith('dictated words', false));
  expect(client.reply).not.toHaveBeenCalled();
  expect(voiceLines().some(call => call[1] === 'dictate.legacy_no_draft')).toBe(true);
});

it('an armed send behaves like tap-Send while the agent is working: it queues behind the running turn', async () => {
  const snap = structuredClone(data);
  snap.threads[0] = { ...snap.threads[0], status: 'running' };
  const client = clientWith({ snapshot: async () => structuredClone(snap) });
  await openThread(client);
  await act(async () => { record('/tmp/a.m4a', 900, { text: '', files: [], send: true, id: 'rec-busy' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: 'dictated words' })));
  expect(shell.setComposerText).not.toHaveBeenCalled();
  expect(decisions()).toEqual(['sent']);
});
