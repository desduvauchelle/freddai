import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectedClient, type CompanionClient, type CompanionSnapshot } from './companion';
import { modelPillLabel } from './native-home';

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
import { COMPANION_RECENT_PAGING } from '../recentThreads';

const assistants = [{ id: 'a', name: 'Personal', provider: 'claude' }, { id: 'b', name: 'Work', provider: 'codex' }];
const data: CompanionSnapshot = {
  projects: [
    { id: 'p1', name: 'First', color: '#777', canStart: true, resolvedAssistant: 'a', assistants },
    { id: 'p2', name: 'Second', color: '#777', canStart: true, resolvedAssistant: 'a', assistants },
  ],
  threads: [{ id: 't1', project: 'p1', title: 'Old thread', status: 'done', updated: 5, messages: [], canReply: true, queued: 0, error: null }],
};
const file = { path: '/tmp/freddai-attachments/x/photo.jpg', name: 'photo.jpg', mime: 'image/jpeg', bytes: 1000 };
const clientWith = (extra: Partial<CompanionClient> = {}): CompanionClient => ({
  ...disconnectedClient, snapshot: async () => structuredClone(data), models: async () => [],
  attachPath: vi.fn(async f => ({ id: `att-${f.name}`, name: f.name, bytes: 1000, mime: f.mime, sha256: '' })),
  start: vi.fn(async () => 'new-thread'), ...extra,
});
const rawModeCalls = () => shell.setMode.mock.calls as unknown as [string, Record<string, unknown>][];
// Most assertions predate the `call` payload; they compare mode and options without it.
const modeCalls = () => rawModeCalls().map(([mode, { call: _call, ...options }]) => [mode, options] as [string, Record<string, unknown>]);
// The call controls (End call, Mute, Speak, errors) are native and replace the thread's composer; JS pushes their state in `set_mode`.
const lastCall = () => rawModeCalls().at(-1)?.[1]?.call as { active?: boolean; inline?: boolean } | undefined;
const expectInlineCall = async () => { await waitFor(() => expect(lastCall()).toEqual(expect.objectContaining({ active: true, inline: true }))); expect(screen.queryByRole('button', { name: 'End call' })).toBeNull(); };
const endNativeCall = () => act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'hangup' }); });
/** Taps in the shared agent picker, which every native agent/model button opens. */
const pick = async (...names: (string | RegExp)[]) => { for (const name of names) { const button = await within(await screen.findByRole('dialog')).findByRole('button', { name }); await act(async () => { fireEvent.click(button); }); } };
const send = (text: string, files: unknown[] = []) => act(async () => { (shell.handlers.composerSend as (t: string, f: unknown[]) => void)(text, files); });

// A created thread opens as a full-page conversation (sheets only come from list taps).
async function openFullPageConversation() {
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { shell.handlers.newThread(); });
  await send('Hello');
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: false })]));
}

// Composer tests enter New thread through the same explicit native action as users.
const catalogModel = (model: string) => ({ model, displayName: model, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }) as never;
async function renderNew(ui: Parameters<typeof render>[0]) {
  const result = render(ui);
  await act(async () => { shell.handlers.newThread(); });
  return result;
}

beforeAll(() => {
  // Reduced motion keeps the mascot static in jsdom.
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never;
});
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); delete document.documentElement.dataset.freddaiNativePlatform; });

it('launches on Dashboard with the drawer closed, even when threads and a remembered project exist', async () => {
  localStorage.setItem('freddai.companion.lastThread', 't1');
  localStorage.setItem('freddai.companion.lastProject', 'p2');
  render(<MobileApp client={clientWith()} />);
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['dashboard', { title: 'Dashboard' }]));
  expect(modeCalls().every(([mode, options]) => mode !== 'new' && mode !== 'conversation' && !options?.openDrawer)).toBe(true);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('What should we work on today?')).toBeNull();
  await act(async () => { shell.handlers.newThread(); });
  expect(await screen.findByRole('button', { name: /^Project:/ })).toBeTruthy();
  expect(modeCalls().at(-1)?.[0]).toBe('new');
});

it('starts a thread with the chosen project, agent and model, then opens the conversation', async () => {
  const client = clientWith({ models: async () => [catalogModel('gpt-x')] });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  shell.pickOption.mockResolvedValueOnce('p2');
  await act(async () => { screen.getByRole('button', { name: 'Project: First' }).click(); });
  await screen.findByRole('button', { name: 'Project: Second' });
  await act(async () => { screen.getByRole('button', { name: /^Coding agent/ }).click(); });
  await pick('Codex · Work', 'Done');
  await screen.findByRole('button', { name: 'Coding agent: Codex · Work' });
  await act(async () => { (shell.handlers.threadAction as (p: {action: string}) => void)({action:'model'}); });
  await pick(/^Custom/, 'gpt-x', 'High', 'Done');
  shell.pickOption.mockResolvedValueOnce('bypass');
  await act(async () => { (shell.handlers.threadAction as (p: {action: string}) => void)({action:'permissions'}); });
  await send('Build the thing');
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({
    project: 'p2', assistant: 'b', prompt: 'Build the thing', options: expect.objectContaining({ model: 'gpt-x', effort: 'high', permission_mode: 'bypass', attachments: [] }),
  })));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  expect(localStorage.getItem('freddai.companion.lastProject')).toBe('p2');
});

it('reopens on the last used project', async () => {
  localStorage.setItem('freddai.companion.lastProject', 'p2');
  await renderNew(<MobileApp client={clientWith()} />);
  expect(await screen.findByRole('button', { name: 'Project: Second' })).toBeTruthy();
});

it('uploads native attachments by path, sends their ids, and discards the tmp files after success', async () => {
  const client = clientWith();
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('See photo', [file]);
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ attachments: ['att-photo.jpg'] }) })));
  expect(client.attachPath).toHaveBeenCalledWith(file, expect.any(Function));
  await waitFor(() => expect(shell.discardFiles).toHaveBeenCalledWith([file.path]));
});

it('shows an upload spinner until the attachment finishes, then no sending text in the thread', async () => {
  let finishUpload!: (value: { id: string; name: string; bytes: number; mime: string; sha256: string }) => void;
  let finishSend!: (id: string) => void;
  const client = clientWith({
    attachPath: vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<CompanionClient['attachPath']>>>>(resolve => { finishUpload = resolve; })),
    start: vi.fn(() => new Promise<string>(resolve => { finishSend = resolve; })),
  });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('See upload', [file]);
  const status = await screen.findByText('Uploading 1 of 1: photo.jpg…');
  const report = vi.mocked(client.attachPath!).mock.calls[0]?.[1];
  expect(report).toBeTypeOf('function');
  await act(async () => report!(50));
  expect(await screen.findByText(/photo.jpg.*50%/)).toBeTruthy();
  expect(status.querySelector('svg')).toBeTruthy();
  await act(async () => finishUpload({ ...file, id: 'att-photo.jpg', sha256: '' }));
  await waitFor(() => expect(screen.queryByText(/Uploading 1 of 1/)).toBeNull());
  expect(screen.queryByText('Sending…')).toBeNull();
  await act(async () => finishSend('thread-upload'));
});

it('opens a clean new task and persists its send while the previous photo is uploading', async () => {
  let finish!: (attachment: { id: string; name: string; bytes: number; mime: string; sha256: string }) => void;
  const client = clientWith({ attachPath: vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<CompanionClient['attachPath']>>>>(resolve => { finish = resolve; })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('First task', [file]);
  await screen.findByText('Uploading 1 of 1: photo.jpg…');
  await act(async () => { shell.handlers.newThread(); });
  expect(screen.queryByText('First task')).toBeNull();
  await send('Second task');
  const queue = JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]');
  expect(queue.map((item: { prompt: string }) => item.prompt)).toEqual(['First task', 'Second task']);
  await act(async () => finish({ ...file, id: 'attachment', sha256: '' }));
  await waitFor(() => expect(client.start).toHaveBeenCalledTimes(2));
});

it('retains rejected text and chips in the outbox without overwriting the next draft', async () => {
  const client = clientWith({ start: vi.fn(async () => { throw new Error('Mac said no'); }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Try again', [file]);
  expect(await screen.findByText('Mac said no')).toBeTruthy();
  expect(shell.setComposerText).not.toHaveBeenCalledWith('Try again', [file]);
  expect(JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]')[0]).toMatchObject({ prompt: 'Try again', nativeFiles: [file], blocked: true });
  expect(shell.discardFiles).not.toHaveBeenCalled();
});

it('refuses more than 20 files without uploading and restores the composer', async () => {
  const client = clientWith();
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  const many = Array.from({ length: 21 }, (_, i) => ({ ...file, path: `/tmp/freddai-attachments/${i}/f.jpg` }));
  await send('Too many', many);
  expect(client.attachPath).not.toHaveBeenCalled();
  expect(client.start).not.toHaveBeenCalled();
  expect(shell.setComposerText).toHaveBeenCalledWith('Too many', many);
});

it('returns from a conversation to the native home on Android Back without starting work', async () => {
  const client = clientWith();
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('new'));
  expect(client.start).not.toHaveBeenCalled();
});

it('shows the mic only when the Mac reports dictation ready, and appends the transcript of an older native bundle without submitting it', async () => {
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => ({ text: 'hello there', durationMs: 900, model: 'base' })) });
  await renderNew(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
  await act(async () => { (shell.handlers.voiceRecorded as (p: string, ms: number) => void)('/tmp/freddai-attachments/x/dictation.m4a', 900); });
  await waitFor(() => expect(shell.appendComposerText).toHaveBeenCalledWith('hello there', false));
  expect(client.transcribe).toHaveBeenCalledWith({ path: '/tmp/freddai-attachments/x/dictation.m4a' });
  expect(shell.setVoice).toHaveBeenCalledWith(true, 'transcribing');
  expect(shell.setVoice).toHaveBeenLastCalledWith(true, 'idle');
});

it('adds no status text to the thread while a voice message uploads, transcribes and sends', async () => {
  let finish!: (value: { text: string; durationMs: number; model: string }) => void;
  let finishSend!: (id: string) => void;
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), start: vi.fn(() => new Promise<string>(resolve => { finishSend = resolve; })),
    transcribe: vi.fn(() => new Promise<{ text: string; durationMs: number; model: string }>(resolve => { finish = resolve; })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
  await act(async () => { void (shell.handlers.voiceRecorded as (p: string, ms: number, draft: object) => unknown)('/tmp/freddai-attachments/x/dictation.m4a', 900, { text: '', files: [], send: true, id: 'rec-a' }); });
  await waitFor(() => expect(client.transcribe).toHaveBeenCalled());
  const noStatus = () => expect(screen.queryByText(/Uploading recording|Transcribing on your Mac|Sending…/)).toBeNull();
  noStatus();
  expect(shell.setVoice).toHaveBeenLastCalledWith(true, 'transcribing');
  await act(async () => finish({ text: 'hello there', durationMs: 900, model: 'base' }));
  await waitFor(() => expect(client.start).toHaveBeenCalled());
  expect(screen.getAllByText('hello there').length).toBeGreaterThan(0);
  noStatus();
  await act(async () => finishSend('voice-thread'));
});

it('hides the mic when dictation is not ready and surfaces transcription and microphone errors', async () => {
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: false })), transcribe: vi.fn(async () => { throw new Error('Voice dictation is turned off on the Mac'); }) });
  await renderNew(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(false));
  expect(shell.setVoice).not.toHaveBeenCalledWith(true);
  await act(async () => { (shell.handlers.voiceRecorded as (p: string, ms: number) => void)('/tmp/freddai-attachments/x/dictation.m4a', 900); });
  expect((await screen.findByRole('alert')).textContent).toContain('Voice dictation is turned off on the Mac');
  expect(shell.appendComposerText).not.toHaveBeenCalled();
  // A concurrent availability refresh may hide the mic again without changing its idle state.
  expect(shell.setVoice).toHaveBeenCalledWith(false, 'idle');
  await act(async () => { (shell.handlers.voiceError as (m: string) => void)('Microphone access is off — enable it in Settings › Freddai'); });
  expect((await screen.findByRole('alert')).textContent).toContain('Microphone access is off');
});

it('reports unknown dictation availability accurately and keeps the mic hidden', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = clientWith({ voice: vi.fn(async () => { throw new Error('Unknown composer operation'); }) });
  await renderNew(<MobileApp client={client} />);
  expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t check dictation availability: Unknown composer operation');
  expect(warn).toHaveBeenCalledWith('[voice]', expect.any(String), 'Unknown composer operation');
  expect(shell.setVoice).not.toHaveBeenCalledWith(true);
  warn.mockRestore();
});

