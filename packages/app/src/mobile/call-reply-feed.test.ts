import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from '../desktop/voiceCall';
import { VOICE_CALL_SUFFIX } from '../conversation/voiceCallMarkup';
import type { SpeechEvent, SpeechOutput } from '../conversation/speechOutput';
import type { ThreadReplyState } from './companion';
import { FAST_POLL_MS, createFirstTextTracker, mergeReplyFeed, runReplyFeed } from './call-reply-feed';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const userMsg = { id: 'u1', role: 'user', text: `hi${VOICE_CALL_SUFFIX}` };
const thread = (over: Partial<{ status: string; updated: number; messages: { id: string; role: string; text: string }[] }> = {}) =>
  ({ id: 't1', status: 'running', error: null, updated: 10, messages: [userMsg], ...over });
const state = (text: string, over: Partial<ThreadReplyState> = {}): ThreadReplyState => ({
  thread: 't1', status: 'running', turn: 'running', error: null, updated: 11, user: { id: 'u1', text: userMsg.text },
  assistant: text ? { id: 'a1', text } : null, assistants: text ? [{ id: 'a1', text }] : [], cursor: `c${text.length}`,
  changed: true, held: true, waitedMs: 5, firstTextAtMs: 1000, macNowMs: 1050, ...over,
});

describe('mergeReplyFeed', () => {
  it('adds the streaming reply from the feed without duplicating it once the snapshot has the message', () => {
    const early = mergeReplyFeed(thread(), state('Hello th'));
    expect(early.messages.map(m => m.id)).toEqual(['u1', 'a1']);
    expect(early.busy).toBe(true);
    const caughtUp = mergeReplyFeed(thread({ updated: 12, messages: [userMsg, { id: 'a1', role: 'assistant', text: 'Hello there, friend' }] }), state('Hello th'));
    expect(caughtUp.messages.map(m => m.id)).toEqual(['u1', 'a1']);
    expect(caughtUp.messages[1].text).toBe('Hello there, friend');
  });
  it('never shrinks a message and takes the longer text from either source', () => {
    const snap = thread({ messages: [userMsg, { id: 'a1', role: 'assistant', text: 'Hello' }] });
    expect(mergeReplyFeed(snap, state('Hello there')).messages[1].text).toBe('Hello there');
    expect(mergeReplyFeed(snap, state('Hel')).messages[1].text).toBe('Hello');
  });
  it('ignores a feed older than the snapshot and one for another thread', () => {
    const snap = thread({ updated: 50, messages: [userMsg, { id: 'u2', role: 'user', text: 'again' }] });
    const merged = mergeReplyFeed(snap, state('old reply'));
    expect(merged.messages.map(m => m.id)).toEqual(['u1', 'u2']);
    expect(mergeReplyFeed(thread(), { ...state('x'), thread: 'other' }).messages).toEqual([userMsg]);
  });
  it('introduces the turn user message when the snapshot lags and reports the turn end and failures from the fresher feed', () => {
    const lag = mergeReplyFeed(thread({ messages: [] }), state('Hi', { turn: 'finished', status: 'done' }));
    expect(lag.messages.map(m => m.id)).toEqual(['u1', 'a1']);
    expect(lag.busy).toBe(false);
    expect(mergeReplyFeed(thread(), state('', { turn: 'error', status: 'failed', error: 'boom' })).failed).toBe('boom');
  });
});

describe('runReplyFeed', () => {
  it('delivers each change as it arrives and paces itself when the Mac answers at once', async () => {
    const states = [state('A', { cursor: 'c1' }), state('A', { cursor: 'c1', changed: false, held: false }), state('AB', { cursor: 'c2', held: false })];
    const abort = new AbortController();
    const got: string[] = [], sleeps: number[] = [], cursors: (string | undefined)[] = [];
    const client = { threadReply: vi.fn(async (input: { cursor?: string }) => { cursors.push(input.cursor); const s = states.shift(); if (!s) { abort.abort(); return state('AB'); } return s; }) };
    await runReplyFeed({ client, thread: 't1', signal: abort.signal, onState: s => got.push(s.assistant?.text ?? ''), onProblem: () => {}, log: () => {}, sleep: async ms => { sleeps.push(ms); } });
    expect(got).toEqual(['A', 'AB']);
    expect(cursors).toEqual([undefined, 'c1', 'c1', 'c2']);
    expect(sleeps).toEqual([FAST_POLL_MS]);
  });
  it('is loud when the feed fails (named log event, problem text) and says when it recovers', async () => {
    const abort = new AbortController();
    const logs: [string, Record<string, unknown>][] = [], problems: (string | null)[] = [];
    let calls = 0;
    const client = { threadReply: vi.fn(async () => { calls++; if (calls === 1) throw new Error('thread_reply.thread: unknown thread "t1"'); if (calls === 3) abort.abort(); return state('ok'); }) };
    await runReplyFeed({ client, thread: 't1', signal: abort.signal, onState: () => {}, onProblem: p => problems.push(p), log: (n, f) => logs.push([n, f]), sleep: async () => {} });
    expect(logs.map(l => l[0])).toEqual(['reply_feed_failed', 'reply_feed_recovered']);
    expect(logs[0][1]).toMatchObject({ thread: 't1', fallback: 'snapshot_only', reason: expect.stringContaining('unknown thread') });
    expect(problems[0]).toContain('live updates unavailable');
    expect(problems[1]).toBeNull();
  });
});