it('shows an accepted new message without a Mac handoff or queue label while the snapshot catches up', async () => {
  await renderNew(<MobileApp client={clientWith()} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Start this work');
  // The header pill shows the thread title too; the message itself must be in the transcript.
  await waitFor(() => expect(screen.getAllByText('Start this work').some(el => !el.closest('.companion-fh'))).toBe(true));
  expect(screen.queryByText('Queued on your Mac')).toBeNull();
  expect(screen.queryByText('Continue this thread on your Mac.')).toBeNull();
  expect(screen.getByText('Starting…')).toBeTruthy();
});

it.each(['starting', 'running', 'waiting'])('puts a %s-thread send straight in the queue before the host acknowledges it', async status => {
  const snapshot = structuredClone(data);
  snapshot.threads[0].status = status;
  let accept!: () => void;
  const reply = vi.fn((_input: Parameters<CompanionClient['reply']>[0]) => new Promise<void>(resolve => { accept = resolve; }));
  await renderNew(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot), reply, queue: vi.fn(async () => {}) })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await send('Queue this immediately');
  const queue = screen.getByRole('region', { name: 'Message queue' });
  expect(within(queue).getByText('Queue this immediately')).toBeTruthy();
  expect(within(queue).getAllByRole('button').filter(button => !/^(Delete|Clear all)/.test(button.getAttribute('aria-label') ?? '')).every(button => (button as HTMLButtonElement).disabled)).toBe(true);
  expect(screen.queryByRole('article', { name: 'Your message' })).toBeNull();
  await act(async () => { accept(); });
  expect(within(screen.getByRole('region', { name: 'Message queue' })).getByText('Queue this immediately')).toBeTruthy();
  expect(screen.queryByRole('article', { name: 'Your message' })).toBeNull();
  snapshot.threads[0].queue = [{ id: `phone:${reply.mock.calls[0][0].requestId}`, prompt: 'Queue this immediately', attachments: 0 }];
  snapshot.threads[0].queued = 1;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Message queue' })).getAllByRole('button').every(button => !(button as HTMLButtonElement).disabled)).toBe(true));
  expect(screen.getAllByText('Queue this immediately')).toHaveLength(1);
});

it('keeps real queued replies visible and shows the streamed response after the host echoes the message', async () => {
  let snapshot = structuredClone(data);
  snapshot.threads[0].status = 'running';
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), reply: vi.fn(async () => {}) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await send('Next instruction');
  expect(screen.queryByText('Queued on your Mac')).toBeNull();
  snapshot.threads[0].queue = [{ id: `phone:${(client.reply as ReturnType<typeof vi.fn>).mock.calls[0][0].requestId}`, prompt: 'Next instruction', attachments: 0 }];
  snapshot.threads[0].queued = 1;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await screen.findByRole('region', { name: 'Message queue' });
  expect(screen.queryByRole('article', { name: 'Your message' })).toBeNull();
  snapshot.threads[0].messages = [
    { id: 'user', role: 'user', text: 'Next instruction' },
    { id: 'assistant', role: 'assistant', text: 'Working on it' },
  ];
  snapshot.threads[0].queue = []; snapshot.threads[0].queued = 0;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await screen.findByText('Working on it');
  expect(screen.getAllByText('Next instruction')).toHaveLength(1);
  expect(screen.queryByRole('region', { name: 'Message queue' })).toBeNull();
});

it('does not send a running thread back to the Mac before replies become available', async () => {
  const snapshot = structuredClone(data);
  snapshot.threads[0].status = 'running'; snapshot.threads[0].canReply = false;
  await renderNew(<MobileApp client={clientWith({ snapshot: async () => snapshot })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await screen.findByText('Working…');
  expect(screen.queryByText('Continue this thread on your Mac.')).toBeNull();
  expect(screen.queryByText('This thread cannot take replies. Start a new thread to continue.')).toBeNull();
});

it('does not send an empty transcript and says so visibly', async () => {
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => ({ text: '   ', durationMs: 300, model: 'base' })) });
  await renderNew(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
  await act(async () => { (shell.handlers.voiceRecorded as (p: string, ms: number) => void)('/tmp/freddai-attachments/x/dictation.m4a', 300); });
  expect((await screen.findByRole('alert')).textContent).toContain("Didn't catch anything");
  expect(shell.appendComposerText).not.toHaveBeenCalled();
  expect(shell.setVoice).toHaveBeenLastCalledWith(true, 'idle');
});

it('warns and shows the error when transcription fails, without sending', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => { throw new Error('model missing'); }) });
  await renderNew(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
  await act(async () => { (shell.handlers.voiceRecorded as (p: string, ms: number) => void)('/tmp/freddai-attachments/x/dictation.m4a', 900); });
  expect((await screen.findByRole('alert')).textContent).toContain('Dictation failed: model missing');
  expect(warn).toHaveBeenCalledWith('[voice]', 'transcribe failed', 'model missing');
  expect(shell.appendComposerText).not.toHaveBeenCalled();
  warn.mockRestore();
});


it('starts an idle reply immediately and never duplicates it in the dispatch queue', async () => {
  const snapshot = structuredClone(data);
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), reply: vi.fn(async () => {}) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await send('Idle follow-up');
  // The run status is the last item of the transcript scroller, not a fixed row below it.
  expect(screen.getByText('Starting…').closest('.companion-body')).not.toBeNull();
  expect(document.querySelector('.companion-body [data-slot="scroll-area-viewport"] > div > .companion-activity')).not.toBeNull();
  expect(screen.queryByText('Completed')).toBeNull();
  snapshot.threads[0].queue = [{ id: `phone:${(client.reply as ReturnType<typeof vi.fn>).mock.calls[0][0].requestId}`, prompt: 'Idle follow-up', attachments: 0 }];
  snapshot.threads[0].queued = 1;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await screen.findByText('Starting…');
  expect(screen.getAllByText('Idle follow-up')).toHaveLength(1);
  expect(screen.queryByRole('region', { name: 'Message queue' })).toBeNull();
  snapshot.threads[0].status = 'running';
  snapshot.threads[0].queue = []; snapshot.threads[0].queued = 0;
  snapshot.threads[0].messages = [{ id: 'echo', role: 'user', text: 'Idle follow-up' }];
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await screen.findByText('Working…');
  expect(screen.getAllByText('Idle follow-up')).toHaveLength(1);
});


it('retains a rejected idle reply for explicit retry and returns the avatar to its real state', async () => {
  await renderNew(<MobileApp client={clientWith({ reply: vi.fn(async () => { throw new Error('Reply rejected'); }) })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await send('Keep my reply');
  expect(await screen.findByText('Reply rejected')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry now' })).toBeTruthy();
  expect(screen.queryByText('Completed')).toBeNull();
  expect(document.querySelector('.companion-activity')).toBeNull();
  expect(shell.setComposerText).not.toHaveBeenCalledWith('Keep my reply', []);
});

it('retries a queued message on network change and Retry now with the same request id, showing the failure reason', async () => {
  const start = vi.fn()
    .mockRejectedValueOnce(new Error('Relay unavailable. Check your internet connection.'))
    .mockRejectedValueOnce(new Error('Relay unavailable. Check your internet connection.'))
    .mockResolvedValue('new-thread');
  await renderNew(<MobileApp client={clientWith({ start })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Hello from 5G');
  expect((await screen.findAllByText(/last attempt failed: Relay unavailable.*retrying in/)).length).toBeGreaterThan(0);
  expect(start).toHaveBeenCalledTimes(1);
  // Network path change: retry immediately instead of waiting out the backoff.
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  // Manual Retry now.
  fireEvent.click(await screen.findByRole('button', { name: 'Retry now' }));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(3));
  const ids = start.mock.calls.map(call => call[0].requestId);
  expect(new Set(ids).size).toBe(1);
});

it('shows a connection scene before projects are available, then replaces it with ready controls', async () => {
  let finish!: (value: CompanionSnapshot) => void;
  const pending = new Promise<CompanionSnapshot>(resolve => { finish = resolve; });
  await renderNew(<MobileApp client={clientWith({ snapshot: () => pending })} />);
  expect(await screen.findByText('Connecting to your Mac…')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Project:/ })).toBeNull();
  expect(screen.queryByText('What should we work on today?')).toBeNull();
  await act(async () => finish(structuredClone(data)));
  expect(await screen.findByRole('button', { name: 'Project: First' })).toBeTruthy();
  expect(screen.queryByText('Connecting to your Mac…')).toBeNull();
});

it.each([false, true])('records actual viewing only after the transcript loads with ignoreUnread=%s', async ignoreUnread => {
  let finish!: (value: CompanionSnapshot) => void;
  const pending = new Promise<CompanionSnapshot>(resolve => { finish = resolve; });
  const summary = structuredClone(data);
  summary.threadList = { ignoreUnread };
  summary.threads[0].messagesLoaded = false;
  const snapshot = vi.fn(async (_signal: AbortSignal, thread?: string) => thread ? pending : summary);
  const markRead = vi.fn(async () => {});
  await renderNew(<MobileApp client={clientWith({ snapshot, markRead })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  expect(snapshot.mock.calls[0][1]).toBeUndefined();
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  expect(snapshot.mock.calls.at(-1)?.[1]).toBe('t1');
  // No messages held anywhere and a fetch in flight: the loading state (never a blank transcript, never an empty-thread claim).
  expect(screen.getByText('Loading conversation…')).toBeTruthy();
  expect(screen.queryByText('No messages yet.')).toBeNull();
  expect(markRead).not.toHaveBeenCalled();
  const full = structuredClone(data);
  full.threadList = { ignoreUnread };
  full.threads[0].messagesLoaded = true;
  full.threads[0].messages = [{ id: 'm', role: 'assistant', text: 'Full conversation history is here' }];
  await act(async () => finish(full));
  expect(await screen.findByText('Full conversation history is here')).toBeTruthy();
  await waitFor(() => expect(markRead).toHaveBeenCalledWith({ thread: 't1', at: 5 }));
  expect(screen.queryByText('Loading conversation…')).toBeNull();
});


const dashboardAction = (event: { action: string; value?: number; project?: string; assistant?: string; path?: string; send?: boolean; thread?: string }) => act(async () => {
  (shell.handlers.dashboardAction as (p: typeof event) => void)(event);
});
it('opens native Dashboard cards without duplicating web controls and opens project threads', async () => {
  await renderNew(<MobileApp client={clientWith()} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  expect(screen.queryByRole('article', { name: 'Project Second' })).toBeNull();
  expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ projects: expect.arrayContaining([expect.objectContaining({ id: 'p2', name: 'Second', canStart: true })]) }));
  await dashboardAction({ action: 'open', project: 'p1' });
  expect(modeCalls().at(-1)).toEqual(['project', { title: 'First', threadSheet: true }]);
  await dashboardAction({ action: 'thread', project: 'p1', thread: 't1' });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
});

it('dashboard Manager button opens the project manager chat in one tap and Back returns to the dashboard', async () => {
  const state = vi.fn(async (project?: string) => ({ thread_id: project === 'p1' ? 't1' : null, status: {} }));
  await renderNew(<MobileApp client={clientWith({ commander: { state, proposals: async () => [] } as never })} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await dashboardAction({ action: 'manager', project: 'p1' });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  expect(state).toHaveBeenCalledWith('p1');
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
});

it('the manager avatar panel inside the native thread sheet is nested: no second sheet, backdrop or grabber', async () => {
  const state = vi.fn(async (project?: string) => ({ thread_id: project === 'p1' ? 'mt1' : null, status: {} }));
  const snapshot = async () => ({ ...structuredClone(data), projects: [...structuredClone(data.projects), { id: 'p1-mgr', name: 'First manager', color: '#777', kind: 'manager', manages: 'p1', canStart: true, resolvedAssistant: 'a', assistants }],
    threads: [...structuredClone(data.threads), { id: 'mt1', project: 'p1-mgr', title: 'Manager chat', status: 'done', updated: 6, messages: [], canReply: true, queued: 0, error: null }] }) as unknown as CompanionSnapshot;
  await renderNew(<MobileApp client={clientWith({ snapshot, commander: { state, proposals: async () => [] } as never })} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await dashboardAction({ action: 'manager', project: 'p1' });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('commander'));
  fireEvent.click(await screen.findByRole('button', { name: /manager: open Board/ }));
  const panel = await screen.findByRole('region', { name: 'First manager' });
  expect(panel.parentElement?.hasAttribute('data-nested')).toBe(true);
  expect(panel.getAttribute('aria-modal')).toBeNull();
  expect(screen.queryByRole('button', { name: /Expand sheet|Shrink sheet/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /sheet$/ })).toBeNull();
  expect(screen.getByRole('tablist', { name: 'First manager sections' })).toBeTruthy();
});

it('dashboard Manager button for a project without a manager opens the first-run state, and Back returns to the dashboard', async () => {
  const state = vi.fn(async () => ({ thread_id: null, status: {} }));
  await renderNew(<MobileApp client={clientWith({ commander: { state, proposals: async () => [] } as never })} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await dashboardAction({ action: 'manager', project: 'p2' });
  await waitFor(() => expect(state).toHaveBeenCalledWith('p2'));
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ title: 'Second manager' })]));
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
});

it('an unknown dashboard action never starts a task or crashes', async () => {
  const client = clientWith();
  await renderNew(<MobileApp client={client} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'from-the-future', project: 'p1' });
  expect(client.start).not.toHaveBeenCalled();
});

it('opens a project as a sheet: list, conversation, back, close, with the dashboard retained and no dashboard mode in between', async () => {
  const { container } = await renderNew(<MobileApp client={clientWith()} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  const dashboardNode = container.querySelector('.companion-dashboard-preserved')!;
  expect(dashboardNode).toBeTruthy();
  shell.setMode.mockClear(); shell.setDashboard.mockClear();
  const sequence = () => modeCalls().reduce<[string, Record<string, unknown>][]>((all, call) => JSON.stringify(all.at(-1)) === JSON.stringify(call) ? all : [...all, call], []);

  await dashboardAction({ action: 'open', project: 'p1' });
  expect(await screen.findByRole('button', { name: /Old thread/ })).toBeTruthy();
  expect(container.querySelector('.companion-dashboard-preserved')).toBe(dashboardNode);
  expect((dashboardNode as HTMLElement).hidden).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: /Old thread/ }));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  expect(container.querySelector('.companion-dashboard-preserved')).toBe(dashboardNode);

  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('project'));
  expect(screen.getByRole('button', { name: /Old thread/ })).toBeTruthy();
  expect(container.querySelector('.companion-dashboard-preserved')).toBe(dashboardNode);

  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(sequence()).toEqual([
    ['project', { title: 'First', threadSheet: true }],
    ['conversation', expect.objectContaining({ threadSheet: true, back: true })],
    ['project', { title: 'First', threadSheet: true }],
    ['dashboard', { title: 'Dashboard' }],
  ]);
  expect(container.querySelector('.companion-dashboard-preserved')).toBe(dashboardNode);
  expect((dashboardNode as HTMLElement).hidden).toBe(false);
  // Opening and closing the sheet alone never resends an unchanged native dashboard model.
  expect(shell.setDashboard.mock.calls.length).toBeLessThanOrEqual(1);
});

it('carries native dashboard project agent, model and effort through the composer launch', async () => {
  const client = clientWith({ models: async () => [catalogModel('offline-model')] });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'agent' });
  await pick('Codex · Work', 'Done');
  await dashboardAction({ action: 'model', project: 'p2', assistant: 'b' });
  await pick(/^Custom/, 'offline-model', 'High', 'Done');
  await dashboardAction({ action: 'new', project: 'p2', assistant: 'b' });
  await screen.findByRole('button', { name: 'Coding agent: Codex · Work' });
  await send('Offline dashboard launch');
  expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ project: 'p2', assistant: 'b', options: expect.objectContaining({ model: 'offline-model', effort: 'high' }) }));
});

it('applies the shared dashboard model and difficulty to tasks in different projects', async () => {
  const client = clientWith({ models: async () => [catalogModel('shared-model')] });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'agent' });
  await pick('Codex · Work', 'Done');
  await dashboardAction({ action: 'agent' });
  await pick(/^Custom/, 'shared-model', 'High', 'Done');
  await dashboardAction({ action: 'new', project: 'p1', assistant: 'b' });
  await send('First shared task');
  expect(client.start).toHaveBeenLastCalledWith(expect.objectContaining({ project: 'p1', assistant: 'b', options: expect.objectContaining({ model: 'shared-model', effort: 'high' }) }));
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'new', project: 'p2', assistant: 'b' });
  await send('Second shared task');
  expect(client.start).toHaveBeenLastCalledWith(expect.objectContaining({ project: 'p2', assistant: 'b', options: expect.objectContaining({ model: 'shared-model', effort: 'high' }) }));
});

it('transcribes a native card recording into the captured project draft without sending', async () => {
  const client = clientWith({ transcribe: vi.fn(async () => ({ text: 'Dictated task', durationMs: 1200, model: 'fixture' })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/freddai-attachments/task.m4a' });
  await screen.findByRole('button', { name: 'Project: Second' });
  expect(client.transcribe).toHaveBeenCalledWith({ path: '/tmp/freddai-attachments/task.m4a' });
  expect(shell.appendComposerText).toHaveBeenCalledWith('Dictated task', false);
  expect(client.start).not.toHaveBeenCalled();
  expect(shell.setComposerText).not.toHaveBeenCalled();
});

it('send-mode dashboard dictation starts a task in the project and stays on the dashboard', async () => {
  let finishTranscript!: (value: { text: string; durationMs: number; model: string }) => void;
  const transcript = new Promise<{ text: string; durationMs: number; model: string }>(resolve => { finishTranscript = resolve; });
  const client = clientWith({ transcribe: vi.fn(() => transcript) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  shell.setMode.mockClear();
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/freddai-attachments/a.m4a', send: true });
  // While transcribing, the project card shows a pending row; its name is never replaced.
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: '', projects: expect.arrayContaining([
    expect.objectContaining({ id: 'p2', name: 'Second', recent: [expect.objectContaining({ id: expect.stringMatching(/^outbox:/), status: 'sending' })] }),
  ]) })));
  expect((shell.setDashboard.mock.lastCall![0] as { projects: object[] }).projects.every(p => !('sending' in p))).toBe(true);
  await act(async () => { finishTranscript({ text: 'Ship it', durationMs: 900, model: 'fixture' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ project: 'p2', assistant: 'b', prompt: 'Ship it' })));
  expect(localStorage.getItem('freddai.companion.lastAssistant.p2')).toBe('b');
  expect(shell.appendComposerText).not.toHaveBeenCalled();
  expect(modeCalls().some(([mode]) => mode === 'conversation' || mode === 'new')).toBe(false);
});

it('send-mode dashboard dictation reports an empty transcript loudly and sends nothing', async () => {
  const client = clientWith({ transcribe: vi.fn(async () => ({ text: '  ', durationMs: 300, model: 'fixture' })) });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/freddai-attachments/a.m4a', send: true });
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("Couldn't send to Second: Didn't catch anything") })));
  expect(warn).toHaveBeenCalledWith('[voice]', 'dashboard send failed', expect.objectContaining({ project: 'Second' }));
  expect(client.start).not.toHaveBeenCalled();
  warn.mockRestore();
});

it('send-mode dashboard dictations run concurrently and both deliver', async () => {
  const finish: ((v: { text: string; durationMs: number; model: string }) => void)[] = [];
  const client = clientWith({ transcribe: vi.fn(() => new Promise<{ text: string; durationMs: number; model: string }>(resolve => { finish.push(resolve); })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'voice', project: 'p1', path: '/tmp/freddai-attachments/1.m4a', send: true });
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/freddai-attachments/2.m4a', send: true });
  expect(client.transcribe).toHaveBeenCalledTimes(2);
  await act(async () => { finish[1]({ text: 'Second task', durationMs: 1, model: 'f' }); finish[0]({ text: 'First task', durationMs: 1, model: 'f' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledTimes(2));
  const prompts = (client.start as ReturnType<typeof vi.fn>).mock.calls.map(c => `${c[0].project}:${c[0].prompt}`).sort();
  expect(prompts).toEqual(['p1:First task', 'p2:Second task']);
});

it('send-mode Commander dictation replies to the Commander thread without opening it', async () => {
  const snap = structuredClone(data);
  snap.projects.push({ id: 'cmd', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  const reply = vi.fn(async () => {});
  const commander = { state: vi.fn(async () => ({ thread_id: 'ct', status: {} })) } as never;
  const client = clientWith({ snapshot: async () => structuredClone(snap), reply, commander, transcribe: vi.fn(async () => ({ text: 'Plan the week', durationMs: 1, model: 'f' })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  shell.setMode.mockClear();
  await dashboardAction({ action: 'voice', project: 'cmd', path: '/tmp/freddai-attachments/c.m4a', send: true });
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'ct', prompt: 'Plan the week' })));
  expect(client.start).not.toHaveBeenCalled();
  expect(modeCalls().some(([mode]) => mode === 'conversation' || mode === 'new')).toBe(false);
});

it('recovers native dashboard controls after transcription failure without launching a task', async () => {
  const client = clientWith({ transcribe: vi.fn(async () => { throw new Error('Mac disconnected'); }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/freddai-attachments/task.m4a' });
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Dashboard: Mac disconnected' })));
  expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ busy: false }));
  expect(client.start).not.toHaveBeenCalled();
});

it('retains a late dashboard transcript for its project instead of overwriting another composer', async () => {
  let finish!: (value: { text: string; durationMs: number; model: string }) => void;
  const client = clientWith({ transcribe: vi.fn(() => new Promise<{ text: string; durationMs: number; model: string }>(resolve => { finish = resolve; })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/freddai-attachments/task.m4a' });
  await act(async () => { shell.handlers.navBack(); });
  await act(async () => { finish({ text: 'Late task', durationMs: 900, model: 'fixture' }); });
  expect(shell.setComposerText).not.toHaveBeenCalled();
  expect(shell.appendComposerText).not.toHaveBeenCalled();
  expect(await screen.findByRole('button', { name: 'Project: First' })).toBeTruthy();
  await act(async () => { shell.handlers.dashboard(); });
  await dashboardAction({ action: 'new', project: 'p2', assistant: 'b' });
  expect(shell.appendComposerText).toHaveBeenCalledWith('Late task', false);
  expect(client.start).not.toHaveBeenCalled();
});
it('gives the Office the full native content area when expanded and restores cards on close', async () => {
  await renderNew(<MobileApp client={clientWith()} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  fireEvent.click(screen.getByRole('button', { name: 'Workspace options' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Fullscreen' }));
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ expanded: true })));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('other'));
  fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }));
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ expanded: false })));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
});


it('keeps global Schedules out of an ordinary native conversation', async () => {
  await renderNew(<MobileApp client={clientWith({ scheduleCommand: vi.fn(async () => undefined) })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  expect(screen.queryByRole('button', { name: 'Schedules' })).toBeNull();
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ schedules: true })));
  expect(screen.queryByRole('button', { name: 'Schedules' })).toBeNull();
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  expect(screen.queryByRole('button', { name: 'Schedules' })).toBeNull();
});


it('opens the scheduled tasks screen from the native dashboard action and returns on Back', async () => {
  const schedule = { id: 's1', name: 'Morning digest', project: 'p1', account: 'a', routing: 'fixed', cron: '0 9 * * 1-5', timezone: 'UTC', prompt: 'x', enabled: true, options: {}, next_due: 0, runs: [] };
  render(<MobileApp client={clientWith({ scheduleCommand: vi.fn(async () => undefined), snapshot: async () => structuredClone({ ...data, schedules: [schedule] }) })} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await dashboardAction({ action: 'schedules' });
  expect(await screen.findByRole('heading', { name: 'Scheduled tasks' })).toBeTruthy();
  expect(await screen.findByText('Morning digest')).toBeTruthy();
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('other'));
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => { screen.getByRole('button', { name: 'Back' }).click(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(screen.queryByRole('heading', { name: 'Scheduled tasks' })).toBeNull();
});

it.each(['thread', 'home', 'away-and-back'])('keeps newer %s navigation when an earlier dictated new-thread send is acknowledged late', async destination => {
  let acknowledge!: (id: string) => void;
  const client = clientWith({ start: vi.fn(() => new Promise<string>(resolve => { acknowledge = resolve; })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Transcribed new task');
  expect(client.start).toHaveBeenCalledTimes(1);
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  expect(modeCalls().at(-1)?.[1].title).toBe('Old thread');
  if (destination !== 'thread') await act(async () => { shell.handlers.navBack(); });
  const expected = modeCalls().at(-1);
  await act(async () => acknowledge('new-thread'));
  expect(modeCalls().at(-1)).toEqual(expected);
  // The completed send is still tracked; only its stale navigation is suppressed.
  if (destination === 'away-and-back') {
    await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 'new-thread' }); });
    await waitFor(() => expect(screen.getAllByText('Transcribed new task').some(el => !el.closest('.companion-fh'))).toBe(true));
  }
});




it('does not flash a device backlog while an online message is being submitted', async () => {
  let finish!: (id: string) => void;
  const client = clientWith({ start: vi.fn(() => new Promise<string>(resolve => { finish = resolve; })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Send immediately');
  await waitFor(() => expect(client.start).toHaveBeenCalled());
  expect(screen.queryByText(/queued on this device/)).toBeNull();
  expect(screen.queryByText('Sending…')).toBeNull();
  expect(JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]')).toHaveLength(1);
  await act(async () => { finish('new-thread'); });
  await waitFor(() => expect(JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]')).toEqual([]));
  expect(screen.getAllByText('Send immediately').length).toBeGreaterThan(0);
});


it('loads without reviving accepted legacy messages or sending them again', async () => {
  localStorage.setItem('freddai.companion.outbox.v1', JSON.stringify([{
    id: 'accepted', thread: 't1', project: 'p1', prompt: 'Already delivered',
    ordinal: 1, startsTurn: true, acknowledged: true, attachments: [],
  }]));
  const client = clientWith({ reply: vi.fn(async () => {}) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(document.querySelector('.companion[data-screen="conversation"]')).not.toBeNull());
  expect(screen.queryByText('Completed')).toBeNull();
  expect(screen.queryByText('Already delivered')).toBeNull();
  expect(screen.queryByText('Starting…')).toBeNull();
  expect(screen.queryByText(/queued on this device/)).toBeNull();
  expect(client.reply).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]')).toEqual([]);
});


it('processes submitted recordings in FIFO order while another transcription is pending', async () => {
  let finish!: (value: { text: string; durationMs: number; model: string }) => void;
  const transcribe = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ text: 'second', durationMs: 1000, model: 'fixture' });
  await renderNew(<MobileApp client={clientWith({ transcribe })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.voiceRecorded('/tmp/first.m4a' as never); shell.handlers.voiceRecorded('/tmp/second.m4a' as never); });
  expect(transcribe).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ text: 'first', durationMs: 1000, model: 'fixture' }); });
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
  expect((shell.appendComposerText.mock.calls as unknown as [string, boolean][]).map(call => call[0])).toEqual(['first', 'second']);
});