describe('first-text log', () => {
  it('measures promise resolution to controller observation without changing the feed payload', async () => {
    const feed = state('answer');
    const before = JSON.stringify(feed);
    const log = vi.fn();
    const track = createFirstTextTracker(log, () => Date.now() + 20);
    track('t1', { busy: true, messages: [userMsg] }, [userMsg]);
    const abort = new AbortController();
    await runReplyFeed({ client: { threadReply: async () => feed }, thread: 't1', signal: abort.signal,
      onState: f => { track('t1', mergeReplyFeed(thread(), f), [userMsg], f); abort.abort(); }, onProblem: () => {} });
    expect(log.mock.calls[0][1].effect_delay_ms).toBeGreaterThanOrEqual(20);
    expect(JSON.stringify(feed)).toBe(before);
  });

  it('logs each new reply once with phone and Mac times and skips earlier turns', () => {
    const logs: [string, Record<string, unknown>][] = [];
    const track = createFirstTextTracker((n, f) => logs.push([n, f]), () => 5000);
    const old = { id: 'a0', role: 'assistant', text: 'earlier' };
    track('t1', { busy: false, messages: [old] }, [old]);
    const feed = state('Hello');
    track('t1', mergeReplyFeed(thread({ messages: [old, userMsg] }), feed), [old, userMsg], feed);
    track('t1', mergeReplyFeed(thread({ messages: [old, userMsg] }), state('Hello there')), [old, userMsg], state('Hello there'));
    expect(logs).toEqual([['reply_first_text', { thread: 't1', message: 'a1', source: 'thin', phone_received_ms: 5000, mac_first_text_ms: 1000, mac_now_ms: 1050, feed_bytes: expect.any(Number), chars: 5 }]]);
  });
});

describe('first-text log baseline', () => {
  it('logs nothing when a long thread is loaded, then the feed starts, then exactly one event for a new reply', () => {
    const logs: [string, Record<string, unknown>][] = [];
    const track = createFirstTextTracker((n, f) => logs.push([n, f]), () => 5000);
    const old = Array.from({ length: 50 }, (_, i) => [{ id: `old-u${i}`, role: 'user', text: 'q' }, { id: `old-a${i}`, role: 'assistant', text: `answer ${i}` }]).flat();
    const base = [...old, userMsg];
    // The thread is still loading: nothing is baselined or logged.
    track('t1', { busy: false, messages: [] }, [], undefined, false);
    track('t1', mergeReplyFeed(thread({ messages: base }), undefined), base, undefined, true);
    const first = state('', { assistants: [{ id: 'old-a49', text: 'answer 49' }], assistant: { id: 'old-a49', text: 'answer 49' } });
    track('t1', mergeReplyFeed(thread({ messages: base }), first), base, first, true);
    expect(logs).toEqual([]);
    const reply = state('Hello');
    track('t1', mergeReplyFeed(thread({ messages: base }), reply), base, reply, true);
    const more = state('Hello there');
    track('t1', mergeReplyFeed(thread({ messages: base }), more), base, more, true);
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toMatchObject({ message: 'a1', source: 'thin', mac_first_text_ms: 1000, mac_now_ms: 1050, chars: 5 });
    expect(typeof logs[0][1].feed_bytes).toBe('number');
  });
  it('a first snapshot that arrives with many assistant messages logs none', () => {
    const logs: unknown[] = [];
    const track = createFirstTextTracker((n, f) => logs.push([n, f]));
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: 'x' }));
    track('t1', { busy: false, messages: many }, many);
    track('t1', { busy: false, messages: many }, many);
    expect(logs).toEqual([]);
  });
});

describe('thin feed into the call controller', () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  it('speaks streamed reply text before the snapshot has it and does not repeat chunks when the snapshot catches up', async () => {
    const log: string[] = [];
    const listeners = new Set<(e: SpeechEvent) => void>();
    const out: SpeechOutput = {
      kind: 'satellite', speak: vi.fn(async (_u: string, seq: number, text: string) => { log.push(`speak:${seq}:${text}`); }), finish: vi.fn(async () => { log.push('finish'); }),
      stop: vi.fn(async () => {}), warm: vi.fn(async () => {}), release: vi.fn(async () => {}), subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; },
    };
    let handler: (e: CallEvent) => void = () => {};
    const io: CallIo = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
      listen: vi.fn(async h => { handler = h; return () => {}; }), speech: out };
    const call: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
    const c = new VoiceCallController(io, () => call, { speak: true, mode: 'queue', local: true });
    await c.begin();
    c.observeThread({ busy: false, messages: [] });
    handler({ type: 'segment', text: 'hi' });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    const snapshotThread = thread();
    c.observeThread(mergeReplyFeed(snapshotThread, undefined));
    // The feed streams two sentences; the 2 s snapshot still shows only the user message.
    c.observeThread(mergeReplyFeed(snapshotThread, state('<spoken>Here is the first sentence. Here is the sec')));
    await vi.advanceTimersByTimeAsync(0);
    expect(log.filter(l => l.startsWith('speak:'))).toEqual(['speak:0:Here is the first sentence.']);
    const full = '<spoken>Here is the first sentence. Here is the second sentence.</spoken>';
    c.observeThread(mergeReplyFeed(snapshotThread, state(full, { turn: 'finished', status: 'done', updated: 12 })));
    // Now the snapshot catches up with the same message, then the feed repeats itself.
    const caughtUp = thread({ status: 'done', updated: 12, messages: [userMsg, { id: 'a1', role: 'assistant', text: full }] });
    c.observeThread(mergeReplyFeed(caughtUp, state(full, { turn: 'finished', status: 'done', updated: 12 })));
    c.observeThread(mergeReplyFeed(caughtUp, undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(log.filter(l => l.startsWith('speak:'))).toEqual(['speak:0:Here is the first sentence.', 'speak:1:Here is the second sentence.']);
    expect(log.filter(l => l === 'finish')).toHaveLength(1);
  });
});