it('queues recordings into their captured chat without touching a newer composer', async () => {
  let finish!: (value: { text: string; durationMs: number; model: string }) => void;
  const transcribe = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ text: 'second', durationMs: 1000, model: 'fixture' });
  const client = clientWith({ transcribe, reply: vi.fn(async () => {}) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  const record = shell.handlers.voiceRecorded as unknown as (path: string, duration: number, draft: { text: string; files: unknown[]; send?: boolean; id?: string }) => void;
  await act(async () => { record('/tmp/first.m4a', 1000, { text: 'Typed', files: [], send: true, id: 'rec-1' }); record('/tmp/second.m4a', 1000, { text: '', files: [], send: true, id: 'rec-2' }); });
  expect(transcribe).toHaveBeenCalledTimes(1);
  await act(async () => { shell.handlers.navBack(); });
  await act(async () => { finish({ text: 'first', durationMs: 1000, model: 'fixture' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(2));
  expect((client.reply as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0])).toEqual([
    expect.objectContaining({ thread: 't1', prompt: 'Typed first' }), expect.objectContaining({ thread: 't1', prompt: 'second' }),
  ]);
  expect(shell.appendComposerText).not.toHaveBeenCalled();
  expect(modeCalls().at(-1)?.[0]).toBe('new');
});

it('keeps consecutive new-chat recordings in one thread while the first send is pending', async () => {
  let acknowledge!: (id: string) => void;
  const client = clientWith({ transcribe: vi.fn().mockResolvedValueOnce({ text: 'first', durationMs: 1000, model: 'fixture' })
    .mockResolvedValueOnce({ text: 'second', durationMs: 1000, model: 'fixture' }),
    start: vi.fn(() => new Promise<string>(resolve => { acknowledge = resolve; })), reply: vi.fn(async () => {}) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  const record = shell.handlers.voiceRecorded as unknown as (path: string, duration: number, draft: { text: string; files: unknown[]; send?: boolean; id?: string }) => void;
  await act(async () => { record('/tmp/first.m4a', 1000, { text: '', files: [], send: true, id: 'rec-h1' }); record('/tmp/second.m4a', 1000, { text: '', files: [], send: true, id: 'rec-h2' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledTimes(1));
  expect(client.reply).not.toHaveBeenCalled();
  await act(async () => { acknowledge('dictation-chat'); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'dictation-chat', prompt: 'second' })));
  expect(client.start).toHaveBeenCalledTimes(1);
});

it('continues the transcription FIFO after a failed recording', async () => {
  const client = clientWith({ transcribe: vi.fn().mockRejectedValueOnce(new Error('bad audio'))
    .mockResolvedValueOnce({ text: 'second', durationMs: 1000, model: 'fixture' }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  const record = shell.handlers.voiceRecorded as unknown as (path: string, duration: number, draft: { text: string; files: unknown[]; send?: boolean; id?: string }) => void;
  await act(async () => { record('/tmp/first.m4a', 1000, { text: '', files: [], send: true, id: 'rec-h3' }); record('/tmp/second.m4a', 1000, { text: '', files: [], send: true, id: 'rec-h4' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'second' })));
  expect(client.start).toHaveBeenCalledTimes(1);
});

it('queues a transcript for a running chat even before normal reply controls become available', async () => {
  const snapshot = structuredClone(data);
  snapshot.threads[0].status = 'running'; snapshot.threads[0].canReply = false;
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), reply: vi.fn(async () => {}),
    transcribe: vi.fn(async () => ({ text: 'another instruction', durationMs: 1000, model: 'fixture' })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await screen.findByText('Working…');
  const record = shell.handlers.voiceRecorded as unknown as (path: string, duration: number, draft: { text: string; files: unknown[]; send?: boolean; id?: string }) => void;
  await act(async () => { record('/tmp/next.m4a', 1000, { text: '', files: [], send: true, id: 'rec-h5' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: 'another instruction' })));
  expect(shell.appendComposerText).not.toHaveBeenCalled();
});


type RecordFn = (path: string, duration: number, draft: { text: string; files: unknown[]; send?: boolean; id?: string }) => void;

it('dictating after typing a link and attaching a photo sends typed text, transcript and the attachment as one message', async () => {
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => ({ text: 'summarize this for me', durationMs: 1000, model: 'fixture' })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  const record = shell.handlers.voiceRecorded as unknown as RecordFn;
  await act(async () => { record('/tmp/freddai-attachments/x/dictation.m4a', 1000, { text: 'https://youtu.be/abc123 ', files: [file], send: true, id: 'rec-h6' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledTimes(1));
  expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'https://youtu.be/abc123 summarize this for me', options: expect.objectContaining({ attachments: ['att-photo.jpg'] }) }));
  expect(client.attachPath).toHaveBeenCalledWith(file, expect.any(Function));
  expect(shell.appendComposerText).not.toHaveBeenCalled();
});

it('gives the typed text and attachment back to the composer when the transcript is empty', async () => {
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => ({ text: '  ', durationMs: 300, model: 'fixture' })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  const record = shell.handlers.voiceRecorded as unknown as RecordFn;
  await act(async () => { record('/tmp/freddai-attachments/x/dictation.m4a', 300, { text: 'https://youtu.be/abc123', files: [file], send: true, id: 'rec-h7' }); });
  await waitFor(() => expect(shell.setComposerText).toHaveBeenCalledWith('https://youtu.be/abc123', [file]));
  expect(client.start).not.toHaveBeenCalled();
});

it('gives the typed text and attachment back to the composer when transcription fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const client = clientWith({ voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => { throw new Error('model missing'); }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  const record = shell.handlers.voiceRecorded as unknown as RecordFn;
  await act(async () => { record('/tmp/freddai-attachments/x/dictation.m4a', 900, { text: 'https://youtu.be/abc123', files: [file], send: true, id: 'rec-h8' }); });
  await waitFor(() => expect(shell.setComposerText).toHaveBeenCalledWith('https://youtu.be/abc123', [file]));
  expect(client.start).not.toHaveBeenCalled();
});

it('recovers a missing attachment by explicitly sending the queued text without attachments', async () => {
  const client = clientWith({ attachPath: vi.fn(async () => { throw new Error('Attachment is no longer available. Remove it and attach it again.'); }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Keep this text', [file]);
  const recover = await screen.findByRole('button', { name: 'Send without attachments' });
  expect(client.start).not.toHaveBeenCalled();
  fireEvent.click(recover);
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Keep this text', options: expect.objectContaining({ attachments: [] }) })));
  expect(client.attachPath).toHaveBeenCalledTimes(1);
});

it('delivers an independent task while a missing attachment waits for recovery', async () => {
  const client = clientWith({ attachPath: vi.fn(async () => { throw new Error('Attachment is no longer available.'); }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Keep for recovery', [file]);
  await screen.findByRole('button', { name: 'Send without attachments' });
  await act(async () => { shell.handlers.newThread(); });
  await send('Independent task');
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Independent task' })));
  const stored = JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]');
  expect(stored).toEqual([expect.objectContaining({ prompt: 'Keep for recovery', blocked: true })]);
});

it('can delete a blocked missing-attachment message and unblock the next message', async () => {
  const client = clientWith({ attachPath: vi.fn(async () => { throw new Error('Attachment is no longer available. Remove it and attach it again.'); }) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await send('Broken photo', [file]);
  const cancel = await screen.findByRole('button', { name: 'Cancel queued message' });
  await waitFor(() => expect(cancel.hasAttribute('disabled')).toBe(false));
  fireEvent.click(cancel);
  await waitFor(() => expect(screen.queryByText('Broken photo')).toBeNull());
  expect(JSON.parse(localStorage.getItem('freddai.companion.outbox.v1') || '[]')).toEqual([]);
  await send('Next message');
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Next message' })));
});


it('starts a companion call, delivers speech through the outbox, and preserves the typed draft', async () => {
  localStorage.setItem('freddai.companion.drafts', JSON.stringify({ t1: 'Keep my draft' }));
  const client = clientWith({ reply: vi.fn(async () => {}), transcribe: vi.fn(), action: vi.fn(async () => {}) });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.handlers.selectThread).toBeTruthy());
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  expect(screen.queryByRole('button', { name: 'Start call' })).toBeNull();
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  expect(callIo.start).toHaveBeenCalledTimes(1);
  await expectInlineCall();
  await act(async () => { callIo.handler({ type: 'segment', text: 'Spoken message' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 't1', prompt: 'Spoken message' })), { timeout: 2500 });
  expect(JSON.parse(localStorage.getItem('freddai.companion.drafts')!).t1).toBe('Keep my draft');
  expect(shell.setVoice).toHaveBeenCalledWith(false, 'idle');
  await endNativeCall();
  expect(callIo.stop).toHaveBeenCalled();
});


it('a call turn with a file picked during the call reaches the Mac with the same attachment ids and message shape as a typed message with that file', async () => {
  const client = clientWith({ reply: vi.fn(async () => {}), transcribe: vi.fn(), action: vi.fn(async () => {}) });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.handlers.selectThread).toBeTruthy());
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  await expectInlineCall();
  expect(lastCall()).toMatchObject({ attachAvailable: true, attachments: [] });
  // The native "+" button picked a file: it uploads at once (the composer's own path) and shows as a chip.
  await act(async () => { (shell.handlers.threadAction as (p: { action: string; files: unknown[] }) => void)({ action: 'callAttach', files: [file] }); });
  expect(client.attachPath).toHaveBeenCalledWith(file, expect.any(Function));
  await waitFor(() => expect(lastCall()).toMatchObject({ attachments: [expect.objectContaining({ path: file.path, name: 'photo.jpg', state: 'ready' })] }));
  expect(client.reply).not.toHaveBeenCalled(); // an attachment alone never sends
  await act(async () => { callIo.handler({ type: 'segment', text: 'Check out this image, can we make it happen?' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(1), { timeout: 2500 });
  const spoken = vi.mocked(client.reply).mock.calls[0][0];
  expect(spoken).toMatchObject({ thread: 't1', prompt: expect.stringContaining('Check out this image'), options: expect.objectContaining({ attachments: ['att-photo.jpg'] }) });
  await waitFor(() => expect(lastCall()).toMatchObject({ attachments: [] })); // chips cleared after the send
  expect(shell.discardFiles).toHaveBeenCalledWith([file.path]);
  expect(client.attachPath).toHaveBeenCalledTimes(1);
  await endNativeCall();
  // The same file in a typed message: same request keys and the same attachment ids.
  await send('Check out this image, can we make it happen?', [file]);
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(2), { timeout: 2500 });
  const typed = vi.mocked(client.reply).mock.calls[1][0];
  expect(typed.options?.attachments).toEqual(spoken.options?.attachments);
  expect(Object.keys(typed).sort()).toEqual(Object.keys(spoken).sort());
});

it('dismisses a thread back to Dashboard and can reopen the same thread without starting work', async () => {
  const client = clientWith();
  render(<MobileApp client={client} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
  expect(client.start).not.toHaveBeenCalled();
});


it('opens organization settings from native navigation with project sorting under General', async () => {
  render(<MobileApp client={clientWith({ snapshot: async () => ({ ...structuredClone(data), canReorderProjects: true }), moveProject: vi.fn(async () => ['p2', 'p1']) })} />);
  await waitFor(() => expect(shell.handlers.threadAction).toBeTypeOf('function'));
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'organization' }); });
  expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'General' }));
  expect(screen.getByRole('button', { name: 'Move First down' })).toBeTruthy();
  expect(modeCalls().at(-1)?.[0]).not.toBe('other'); // the web sheet lifts into the native web overlay; it no longer forces native mode 'other'
});

it('starts a call on a new thread and creates the thread from speech without consuming its draft', async () => {
  localStorage.setItem('freddai.companion.drafts', JSON.stringify({ new: 'Keep my new draft' }));
  const client = clientWith({ transcribe: vi.fn() });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  expect(callIo.start).toHaveBeenCalledTimes(1);
  expect(client.start).not.toHaveBeenCalled();
  await act(async () => { callIo.handler({ type: 'segment', text: 'Start from speech' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ project: 'p1', prompt: 'Start from speech' })), { timeout: 2500 });
  await expectInlineCall();
  expect(callIo.stop).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem('freddai.companion.drafts')!).new).toBe('Keep my new draft');
});


it('queues further speech behind the first call message while thread creation is pending', async () => {
  let finish!: (id: string) => void;
  const client = clientWith({ transcribe: vi.fn(), start: vi.fn(() => new Promise<string>(resolve => { finish = resolve; })), reply: vi.fn(async () => {}) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  await act(async () => { callIo.handler({ type: 'segment', text: 'First spoken message' }); });
  await waitFor(() => expect(client.start).toHaveBeenCalledTimes(1), { timeout: 2500 });
  await act(async () => { callIo.handler({ type: 'segment', text: 'Second spoken message' }); });
  await waitFor(() => expect(JSON.parse(localStorage.getItem('freddai.companion.outbox.v1')!).length).toBe(2), { timeout: 2500 });
  expect(client.start).toHaveBeenCalledTimes(1);
  await act(async () => { finish('created-call-thread'); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'created-call-thread', prompt: 'Second spoken message' })));
  await expectInlineCall();
  await act(async () => { callIo.handler({ type: 'segment', text: 'Third spoken message' }); });
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'created-call-thread', prompt: 'Third spoken message' })), { timeout: 2500 });
  expect(client.start).toHaveBeenCalledTimes(1);
});


it('opens sidebar and push selection as a sheet over the current screen, including selection of the same thread from a sheet', async () => {
  render(<MobileApp client={clientWith()} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ threadSheet: true })]));
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { (shell.handlers.dashboardAction as (p: unknown) => void)({ action: 'thread', project: 'p1', thread: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ threadSheet: true })]));
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ threadSheet: true })]));
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { shell.handlers.newThread(); });
  expect(modeCalls().at(-1)?.[0]).toBe('new');
  expect(modeCalls().at(-1)?.[1]?.threadSheet).not.toBe(true);
});

it('dismisses a dashboard thread sheet back to its dashboard', async () => {
  const summaries = { get: vi.fn(async (date: string) => ({ date, summary: { date, markdown: 'Cached daily summary', generated_at: 1, provider: '', account: '', model: '', threads: 1 }, running: false, error: null, threads: 1 })), generate: vi.fn() };
  render(<MobileApp client={clientWith({ summaries })} />);
  const summaryText = () => (shell.setDashboard.mock.calls.at(-1)?.[0] as { summaries?: { text: string }[] })?.summaries?.[0]?.text;
  await waitFor(() => expect(summaryText()).toBe('Cached daily summary'));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  const dashboard = document.querySelector('.companion-dashboard-preserved')!;
  const office = dashboard.firstElementChild;
  await act(async () => { (shell.handlers.dashboardAction as (p: unknown) => void)({ action: 'thread', project: 'p1', thread: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[1]?.threadSheet).toBe(true));
  expect(document.querySelector('.companion-dashboard-preserved')).toBe(dashboard);
  expect(dashboard.hasAttribute('hidden')).toBe(true);
  expect(summaryText()).toBe('Cached daily summary');
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(document.querySelector('.companion-dashboard-preserved')).toBe(dashboard);
  expect(dashboard.firstElementChild).toBe(office);
  expect(dashboard.hasAttribute('hidden')).toBe(false);
  expect(summaryText()).toBe('Cached daily summary');
  expect(summaries.get).toHaveBeenCalledTimes(3);
  expect(summaries.generate).not.toHaveBeenCalled();
});


it('opens a conversation thread link as a sheet and returns to the original conversation', async () => {
  const snapshot = structuredClone(data);
  snapshot.threads[0].messages = [{ id: 'm1', role: 'assistant', text: 'See [Other thread](freddai://thread/t2).' }];
  snapshot.threads.push({ ...snapshot.threads[0], id: 't2', title: 'Linked thread', messages: [] });
  render(<MobileApp client={clientWith({ snapshot: async () => snapshot, start: vi.fn(async () => 't1') })} />);
  await openFullPageConversation();
  fireEvent.click(await screen.findByRole('button', { name: 'Other thread' }));
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Linked thread', threadSheet: true })]));
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: false })]));
});

describe('split view (wide iPhone screen): a thread tapped in the chat opens in the workspace pane', () => {
  const post = vi.fn();
  const linked = () => {
    const snapshot = structuredClone(data);
    snapshot.threads[0].messages = [{ id: 'm1', role: 'assistant', text: 'See [Other thread](freddai://thread/t2).' }];
    snapshot.threads.push({ ...snapshot.threads[0], id: 't2', title: 'Linked thread', messages: [{ id: 'm2', role: 'assistant', text: 'Linked body' }] });
    return snapshot;
  };
  const publish = (state: Record<string, unknown> | undefined) => act(async () => {
    (window as { __freddaiSplit?: unknown }).__freddaiSplit = state;
    window.dispatchEvent(new CustomEvent('freddai:split', { detail: state ?? { active: false } }));
  });
  const on = { available: true, enabled: true, active: true, paneWidth: 533, chatWidth: 418 };
  beforeEach(() => { post.mockClear(); (window as { webkit?: unknown }).webkit = { messageHandlers: { freddaiSplit: { postMessage: post } } }; });
  afterEach(() => { delete (window as { __freddaiSplit?: unknown }).__freddaiSplit; delete (window as { webkit?: unknown }).webkit; });

  it('opens the linked thread beside the chat instead of as a sheet over it, and Close returns the pane to what it showed before', async () => {
    (window as { __freddaiSplit?: unknown }).__freddaiSplit = on;
    const snapshot = linked();
    render(<MobileApp client={clientWith({ snapshot: async () => snapshot, start: vi.fn(async () => 't1') })} />);
    await openFullPageConversation();
    const pane = await screen.findByTestId('split-pane');
    expect(pane.hasAttribute('data-detail')).toBe(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Other thread' }));
    await waitFor(() => expect(screen.getByTestId('split-pane').getAttribute('data-detail')).toBe('true'));
    expect(within(screen.getByTestId('split-pane')).getByRole('heading', { name: 'Linked thread' })).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId('split-pane')).getByText('Linked body')).toBeTruthy());
    // The chat stays the conversation: no sheet was pushed over it.
    expect(modeCalls().some(([, options]) => options.threadSheet === true)).toBe(false);
    expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: false })]);
    fireEvent.click(within(screen.getByTestId('split-pane')).getByRole('button', { name: 'Close pane' }));
    await waitFor(() => expect(screen.getByTestId('split-pane').hasAttribute('data-detail')).toBe(false));
  });

  it('the pane home has no header of its own, and folding the phone removes the pane', async () => {
    (window as { __freddaiSplit?: unknown }).__freddaiSplit = on;
    const snapshot = linked();
    render(<MobileApp client={clientWith({ snapshot: async () => snapshot, start: vi.fn(async () => 't1') })} />);
    await openFullPageConversation();
    expect(within(await screen.findByTestId('split-pane')).queryByRole('button', { name: 'Close pane' })).toBeNull();
    await publish({ ...on, active: false, paneWidth: 0, chatWidth: 0 });
    expect(screen.queryByTestId('split-pane')).toBeNull();
    // With the pane gone a link uses the normal navigation again.
    fireEvent.click(await screen.findByRole('button', { name: 'Other thread' }));
    await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Linked thread', threadSheet: true })]));
  });

  it('shows no pane when the shell never published a split state (every other device)', async () => {
    const snapshot = linked();
    render(<MobileApp client={clientWith({ snapshot: async () => snapshot, start: vi.fn(async () => 't1') })} />);
    await openFullPageConversation();
    await screen.findByRole('button', { name: 'Other thread' });
    expect(screen.queryByTestId('split-pane')).toBeNull();
  });
});

describe('delegated project task card names the destination project and the delegated thread model', () => {
  const startTaskMessages = [
    { id: 'u1', role: 'tool', text: JSON.stringify({ type: 'tool_use', id: 'tu1', name: 'mcp__freddai__freddai_start_task', input: {} }) },
    { id: 'r1', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '{"thread":"t2","project":"p2","title":"Delegated"}' }] }) },
  ];
  const delegated = (extra: Record<string, unknown>) => {
    const snapshot = structuredClone(data);
    snapshot.threads[0] = { ...snapshot.threads[0], agent: 'a', provider: 'claude', options: { model: 'freddai-level:fast', effort: 'default' }, messages: startTaskMessages };
    snapshot.threads.push({ ...snapshot.threads[0], id: 't2', project: 'p2', title: 'Delegated', messages: [], messagesLoaded: false, agent: 'b', provider: 'codex', options: { model: 'freddai-level:smart', effort: 'default' }, ...extra } as never);
    return snapshot;
  };
  const cardText = async () => (await screen.findByRole('button', { name: 'Open thread: Delegated' })).textContent ?? '';
  it('shows the destination project and the delegated thread model, never the origin thread model, and opens it', async () => {
    const snapshot = delegated({});
    render(<MobileApp client={clientWith({ snapshot: async () => snapshot, start: vi.fn(async () => 't1') })} />);
    await openFullPageConversation();
    const text = await cardText();
    expect(text).toContain('Second');
    expect(text).toContain('Codex · Work · Smart');
    expect(text).not.toContain('Personal');
    expect(text).not.toContain('Fast');
    expect(screen.getByTestId('thread-card-model').getAttribute('data-model-known')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Open thread: Delegated' }));
    await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Delegated', threadSheet: true })]));
    await act(async () => { shell.handlers.navBack(); });
    await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: false })]));
  });
  it('says the model is unavailable when the host sent none, and still opens the thread', async () => {
    const snapshot = delegated({ agent: undefined, provider: undefined, options: undefined });
    render(<MobileApp client={clientWith({ snapshot: async () => snapshot, start: vi.fn(async () => 't1') })} />);
    await openFullPageConversation();
    const text = await cardText();
    expect(text).toContain('Second');
    expect(text).toContain('Model not recorded');
    expect(screen.getByTestId('thread-card-model').getAttribute('data-model-known')).toBe('false');
    expect(text).not.toContain('Fast');
    fireEvent.click(screen.getByRole('button', { name: 'Open thread: Delegated' }));
    await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Delegated', threadSheet: true })]));
  });
});

it('pops a linked iOS sheet to the same parent transcript and scroll offset', async () => {
  document.documentElement.dataset.freddaiNativePlatform = 'ios';
  const snapshot = structuredClone(data);
  snapshot.threads[0].messages = [{ id: 'm1', role: 'assistant', text: 'See [Other thread](freddai://thread/t2).' }];
  snapshot.threads.push({ ...snapshot.threads[0], id: 't2', title: 'Linked thread', messages: [] });
  render(<MobileApp client={clientWith({ snapshot: async (_signal, selected) => ({
    ...snapshot,
    threads: snapshot.threads.map(thread => thread.id === selected ? thread : { ...thread, messages: [], messagesLoaded: false }),
  }) })} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  const dashboard = document.querySelector('.companion-dashboard-preserved')!;
  const office = dashboard.firstElementChild;
  await act(async () => { (shell.handlers.dashboardAction as (p: unknown) => void)({ action: 'thread', project: 'p1', thread: 't1' }); });
  const link = await screen.findByRole('button', { name: 'Other thread' });
  const viewport = link.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  viewport.scrollTop = 128;
  fireEvent.click(link);
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Linked thread', threadSheet: true })]));
  expect(dashboard.hasAttribute('hidden')).toBe(true);
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[1]?.title).toBe('Old thread'));
  expect(screen.getByRole('button', { name: 'Other thread' })).toBe(link);
  expect(viewport.scrollTop).toBe(128);
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(document.querySelector('.companion-dashboard-preserved')).toBe(dashboard);
  expect(dashboard.firstElementChild).toBe(office);
  expect(dashboard.hasAttribute('hidden')).toBe(false);
});


it.each(['commander', 'manager'] as const)('returns from a delegated card to the open %s panel', async kind => {
  document.documentElement.dataset.freddaiNativePlatform = 'ios';
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: kind === 'manager' ? 'First manager' : 'Master Chief', color: '#777', canStart: true, kind,
    ...(kind === 'manager' ? { manages: 'p1' } : {}) });
  snapshot.threads.push({ ...snapshot.threads[0], id: 'chief-thread', project: 'chief' });
  snapshot.threads[0].origin = { kind: 'commander', thread: 'chief-thread' };
  const commander = { state: async () => ({ thread_id: 'chief-thread', status: {} }), proposals: async () => [] } as never;
  render(<MobileApp client={clientWith({ snapshot: async () => snapshot, commander })} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await dashboardAction(kind === 'manager' ? { action: 'manager', project: 'p1' } : { action: 'commander' });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ threadSheetDepth: 1 })]));
  fireEvent.click(await screen.findByRole('button', { name: /open Board/ }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Threads' }));
  fireEvent.click(await screen.findByRole('button', { name: /Old thread/ }));
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheetDepth: 2 })]));
  await act(async () => { shell.handlers.navBack(); });
  expect(await screen.findByRole('tab', { name: 'Threads', selected: true })).toBeTruthy();
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ threadSheetDepth: 1 })]));
});

it('returns a thread link opened inside a dashboard sheet to the dashboard, not to the first thread', async () => {
  const snapshot = structuredClone(data);
  snapshot.threads[0].messages = [{ id: 'm1', role: 'assistant', text: 'See [Other thread](freddai://thread/t2).' }];
  snapshot.threads.push({ ...snapshot.threads[0], id: 't2', title: 'Linked thread', messages: [] });
  render(<MobileApp client={clientWith({ snapshot: async () => snapshot })} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  const dashboard = document.querySelector('.companion-dashboard-preserved')!;
  const office = dashboard.firstElementChild;
  await act(async () => { (shell.handlers.dashboardAction as (p: unknown) => void)({ action: 'thread', project: 'p1', thread: 't1' }); });
  fireEvent.click(await screen.findByRole('button', { name: 'Other thread' }));
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Linked thread', threadSheet: true })]));
  expect(dashboard.hasAttribute('hidden')).toBe(true);
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(document.querySelector('.companion-dashboard-preserved')).toBe(dashboard);
  expect(dashboard.firstElementChild).toBe(office);
  expect(dashboard.hasAttribute('hidden')).toBe(false);
});


it.each(['delete', 'archive'] as const)('closes a dashboard thread sheet after %s without navigating away', async operation => {
  const action = vi.fn(async () => {});
  render(<MobileApp client={clientWith({ action })} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  const dashboard = document.querySelector('.companion-dashboard-preserved');
  await act(async () => { (shell.handlers.dashboardAction as (p: unknown) => void)({ action: 'thread', project: 'p1', thread: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[1]?.threadSheet).toBe(true));
  await act(async () => { (shell.handlers.threadAction as (p: unknown) => void)({ action: operation }); });
  await waitFor(() => expect(action).toHaveBeenCalledWith({ thread: 't1', action: operation }));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(document.querySelector('.companion-dashboard-preserved')).toBe(dashboard);
  expect(dashboard?.hasAttribute('hidden')).toBe(false);
});


it.each(['delete', 'archive'] as const)('returns to dashboard after delete or the original conversation after archive in a linked-thread sheet', async operation => {
  const snapshot = structuredClone(data);
  snapshot.threads[0].messages = [{ id: 'm1', role: 'assistant', text: 'See [Other thread](freddai://thread/t2).' }];
  snapshot.threads.push({ ...snapshot.threads[0], id: 't2', title: 'Linked thread', messages: [] });
  const action = vi.fn(async () => { snapshot.threads = snapshot.threads.filter(t => t.id !== 't2'); });
  render(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot), action, start: vi.fn(async () => 't1') })} />);
  await openFullPageConversation();
  fireEvent.click(await screen.findByRole('button', { name: 'Other thread' }));
  await waitFor(() => expect(modeCalls().at(-1)?.[1]?.threadSheet).toBe(true));
  await act(async () => { (shell.handlers.threadAction as (p: unknown) => void)({ action: operation }); });
  await waitFor(() => expect(action).toHaveBeenCalledWith({ thread: 't2', action: operation }));
  await waitFor(() => operation === 'delete'
    ? expect(modeCalls().at(-1)?.[0]).toBe('dashboard')
    : expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: false })]));
});


it('keeps the thread sheet open when deleting fails', async () => {
  const action = vi.fn(async () => { throw new Error('Host unavailable'); });
  render(<MobileApp client={clientWith({ action })} />);
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { (shell.handlers.dashboardAction as (p: unknown) => void)({ action: 'thread', project: 'p1', thread: 't1' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[1]?.threadSheet).toBe(true));
  await act(async () => { (shell.handlers.threadAction as (p: unknown) => void)({ action: 'delete' }); });
  expect(await screen.findByText('Host unavailable')).toBeTruthy();
  expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: true })]);
});

it('tapping call on the dashboard opens the Master Chief thread and starts the call there, speech going to that thread', async () => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', title: 'Master Chief', status: 'done', updated: 9, messages: [], messagesLoaded: true, canReply: true, queued: 0, error: null } as never);
  const reply = vi.fn(async () => {});
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply, commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('commander'));
  await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
  await expectInlineCall();
  await act(async () => { callIo.handler({ type: 'segment', text: 'Please investigate search' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'commander-thread', prompt: 'Please investigate search' })), { timeout: 2500 });
  expect(client.start).not.toHaveBeenCalled();
});

it('in-call model selection keeps the same call and routes the next utterance to the selected model', async () => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', provider: 'codex', title: 'Master Chief', status: 'running', updated: 9, messages: [{ id: 'previous', role: 'assistant', text: 'Earlier call transcript' }], messagesLoaded: true, canReply: true, queued: 0, error: null } as never);
  snapshot.hostCapabilities = { call_model_override: true };
  snapshot.taskRouting = { chief: { accounts: [], level: 'fast' } };
  const reply = vi.fn(async () => {});
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), models: async () => [{ model: 'gpt-6.2-sol', displayName: 'GPT 6.2 Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], reply, commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('commander'));
  await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
  await expectInlineCall();
  const before = lastCall();
  expect(before).toMatchObject({ modelLabel: expect.stringContaining('Fast') });
  expect(screen.getByText('Earlier call transcript')).toBeTruthy();
  await act(async () => { callIo.handler({ type: 'segment', text: 'First call instruction' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({
    thread: 'commander-thread', options: expect.objectContaining({ steer: true, model: 'freddai-level:fast' }),
  })), { timeout: 2500 });
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'callModel' }); });
  await pick(/^Custom/, 'GPT 6.2 Sol', 'High', 'Done');
  await waitFor(() => expect(lastCall()).toMatchObject({ ...before, modelLabel: 'GPT 6.2 Sol · High' }));
  expect(reply).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Earlier call transcript')).toBeTruthy();
  expect(callIo.stop).not.toHaveBeenCalled();
  await act(async () => { callIo.handler({ type: 'segment', text: 'Please investigate search' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'commander-thread', prompt: 'Please investigate search', options: expect.objectContaining({ steer: true, model: 'gpt-6.2-sol', effort: 'high', call_model_override: true }) })), { timeout: 2500 });
  expect(callIo.start).toHaveBeenCalledTimes(1);
  expect(reply).toHaveBeenCalledTimes(2);
  expect(client.start).not.toHaveBeenCalled();
});

it('a dashboard call opens the Master Chief conversation with the call controls inline; dismissing keeps the call; ending keeps the conversation', async () => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', title: 'Master Chief', status: 'starting', updated: 9, messages: [], messagesLoaded: true, canReply: true, queued: 0, error: null } as never);
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply: vi.fn(async () => {}), commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  const action = (name: string) => act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: name }); });
  // Call started from the dashboard: the conversation opens as a sheet and the native controls replace its composer.
  await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
  await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ title: 'Master Chief', threadSheet: true })]));
  expect(lastCall()).toEqual(expect.objectContaining({ active: true, inline: true }));
  // The thread's own Starting… / Stop strip must not sit above the call controls.
  expect(document.querySelector('.companion-activity')).toBeNull();
  // Dismissing the conversation: the call keeps going and the dashboard shows the header indicator (not inline on the dashboard's controls).
  await action('closeSheet');
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(lastCall()).toEqual(expect.objectContaining({ active: true, inline: false }));
  expect(callIo.stop).not.toHaveBeenCalled();
  // The indicator reopens the conversation without restarting the call.
  await action('openCall');
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ threadSheet: true })]));
  expect(callIo.start).toHaveBeenCalledTimes(1);
  // Ending the call leaves the conversation open; the strip comes back with the composer.
  await action('hangup');
  await waitFor(() => expect(lastCall()?.active).toBe(false));
  expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ threadSheet: true })]);
  await waitFor(() => expect(document.querySelector('.companion-activity')).not.toBeNull());
  // Contract with the native header: whenever the Master Chief sheet is presented with the call active, the call is flagged inline (its controls are in the sheet),
  // so the native shell shows the call indicator only on the dashboard once the sheet is gone.
  const sheetCalls = rawModeCalls().filter(([, o]) => o.threadSheet === true && (o.call as { active?: boolean } | undefined)?.active);
  expect(sheetCalls.length).toBeGreaterThan(0);
  expect(sheetCalls.every(([, o]) => (o.call as { inline?: boolean }).inline === true)).toBe(true);
});

it('ending a dashboard call after its sheet was dismissed sends an inactive call state with the dashboard mode', async () => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', title: 'Master Chief', status: 'starting', updated: 9, messages: [], messagesLoaded: true, canReply: true, queued: 0, error: null } as never);
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply: vi.fn(async () => {}), commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  const action = (name: string) => act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: name }); });
  await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ threadSheet: true })]));
  await action('closeSheet');
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(lastCall()).toEqual(expect.objectContaining({ active: true }));
  await act(async () => { window.dispatchEvent(new Event('freddai:end-dashboard-call')); });
  await waitFor(() => expect(lastCall()?.active).toBe(false));
  expect(modeCalls().at(-1)?.[0]).toBe('dashboard');
  expect(callIo.stop).toHaveBeenCalled();
});

it('project sheet in native mode renders only that project\'s threads, with no web chrome', async () => {
  const { container } = await renderNew(<MobileApp client={clientWith()} />);
  await screen.findByText('What should we work on today?');
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await dashboardAction({ action: 'open', project: 'p1' });
  await screen.findByRole('button', { name: /Old thread/ });
  expect(container.querySelector('.companion-project-threads')).toBeTruthy();
  expect(container.querySelectorAll('.companion-project-threads .companion-row').length).toBe(1);
  expect(screen.queryByPlaceholderText('Search projects and threads')).toBeNull();
  expect(screen.queryByRole('option', { name: 'All projects' })).toBeNull();
  expect(container.querySelector('.companion-filters, .companion-search, nav, header')).toBeNull();
  expect(container.querySelector('.companion-project-dot > .state-dot')).toBeTruthy();
});

it('names a level by its name and a hand-picked model by its thinking', async () => {
  const { modelPillLabel } = await import('./native-home');
  expect(modelPillLabel('claude', { model: 'fable', effort: 'high' }, [])).toBe('High');
  expect(modelPillLabel('claude', { model: 'opus', effort: 'default' }, [])).toBe('Default');
  expect(modelPillLabel('claude', { model: 'fable', effort: 'high', speed: 'fast' }, [])).toBe('High · Fast');
  expect(modelPillLabel('claude', { model: 'freddai-level:smart', effort: 'default' }, [])).toBe('Smart');
});

it('never renders a free-text custom model sheet', async () => {
  const client = clientWith();
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Project: First' });
  expect(screen.queryByLabelText('Custom model ID')).toBeNull();
  expect(screen.queryByText('Use model')).toBeNull();
});

async function refreshVoiceStatus() {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  try { await act(async () => { document.dispatchEvent(new Event('visibilitychange')); }); }
  finally { now.mockRestore(); }
}

it('clears only the availability warning on recovery and preserves microphone failures', async () => {
  const voice = vi.fn(async () => ({ enabled: true, ready: true }));
  voice.mockRejectedValueOnce(new Error('Relay unavailable'));
  await renderNew(<MobileApp client={clientWith({ voice })} />);
  expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t check dictation availability');
  await act(async () => { (shell.handlers.voiceError as (m: string) => void)('Microphone access is off'); });
  await refreshVoiceStatus();
  expect(voice).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('alert').textContent).toBe('Microphone access is off');
  expect(shell.setVoice).toHaveBeenCalledWith(true);
});

it('does not claim working dictation is unavailable when a background poll fails', async () => {
  const voice = vi.fn(async () => ({ enabled: true, ready: true }));
  await renderNew(<MobileApp client={clientWith({ voice })} />);
  await waitFor(() => expect(shell.setVoice).toHaveBeenCalledWith(true));
  voice.mockRejectedValueOnce(new Error('Relay unavailable'));
  await refreshVoiceStatus();
  expect(voice).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(shell.setVoice).toHaveBeenLastCalledWith(true);
});

it('clears a failed availability check after successful dictation', async () => {
  const client = clientWith({ voice: vi.fn(async () => { throw new Error('Relay unavailable'); }),
    transcribe: vi.fn(async () => ({ text: 'Hello', model: 'base', durationMs: 900 })) });
  await renderNew(<MobileApp client={client} />);
  await screen.findByRole('alert');
  await act(async () => { (shell.handlers.voiceRecorded as (p: string) => void)('/tmp/recording.m4a'); });
  expect(shell.appendComposerText).toHaveBeenCalledWith('Hello', false);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(shell.setVoice).toHaveBeenLastCalledWith(true, 'idle');
});

it('ignores a late failed status request after a successful transcription', async () => {
  let rejectStatus!: (reason: Error) => void;
  const voice = vi.fn(() => new Promise<{ enabled: boolean; ready: boolean }>((_, reject) => { rejectStatus = reject; }));
  await renderNew(<MobileApp client={clientWith({ voice,
    transcribe: vi.fn(async () => ({ text: 'Hello', model: 'base', durationMs: 900 })) })} />);
  await waitFor(() => expect(voice).toHaveBeenCalled());
  await act(async () => { (shell.handlers.voiceRecorded as (p: string) => void)('/tmp/recording.m4a'); });
  await act(async () => { rejectStatus(new Error('Relay unavailable')); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(shell.setVoice).toHaveBeenLastCalledWith(true, 'idle');
});

it('removes an availability warning when the next status check succeeds', async () => {
  const voice = vi.fn(async () => ({ enabled: true, ready: true }));
  voice.mockRejectedValueOnce(new Error('Relay unavailable'));
  await renderNew(<MobileApp client={clientWith({ voice })} />);
  await screen.findByRole('alert');
  await refreshVoiceStatus();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(shell.setVoice).toHaveBeenLastCalledWith(true);
});

it.each([false, true])('clears dashboard availability warnings after dictation (send=%s)', async send => {
  const client = clientWith({ voice: vi.fn(async () => { throw new Error('Relay unavailable'); }),
    transcribe: vi.fn(async () => ({ text: 'Hello', model: 'base', durationMs: 900 })) });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('Couldn’t check dictation availability') })));
  await dashboardAction({ action: 'voice', project: 'p2', assistant: 'b', path: '/tmp/recording.m4a', send });
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: '' })));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('opens the thread of a push notification tapped before the app was running, once its listener is attached', async () => {
  shell.consumePendingNotification.mockResolvedValueOnce('t1');
  render(<MobileApp client={clientWith()} />);
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['conversation', expect.objectContaining({ title: 'Old thread', threadSheet: true })]));
  expect(shell.consumePendingNotification).toHaveBeenCalledTimes(1);
  expect(shell.handlers.selectThread).toBeDefined();
});

it('persists native Hide and Unhide actions and keeps the per-device reveal after leaving the dashboard', async () => {
  const snapshot = structuredClone(data);
  const setProjectHidden = vi.fn(async (id: string, hidden: boolean) => { snapshot.projects.find(p => p.id === id)!.dashboard_hidden = hidden; });
  render(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot), setProjectHidden })} />);
  const model = () => shell.setDashboard.mock.calls.at(-1)?.[0] as import('./native-dashboard').NativeDashboardModel;
  await waitFor(() => expect(model()?.projects.length).toBe(2));
  await dashboardAction({ action: 'hide', project: 'p1' });
  expect(setProjectHidden).toHaveBeenCalledWith('p1', true);
  await waitFor(() => expect(model().projects.map(p => p.id)).toEqual(['p2']));
  await dashboardAction({ action: 'toggle-hidden' });
  expect(model().projects.map(p => p.id)).toEqual(['p1', 'p2']);
  await dashboardAction({ action: 'new', project: 'p2' });
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(model().showHiddenProjects).toBe(true));
  expect(localStorage.getItem('freddai.mobile.home.showHidden')).toBe('true');
  await dashboardAction({ action: 'set-threads-per-project', value: 0 });
  await waitFor(() => expect(model().viewOptions).toEqual({ threadsPerProject: 0, showHidden: true }));
  expect(localStorage.getItem('freddai.mobile.home.threadsPerProject')).toBe('0');
  await dashboardAction({ action: 'unhide', project: 'p1' });
  expect(setProjectHidden).toHaveBeenCalledWith('p1', false);
  await waitFor(() => expect(model().projects[0].hidden).toBe(false));
});

it('persists native Pin and Unpin actions and surfaces a host rejection', async () => {
  const snapshot = structuredClone(data);
  const setProjectPinned = vi.fn(async (id: string, pinned: boolean) => { snapshot.projects.find(p => p.id === id)!.dashboard_pinned = pinned; });
  render(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot), setProjectPinned })} />);
  const model = () => shell.setDashboard.mock.calls.at(-1)?.[0] as import('./native-dashboard').NativeDashboardModel;
  await waitFor(() => expect(model()?.projects.length).toBe(2));
  await dashboardAction({ action: 'pin', project: 'p2' });
  expect(setProjectPinned).toHaveBeenCalledWith('p2', true);
  await waitFor(() => expect(model().projects.find(p => p.id === 'p2')?.pinned).toBe(true));
  expect(model().projectGroups[0]).toMatchObject({ id: '__pinned__', projects: ['p2'] });
  await dashboardAction({ action: 'unpin', project: 'p2' });
  expect(setProjectPinned).toHaveBeenCalledWith('p2', false);
  await waitFor(() => expect(model().projects.find(p => p.id === 'p2')?.pinned).toBe(false));
});

it('shows the host rejection visibly when an old host does not know set_project_pinned, and the project stays put', async () => {
  const setProjectPinned = vi.fn(async () => { throw new Error('Unknown host command: set_project_pinned'); });
  render(<MobileApp client={clientWith({ snapshot: async () => structuredClone(data), setProjectPinned })} />);
  const model = () => shell.setDashboard.mock.calls.at(-1)?.[0] as import('./native-dashboard').NativeDashboardModel;
  await waitFor(() => expect(model()?.projects.length).toBe(2));
  const groupsBefore = structuredClone(model().projectGroups);
  await dashboardAction({ action: 'pin', project: 'p2' });
  expect(setProjectPinned).toHaveBeenCalledWith('p2', true);
  await waitFor(() => expect(model().message).toContain('Unknown host command: set_project_pinned'));
  expect(model().projectGroups).toEqual(groupsBefore);
  expect(model().projects.find(p => p.id === 'p2')?.pinned).toBe(false);
});

it('routes a native drawer pin action to its row without selecting a conversation', async () => {
  const action = vi.fn(async () => {});
  render(<MobileApp client={clientWith({ action })} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenCalled());
  await act(async () => { (shell.handlers.threadAction as (p: unknown) => void)({ action: 'unpin', thread: 't1' }); });
  await waitFor(() => expect(action).toHaveBeenCalledWith({ thread: 't1', action: 'unpin' }));
  expect(modeCalls().some(([mode]) => mode === 'conversation')).toBe(false);
});

it('shows the connection scene only on first launch; a network switch keeps the view and shows syncing', async () => {
  let finish!: (value: CompanionSnapshot) => void;
  const snapshot = () => new Promise<CompanionSnapshot>(resolve => { finish = resolve; });
  const { container } = render(<MobileApp client={clientWith({ snapshot })} />);
  expect(await screen.findByText('Connecting to your Mac…')).toBeTruthy();
  expect(container.querySelector('.companion-project-skeleton')).toBeTruthy();
  expect(modeCalls().at(-1)?.[0]).toBe('other');
  await act(async () => finish({ projects: [], threads: [] }));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect(container.querySelector('.companion-project-skeleton')).toBeNull();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  expect(screen.queryByText('Connecting to your Mac…')).toBeNull();
  expect(modeCalls().at(-1)?.[0]).toBe('dashboard');
  await act(async () => finish({ projects: [], threads: [] }));
});

// Drives the real grace period: failures begin at launch and the 60 s deadline passes under fake timers.
async function passGracePeriod() { await act(async () => { await vi.advanceTimersByTimeAsync(61_000); }); }

it('cold launch with the Mac unreachable shows why and a working Try again, never an empty native dashboard', async () => {
  vi.useFakeTimers();
  try {
    let reachable = false;
    const snapshot = vi.fn(async () => { if (!reachable) throw new Error('Network request failed'); return structuredClone(data); });
    const { container } = render(<MobileApp client={clientWith({ snapshot })} />);
    await passGracePeriod();
    expect(screen.getByText('Waiting for your Mac')).toBeTruthy();
    expect(container.querySelector('.companion-project-skeleton')).toBeNull();
    expect(container.querySelector('main')?.getAttribute('data-native-dashboard')).toBeNull();
    expect(modeCalls().at(-1)?.[0]).toBe('other');
    expect(screen.getByRole('alert').textContent).toContain("Can't reach your Mac");
    const tryAgain = screen.getByRole('button', { name: /try again/i });
    reachable = true;
    const before = snapshot.mock.calls.length;
    await act(async () => { fireEvent.click(tryAgain); await vi.advanceTimersByTimeAsync(0); });
    expect(snapshot.mock.calls.length).toBeGreaterThan(before);
    expect(modeCalls().at(-1)?.[0]).toBe('dashboard');
    expect(screen.queryByText('Waiting for your Mac')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('keeps the native dashboard when the Mac goes down after data was loaded', async () => {
  vi.useFakeTimers();
  try {
    let reachable = true;
    const snapshot = vi.fn(async () => { if (!reachable) throw new Error('Network request failed'); return structuredClone(data); });
    const { container } = render(<MobileApp client={clientWith({ snapshot })} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(modeCalls().at(-1)?.[0]).toBe('dashboard');
    reachable = false;
    await passGracePeriod();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(screen.queryByText('Waiting for your Mac')).toBeNull();
    expect(modeCalls().at(-1)?.[0]).toBe('dashboard');
    expect(container.querySelector('main')?.getAttribute('data-native-dashboard')).toBe('true');
  } finally { vi.useRealTimers(); }
});

it('shows the project, thread title and what the agent is doing on the approval card', async () => {
  const snapshot = structuredClone(data);
  Object.assign(snapshot.threads[0], {
    status: 'waiting', provider: 'claude', title: 'Fix the build',
    messages: [{ id: 'a1', role: 'assistant', text: 'Fixing the failing build. I need to clear the cache first.' }],
    pending: { request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf .cache', description: 'Clear the build cache' } } },
  });
  render(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot) })} />);
  await screen.findByRole('button', { name: 'Project: First' }).catch(() => {});
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  const card = (await screen.findByTestId('approval-project')).closest('.approval-card') as HTMLElement;
  expect(within(card).getByTestId('approval-project').textContent).toBe('First');
  expect(within(card).getByText('Fix the build')).toBeTruthy();
  expect(within(card).getByTestId('approval-doing-now').textContent).toBe('Fixing the failing build.');
  expect(within(card).getByTestId('approval-why').textContent).toBe('Clear the build cache');
});

// Master Chief opens as a sheet only from the phone/tablet dashboard; every other entry replaces the main view.
let commanderState = vi.fn();
async function commanderHarness(options: { state?: () => Promise<unknown>; snapshotThread?: boolean } = {}) {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'cmd', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  if (options.snapshotThread !== false) snapshot.threads.push({ id: 'ct', project: 'cmd', title: 'Master Chief chat', status: 'done', updated: 9, messages: [], canReply: true, queued: 0, error: null });
  commanderState = vi.fn(options.state ?? (async () => ({ thread_id: 'ct', status: {} })));
  const commander = { state: commanderState, proposals: async () => [] } as never;
  const result = await renderNew(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot), commander })} />);
  await screen.findByRole('button', { name: 'Project: First' });
  await act(async () => { shell.handlers.dashboard(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  return result;
}

it('dashboard Master Chief action opens a sheet over the retained dashboard, and closing returns to the dashboard', async () => {
  const { container } = await commanderHarness();
  const dashboardNode = container.querySelector('.companion-dashboard-preserved')!;
  await dashboardAction({ action: 'commander' });
  await waitFor(() => expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ threadSheet: true })]));
  expect(container.querySelector('.companion-dashboard-preserved')).toBe(dashboardNode);
  await act(async () => { shell.handlers.navBack(); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  expect((dashboardNode as HTMLElement).hidden).toBe(false);
});

const mainScreen = (container: HTMLElement) => container.querySelector('main')?.getAttribute('data-screen');

it('Master Chief tab tap (commander:open) opens the existing conversation from the snapshot, before the Mac answers', async () => {
  let release: (v: unknown) => void = () => {};
  const { container } = await commanderHarness({ state: () => new Promise(r => { release = r; }) });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 'commander:open' }); });
  // The Mac has not answered yet, and the existing thread is already on screen.
  await waitFor(() => expect(mainScreen(container)).toBe('conversation'));
  expect(modeCalls().at(-1)?.[0]).toBe('commander');
  expect(commanderState).toHaveBeenCalled();
  await act(async () => { release({ thread_id: 'ct', status: {} }); });
  expect(mainScreen(container)).toBe('conversation');
});

it('Master Chief tab tap: a commander state error shows an error and never the new-conversation composer', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { container } = await commanderHarness({ state: async () => { throw new Error('Mac unreachable'); }, snapshotThread: false });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 'commander:open' }); });
  // The failure is visible on the native Overview (dashboard model message), and the screen never becomes the composer.
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("Couldn't open Master Chief: Mac unreachable") })));
  expect(mainScreen(container)).not.toBe('new');
  expect(errors.mock.calls.some(c => String(c[0]).includes('mobile.open_commander_failed'))).toBe(true);
  errors.mockRestore();
});

it('Master Chief tab tap: truly empty (no thread anywhere) shows the composer bound to the commander project', async () => {
  const { container } = await commanderHarness({ state: async () => ({ thread_id: null, status: {} }), snapshotThread: false });
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 'commander:open' }); });
  await waitFor(() => expect(mainScreen(container)).toBe('new'));
  expect(modeCalls().at(-1)).toEqual(['commander', expect.objectContaining({ placeholder: 'Message', threadSheet: false })]);
  // The home-project effect must not swap the commander project for a normal one.
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  expect(modeCalls().at(-1)?.[0]).toBe('commander');
});

it('Master Chief commander:new still opens the empty commander composer without looking up the existing thread', async () => {
  const { container } = await commanderHarness();
  commanderState.mockClear();
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 'commander:new' }); });
  await waitFor(() => expect(mainScreen(container)).toBe('new'));
  expect(modeCalls().at(-1)?.[0]).toBe('commander');
  expect(commanderState).not.toHaveBeenCalled();
});

it('Master Chief opened from the thread drawer (commander:open) replaces the main view, not a sheet', async () => {
  await commanderHarness();
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 'commander:open' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('commander'));
  expect(modeCalls().at(-1)?.[1]).toMatchObject({ threadSheet: false });
});

// ---- Call availability, loading stubs and blocked-start diagnostics ----
import { CALL_PROBLEM_EVENT } from './call-diagnostics';

const chiefSnapshot = (row: Record<string, unknown>) => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', title: 'Master Chief', status: 'done', updated: 9, messages: [], queued: 0, error: null, ...row } as never);
  return snapshot;
};
const chiefClient = (snapshot: () => CompanionSnapshot, extra: Partial<CompanionClient> = {}) => clientWith({
  snapshot: async () => structuredClone(snapshot()), transcribe: vi.fn(), reply: vi.fn(async () => {}), log: vi.fn(),
  commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never, ...extra,
});
const tapCall = () => act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
const watchProblems = () => {
  const problems: string[] = [];
  const listener = (e: Event) => problems.push((e as CustomEvent<string>).detail);
  window.addEventListener(CALL_PROBLEM_EVENT, listener);
  return { problems, stop: () => window.removeEventListener(CALL_PROBLEM_EVENT, listener) };
};

it('Overview call while the Master Chief row is a loading stub waits, then starts once loaded (no "cannot be replied to")', async () => {
  let loaded = false;
  const client = chiefClient(() => chiefSnapshot(loaded ? { canReply: true, messagesLoaded: true } : { canReply: false, messagesLoaded: false }));
  const watch = watchProblems();
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await tapCall();
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('commander'));
  expect(callIo.start).not.toHaveBeenCalled();
  expect(watch.problems).toEqual([]);
  loaded = true;
  await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1), { timeout: 8000 });
  watch.stop();
  expect(watch.problems.filter(p => p.includes('cannot be replied to'))).toEqual([]);
  await expectInlineCall();
}, 15000);

it('Overview call when the loaded Master Chief row has canReply false is refused loudly, logged, and never redirected to another thread', async () => {
  const client = chiefClient(() => chiefSnapshot({ canReply: false, messagesLoaded: true, pending: { kind: 'approval' } }));
  const watch = watchProblems();
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await tapCall();
  await waitFor(() => expect(watch.problems.some(p => p.includes('this thread cannot be replied to'))).toBe(true));
  watch.stop();
  expect(callIo.start).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
  expect(client.start).not.toHaveBeenCalled();
  expect(modeCalls().filter(([mode]) => mode === 'commander').length).toBeGreaterThan(0);
});

it('a blocked start is written to the Mac log as call.blocked with screen, target, commander ids and row flags', async () => {
  const client = chiefClient(() => chiefSnapshot({ canReply: false, messagesLoaded: true, pending: { kind: 'approval' } }));
  const watch = watchProblems();
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await tapCall();
  await waitFor(() => expect(client.log).toHaveBeenCalledWith('call.blocked', expect.objectContaining({
    reason: 'this thread cannot be replied to', source: 'MobileApp.pendingChiefCall.cannotReply', screen: 'conversation', detail: true, target: 'commander-thread',
    rowCanReply: false, rowMessagesLoaded: true, rowHasPending: true, commanderStateThread: 'commander-thread', commanderGuessThread: 'commander-thread',
  })));
  watch.stop();
});

it('set_mode call.unavailableReason: null when a start would be attempted, a reason when not connected, null during an active call', async () => {
  // Not connected: the Mac never answers.
  const offline = clientWith({ snapshot: async () => { throw new Error('Mac unreachable'); } });
  const first = render(<MobileApp client={offline} />);
  await waitFor(() => expect(typeof (lastCall() as { unavailableReason?: unknown } | undefined)?.unavailableReason).toBe('string'));
  expect((lastCall() as { unavailableReason?: string }).unavailableReason).toBe('not connected to your Mac');
  first.unmount();
  cleanup();
  vi.clearAllMocks();
  // Startable Overview.
  const client = chiefClient(() => chiefSnapshot({ canReply: true, messagesLoaded: true }));
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await waitFor(() => expect(lastCall()).toEqual(expect.objectContaining({ unavailableReason: null })));
  expect(rawModeCalls().every(([, options]) => (options.call as { unavailableReason?: unknown }).unavailableReason !== undefined)).toBe(true);
  // Active call.
  await tapCall();
  await expectInlineCall();
  expect((lastCall() as { unavailableReason?: unknown }).unavailableReason).toBeNull();
});

it('Master Chief call utterances carry the focus this phone had when the user started speaking', async () => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', title: 'Master Chief', status: 'done', updated: 9, messages: [], messagesLoaded: true, canReply: true, queued: 0, error: null } as never);
  const reply = vi.fn(async (_input: { options?: { focus?: unknown } }) => {});
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply: reply as never, commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
  await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('commander'));
  // On the Master Chief conversation itself, "this one" is nothing.
  await act(async () => { callIo.handler({ type: 'speech-start' }); callIo.handler({ type: 'segment', text: 'Look at this one' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 2500 });
  expect(reply.mock.calls[0][0].options).toMatchObject({ steer: true, focus: { state: 'none', reason: 'commander', surface: 'iphone', changed_to: null } });
  // Back on the dashboard.
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'closeSheet' }); });
  await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
  await act(async () => { callIo.handler({ type: 'speech-start' }); callIo.handler({ type: 'segment', text: 'And this one' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(2), { timeout: 2500 });
  expect(reply.mock.calls[1]?.[0].options?.focus).toMatchObject({ state: 'none', reason: 'home' });
});

it('a thread call to an ordinary thread sends no focus', async () => {
  const reply = vi.fn(async (_input: { options?: Record<string, unknown> }) => {});
  const client = clientWith({ reply: reply as never, transcribe: vi.fn(), action: vi.fn(async () => {}) });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.handlers.selectThread).toBeTruthy());
  await act(async () => { (shell.handlers.selectThread as (p: { id: string }) => void)({ id: 't1' }); });
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  await expectInlineCall();
  await act(async () => { callIo.handler({ type: 'speech-start' }); callIo.handler({ type: 'segment', text: 'Spoken message' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 2500 });
  expect(reply.mock.calls[0]?.[0].options).not.toHaveProperty('focus');
});

it('the call run inside the Master Chief chat (CompanionCall) carries focus', async () => {
  const snapshot = structuredClone(data);
  snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander' });
  snapshot.threads.push({ id: 'commander-thread', project: 'chief', title: 'Master Chief', status: 'done', updated: 9, messages: [], messagesLoaded: true, canReply: true, queued: 0, error: null } as never);
  const reply = vi.fn(async (_input: { options?: Record<string, unknown> }) => {});
  const client = clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply: reply as never, commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [] } as never });
  render(<MobileApp client={client} />);
  await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
  await act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action: 'call' }); });
  await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
  await expectInlineCall();
  await act(async () => { callIo.handler({ type: 'speech-start' }); callIo.handler({ type: 'segment', text: 'Look at this one' }); });
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(1), { timeout: 2500 });
  expect(reply.mock.calls[0]?.[0].options).toMatchObject({ steer: true, focus: { state: 'none', surface: 'iphone' } });
});


describe('modelPillLabel for a provider without levels', () => {
  it('never says Custom: hand-picked model, dispatched model for a level alias, and today\'s text before a turn', () => {
    expect(modelPillLabel('ollama', { model: 'gemma4:12b-mlx', effort: 'default' }, [])).toBe('gemma4:12b-mlx');
    expect(modelPillLabel('ollama', { model: 'freddai-level:fast', effort: 'default' }, [], 'hf.co/LiquidAI/LFM2-1.2B-Tool-GGUF:Q4_K_M')).toBe('LFM2-1.2B-Tool:Q4_K_M');
    expect(modelPillLabel('ollama', { model: 'freddai-level:fast', effort: 'default' }, [])).toBe('Choose model');
    expect(modelPillLabel('ollama', { model: '', effort: 'default' }, [], null)).toBe('Choose model');
  });
  it('leaves levelled providers as they are', () => {
    expect(modelPillLabel('claude', { model: 'freddai-level:normal', effort: 'default' }, [], 'claude-opus-x')).toBe('Normal');
  });
});

describe('agent picker: every option changes what the next message runs on', () => {
  const chiefClient = (level?: string, extra: object = {}) => {
    const snapshot = { ...structuredClone(data), ...extra };
    snapshot.projects.push({ id: 'chief', name: 'Master Chief', color: '#777', canStart: true, kind: 'commander', assistants } as never);
    snapshot.threads.push({ id: 'commander-thread', project: 'chief', agent: 'a', provider: 'claude', title: 'Master Chief', status: 'done', updated: 9, messages: [], messagesLoaded: true, canReply: true, queued: 0, error: null, options: { model: 'haiku', effort: 'medium' } } as never);
    snapshot.hostCapabilities = { call_model_override: true };
    if (level) snapshot.taskRouting = { chief: { accounts: [], level } } as never;
    const reply = vi.fn(async () => {});
    return { reply, client: clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply, commander: { state: async () => ({ thread_id: 'commander-thread', status: {} }), proposals: async () => [], todos: async () => [] } as never }) };
  };
  const threadAction = (action: string) => act(async () => { (shell.handlers.threadAction as (p: { action: string }) => void)({ action }); });
  async function startChiefCall(client: CompanionClient) {
    render(<MobileApp client={client} />);
    await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true, commander: expect.objectContaining({ id: 'chief' }) })));
    await threadAction('call');
    await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
    await expectInlineCall();
  }
  const say = async (reply: ReturnType<typeof vi.fn>, text: string, options: Record<string, unknown>) => {
    await act(async () => { callIo.handler({ type: 'segment', text }); });
    await waitFor(() => expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ thread: 'commander-thread', prompt: text, options: expect.objectContaining(options) })), { timeout: 2500 });
  };

  const markup = () => screen.getByRole('dialog').innerHTML.replace(/(id|for|aria-[a-z]+by)="[^"]*"/g, '');
  const usage = [{ id: 'a', name: 'Personal', provider: 'claude', color: '#d99573', usage: { checked_at: Date.now(), windows: [{ label: 'Week', window: 'weekly', used_percent: 20, resets_at: Math.floor(Date.now() / 1000) + 90000 }] } }];

  it('the call and the composer open the same picker: same markup, same options, same stored choice', async () => {
    const { client } = chiefClient('fast', { productUsage: usage });
    await startChiefCall(client);
    /** Levels, then Custom, as one surface shows them. */
    const surface = async (action: string) => {
      await threadAction(action);
      const levels = markup(); await pick(/^Custom/); const models = markup();
      await pick('Done'); expect(screen.queryByRole('dialog')).toBeNull();
      return { levels, models };
    };
    const call = await surface('callModel');
    expect(await surface('agent')).toEqual(call);
    expect(await surface('model')).toEqual(call);
    await threadAction('callModel');
    const dialog = screen.getByRole('dialog'), names = (group: string) => within(within(dialog).getByRole('group', { name: group })).getAllByRole('button').map(b => b.getAttribute('aria-label') || b.querySelector('strong')?.textContent || b.textContent);
    expect(names('Assistant')).toEqual(['Claude · Personal', 'Codex · Work']);
    expect(within(dialog).getByRole('button', { name: 'Claude · Personal' }).textContent).toMatch(/80% leftresets \w{3} \d\d:\d\d/);
    expect(names('Difficulty')).toEqual(['Smart', 'Normal', 'Fast', 'Custom']);
    await pick(/^Custom/);
    expect(names('Model')).toEqual(['← Levels', 'Fable', 'Opus', 'Sonnet', 'Haiku']);
    await pick('← Levels', 'Smart', 'Done');
    // Picked in the call, shown by the composer after the call.
    await threadAction('hangup');
    await waitFor(() => expect(lastCall()?.active).toBe(false));
    await threadAction('agent');
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Smart' }).getAttribute('aria-pressed')).toBe('true');
    // No native sheet of agents or models is left.
    expect(shell.pickOption).not.toHaveBeenCalled();
  });

  it('a call on an ordinary thread has the same picker, and the next utterance uses the pick', async () => {
    const reply = vi.fn(async () => {});
    const snapshot = structuredClone(data);
    Object.assign(snapshot.threads[0], { agent: 'a', provider: 'claude', messagesLoaded: true });
    render(<MobileApp client={clientWith({ snapshot: async () => structuredClone(snapshot), transcribe: vi.fn(), reply })} />);
    await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('dashboard'));
    await waitFor(() => expect(shell.setDashboard).toHaveBeenLastCalledWith(expect.objectContaining({ connected: true })));
    await dashboardAction({ action: 'thread', project: 'p1', thread: 't1' });
    await waitFor(() => expect(modeCalls().at(-1)?.[0]).toBe('conversation'));
    await threadAction('call');
    await waitFor(() => expect(callIo.start).toHaveBeenCalledTimes(1));
    await expectInlineCall();
    expect(lastCall()).toMatchObject({ modelLabel: 'Normal' });
    await threadAction('callModel');
    const call = markup(); await pick('Done');
    await threadAction('agent');
    expect(markup()).toBe(call);
    await pick(/^Custom/, 'Sonnet', 'Done');
    await waitFor(() => expect(lastCall()).toMatchObject({ modelLabel: 'Sonnet · Default' }));
    await act(async () => { callIo.handler({ type: 'segment', text: 'Carry on' }); });
    await waitFor(() => expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ thread: 't1', prompt: 'Carry on', options: expect.objectContaining({ model: 'sonnet' }) })), { timeout: 2500 });
  });

  it('Master Chief call: another agent is used by the next utterance, and the right side follows it', async () => {
    const { client, reply } = chiefClient('fast');
    await startChiefCall(client);
    await threadAction('callModel');
    await pick('Codex · Work');
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Smart' }).textContent).toContain('Astra');
    await say(reply, 'On Codex', { agent: 'b' });
  });

  it.each([['fable', 'Fable'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']])('Master Chief call: one tap on %s is used while the picker is still open', async (id, label) => {
    const { client, reply } = chiefClient();
    await startChiefCall(client);
    expect(lastCall()).toMatchObject({ modelLabel: 'Haiku · Medium' });
    await threadAction('callModel');
    await pick(label);
    await waitFor(() => expect(lastCall()).toMatchObject({ modelLabel: `${label} · Medium` }));
    await say(reply, `Use ${id}`, { model: id, effort: 'medium', call_model_override: true });
  });

  it.each(['smart', 'normal', 'fast'])('Master Chief call: the %s difficulty preset', async level => {
    const { client, reply } = chiefClient();
    await startChiefCall(client);
    await threadAction('callModel');
    await pick('← Levels', level[0].toUpperCase() + level.slice(1), 'Done');
    await say(reply, `Preset ${level}`, { model: `freddai-level:${level}`, effort: null, call_model_override: true });
  });

  it('a call pick stays after hanging up: the composer shows it, and typed messages use it', async () => {
    const { client, reply } = chiefClient();
    await startChiefCall(client);
    await threadAction('callModel');
    await pick('Opus', 'Done');
    await waitFor(() => expect(lastCall()).toMatchObject({ modelLabel: 'Opus · Medium' }));
    await threadAction('hangup');
    await waitFor(() => expect(lastCall()?.active).toBe(false));
    await send('Typed after the call');
    await waitFor(() => expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'Typed after the call', options: expect.objectContaining({ model: 'opus', effort: 'medium', call_model_override: true }) })));
  });

  it('a fixed Chief level is not overridden until something is picked', async () => {
    const { client, reply } = chiefClient('fast');
    await startChiefCall(client);
    expect(lastCall()).toMatchObject({ modelLabel: 'Fast' });
    await say(reply, 'Nothing picked', { model: 'freddai-level:fast' });
    expect((reply.mock.calls.at(-1) as unknown as [{ options: object }])[0].options).not.toHaveProperty('call_model_override');
  });

  it.each(['fable', 'opus', 'sonnet', 'haiku'])('new thread: Custom, then %s', async id => {
    const client = clientWith();
    await renderNew(<MobileApp client={client} />);
    await screen.findByRole('button', { name: 'Project: First' });
    await threadAction('agent');
    await pick(/^Custom/, id[0].toUpperCase() + id.slice(1), 'Done');
    await send(`Start on ${id}`);
    await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ project: 'p1', assistant: 'a', options: expect.objectContaining({ model: id }) })));
  });

  it.each(['smart', 'normal', 'fast'])('new thread: the %s preset', async level => {
    const client = clientWith();
    await renderNew(<MobileApp client={client} />);
    await screen.findByRole('button', { name: 'Project: First' });
    await threadAction('agent');
    await pick(level[0].toUpperCase() + level.slice(1), 'Done');
    await send(`Start on ${level}`);
    await waitFor(() => expect(client.start).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ model: `freddai-level:${level}` }) })));
  });
});
