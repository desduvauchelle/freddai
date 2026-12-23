/**
 * Privacy proof for Standby Mode: the REAL VoiceCallController + companionCallIo + nativeCompanionClient, with only the lowest transport (Tauri `invoke`, through which every
 * request to the Mac leaves the app) mocked. Every outbound call is captured byte-for-byte (JSON) and checked: in standby no audio is transcribed or uploaded,
 * the pre-wake marker words never appear anywhere, and exactly the command texts are sent.
 * Native's contract is simulated by its events: `standby` states and `standby-command` (recognized text of only the words after the wake phrase). Audio never reaches JS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { VoiceCallController, type CallEvent, type CallThread } from '../desktop/voiceCall';

type Sent = { cmd: string; body: string; op?: string };
const net = vi.hoisted(() => ({ handler: (_e: unknown) => {}, sent: [] as { cmd: string; body: string; op?: string }[], discarded: [] as string[], transcript: 'normal speech.', failStart: 0 }));
vi.mock('@tauri-apps/api/core', () => ({
  Channel: class { onmessage?: (n: number) => void; toJSON() { return {}; } },
  addPluginListener: vi.fn(async (_p: string, _e: string, handler: (e: unknown) => void) => { net.handler = handler; return { unregister: vi.fn() }; }),
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const body = JSON.stringify(args ?? null);
    const op = cmd === 'companion_composer' ? String((args as { operation?: string }).operation) : undefined;
    net.sent.push({ cmd, body, op });
    if (cmd === 'companion_start' && net.failStart > 0) { net.failStart--; throw new Error('Mac unreachable'); }
    if (op === 'voice') return { enabled: true, ready: true };
    if (op === 'call_prewarm') return { debug: false, debugSession: null };
    if (op === 'upload') return { id: 'up1', chunkBytes: 1024 };
    if (op === 'transcribe') return { text: net.transcript, turnComplete: 0.9 };
    if (cmd === 'companion_transcribe_path') return { text: net.transcript, durationMs: 1000, model: 'm', turnComplete: 0.9 };
    return null;
  }),
}));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => true, discardFiles: vi.fn(async (paths: string[]) => { net.discarded.push(...paths); }) }));
import { nativeCompanionClient } from './native-client';
import { companionCallIo } from './companion-call';

const MARKERS = ['pineapple', 'submarine'];
const AUDIO_OPS = new Set(['upload', 'transcribe']);
const isAudio = (s: Sent) => s.cmd === 'companion_transcribe_path' || (s.op !== undefined && AUDIO_OPS.has(s.op));
/** Turns handed to the Mac (the real client's turn-start request). */
const turns = () => net.sent.filter(s => s.cmd === 'companion_start').map(s => (JSON.parse(s.body) as { prompt: string }).prompt);
const actions = () => net.sent.filter(s => s.cmd === 'plugin:native-shell|call_control').map(s => `${(JSON.parse(s.body) as { action: string }).action}:${(JSON.parse(s.body) as { text: string | null }).text ?? ''}`);
const emit = async (e: Record<string, unknown>) => { net.handler(e); await vi.advanceTimersByTimeAsync(0); };

async function call() {
  const thread: CallThread = {
    isBusy: () => false, stopTurn: async () => {},
    sendText: async text => { await nativeCompanionClient.start!({ project: 'p', assistant: 'a', prompt: text, requestId: `r${net.sent.length}` } as never); },
  };
  const c = new VoiceCallController(companionCallIo(nativeCompanionClient), () => thread, { speak: false, mode: 'queue' });
  await c.begin();
  await vi.advanceTimersByTimeAsync(0);
  return c;
}
const standbyOn = async (c: VoiceCallController) => { c.setStandby(true); await vi.advanceTimersByTimeAsync(0); await emit({ type: 'standby', state: 'waiting' }); };
const wake = async (text: string) => { await emit({ type: 'standby', state: 'awake', reason: 'live' }); await emit({ type: 'standby-command', text }); await emit({ type: 'standby', state: 'waiting', reason: 'command' }); await vi.advanceTimersByTimeAsync(50); };
/** Invariants over EVERY captured outbound body. */
function expectPrivate(commands: string[]) {
  expect(net.sent.filter(isAudio)).toEqual([]);
  for (const s of net.sent) for (const m of MARKERS) expect(s.body.toLowerCase(), `${s.cmd}/${s.op} leaks ${m}`).not.toContain(m);
  expect(turns()).toEqual(commands);
  // The command text appears in no request except the turn itself (logs carry lengths only).
  for (const text of commands) for (const s of net.sent) if (s.cmd !== 'companion_start') expect(s.body, `${s.cmd}/${s.op} carries command text`).not.toContain(text);
}

beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); net.sent.length = 0; net.discarded.length = 0; net.transcript = 'normal speech.'; net.failStart = 0;
  for (const m of ['error', 'warn', 'info', 'debug']) vi.spyOn(console, m as 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Standby Mode outbound payloads (real controller + transport + client, mocked invoke)', () => {
  it('pre-wake chatter produces nothing: no recording, upload, transcription or turn', async () => {
    const c = await call(); await standbyOn(c);
    for (const e of [{ type: 'level', level: 0.4 }, { type: 'level', level: 0.6 }, { type: 'speech-start' }]) await emit(e); // the marker chatter "pineapple submarine" is only ever heard on-device
    await vi.advanceTimersByTimeAsync(20_000);
    expectPrivate([]);
    expect(c.getSnapshot()).toMatchObject({ standby: true, standbyState: 'waiting' });
    await c.end();
  });

  it('one-breath command after chatter sends only the command text', async () => {
    const c = await call(); await standbyOn(c);
    await wake('turn off the lights');
    expectPrivate(['turn off the lights']);
    await c.end();
  });

  it('paused command (wake, silence, then the command) sends only the command text', async () => {
    const c = await call(); await standbyOn(c);
    await emit({ type: 'standby', state: 'awake', reason: 'live' });
    await vi.advanceTimersByTimeAsync(4000);
    await emit({ type: 'standby-command', text: "what's on my calendar" });
    await emit({ type: 'standby', state: 'waiting' }); await vi.advanceTimersByTimeAsync(50);
    expectPrivate(["what's on my calendar"]);
    await c.end();
  });

  it('repeat path: "say that again" sends nothing until the repeated command arrives', async () => {
    const c = await call(); await standbyOn(c);
    await emit({ type: 'standby', state: 'awake', reason: 'repeat' });
    expect(c.getSnapshot().standbyRepeat).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(turns()).toEqual([]);
    await emit({ type: 'standby', state: 'awake', reason: 'live' });
    await emit({ type: 'standby-command', text: 'set a timer for ten minutes' });
    await emit({ type: 'standby', state: 'waiting' }); await vi.advanceTimersByTimeAsync(50);
    expectPrivate(['set a timer for ten minutes']);
    await c.end();
  });

  it('an empty command (wake only) sends nothing', async () => {
    const c = await call(); await standbyOn(c);
    await wake('');
    await wake('   ');
    expectPrivate([]);
    await c.end();
  });

  it('repeated wakes are three separate turns, exactly the command texts', async () => {
    const c = await call(); await standbyOn(c);
    await wake('first command'); await wake('second command'); await wake('third command');
    expectPrivate(['first command', 'second command', 'third command']);
    await c.end();
  });

  it('a rogue recording while waiting is blocked: zero uploads, visible error, nothing leaks', async () => {
    const c = await call(); await standbyOn(c);
    await emit({ type: 'recording', path: '/tmp/rogue.m4a', reason: 'silence', msSinceVoiced: 800 });
    await emit({ type: 'recording', path: '/tmp/rogue2.m4a', standbyCommand: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expectPrivate([]);
    expect(c.getSnapshot().error).toContain('Standby blocked an unexpected audio upload');
    expect(net.discarded).toEqual(['/tmp/rogue.m4a', '/tmp/rogue2.m4a']);
    await c.end();
  });

  it('regression: with standby off a normal recording still uploads/transcribes and is sent as a turn', async () => {
    const c = await call();
    expect(net.sent.some(s => s.cmd === 'plugin:native-shell|call_control' && s.body.includes('"standby"'))).toBe(false);
    await emit({ type: 'recording', path: '/tmp/normal.m4a', reason: 'silence', msSinceVoiced: 900 });
    await vi.advanceTimersByTimeAsync(8000);
    expect(net.sent.filter(s => s.cmd === 'companion_transcribe_path').map(s => JSON.parse(s.body).path)).toEqual(['/tmp/normal.m4a']);
    expect(turns()).toEqual(['normal speech.']);
    expect(c.getSnapshot().error).toBeNull();
    await c.end();
  });

  it('turning standby off restores the normal recording path', async () => {
    const c = await call(); await standbyOn(c);
    c.setStandby(false); await vi.advanceTimersByTimeAsync(0);
    await emit({ type: 'standby', state: 'off', reason: 'user' });
    await emit({ type: 'recording', path: '/tmp/after-off.m4a', reason: 'silence', msSinceVoiced: 900 });
    await vi.advanceTimersByTimeAsync(8000);
    expect(net.sent.filter(s => s.cmd === 'companion_transcribe_path').length).toBe(1);
    expect(turns()).toEqual(['normal speech.']);
    expect(c.getSnapshot().error).toBeNull();
    await c.end();
  });

  it('saved pref ON: standby-arm on is sent BEFORE start, no `standby on` afterwards, nothing uploads', async () => {
    localStorage.setItem('freddai.call.standby', 'true');
    const c = await call();
    expect(actions().slice(0, 2)).toEqual(['standby-arm:on', 'start:']);
    expect(actions().some(a => a.startsWith('standby:'))).toBe(false);
    // Armed but native has not confirmed yet: a recording in this window is still blocked.
    await emit({ type: 'recording', path: '/tmp/early.m4a' });
    expect(c.getSnapshot().error).toContain('Standby blocked an unexpected audio upload');
    c.dismissError();
    await emit({ type: 'standby', state: 'waiting' });
    await wake('turn off the lights');
    expectPrivate(['turn off the lights']);
    await c.end();
  });

  it('saved pref OFF: standby-arm off is sent before start so native never inherits stale arming', async () => {
    const c = await call();
    expect(actions().slice(0, 2)).toEqual(['standby-arm:off', 'start:']);
    await c.end();
  });

  it('any recording is blocked while standby is awake or suspended too', async () => {
    const c = await call(); await standbyOn(c);
    await emit({ type: 'standby', state: 'awake', reason: 'live' });
    await emit({ type: 'recording', path: '/tmp/a.m4a' });
    await emit({ type: 'standby', state: 'suspended', reason: 'muted' });
    await emit({ type: 'recording', path: '/tmp/b.m4a' });
    expectPrivate([]);
    expect(net.discarded).toEqual(['/tmp/a.m4a', '/tmp/b.m4a']);
    await c.end();
  });

  it('held failure: error + mic-off text, zero uploads until the user resumes, then normal upload works', async () => {
    const c = await call(); await standbyOn(c);
    await emit({ type: 'standby', state: 'off', reason: 'failed', error: 'Speech recognition stopped', held: true });
    expect(c.getSnapshot().error).toContain('Mic is off — tap the mic to talk normally');
    expect(c.getSnapshot().muted).toBe(true);
    await emit({ type: 'recording', path: '/tmp/held.m4a' }); // must not exist, but if it does it is blocked
    await vi.advanceTimersByTimeAsync(10_000);
    expect(net.sent.filter(isAudio)).toEqual([]);
    expect(actions().filter(a => a.startsWith('resume'))).toEqual([]);
    c.toggleMute(); await vi.advanceTimersByTimeAsync(0);
    expect(actions().filter(a => a.startsWith('resume')).length).toBe(1);
    await emit({ type: 'recording', path: '/tmp/normal.m4a', reason: 'silence', msSinceVoiced: 900 });
    await vi.advanceTimersByTimeAsync(8000);
    expect(net.sent.filter(s => s.cmd === 'companion_transcribe_path').map(s => JSON.parse(s.body).path)).toEqual(['/tmp/normal.m4a']);
    expect(turns()).toEqual(['normal speech.']);
    await c.end();
  });

  it('stale state: hang up in standby, then a call with standby off uploads normally', async () => {
    const c1 = await call(); await standbyOn(c1);
    await c1.end();
    localStorage.setItem('freddai.call.standby', 'false');
    net.sent.length = 0;
    const c2 = await call();
    expect(actions().slice(0, 2)).toEqual(['standby-arm:off', 'start:']);
    await emit({ type: 'recording', path: '/tmp/call2.m4a', reason: 'silence', msSinceVoiced: 900 });
    await vi.advanceTimersByTimeAsync(8000);
    expect(net.sent.filter(s => s.cmd === 'companion_transcribe_path').length).toBe(1);
    expect(turns()).toEqual(['normal speech.']);
    expect(c2.getSnapshot().error).toBeNull();
    await c2.end();
  });

  it('a rejected standby on resets the guard: normal recordings are not blocked afterwards', async () => {
    const c = await call();
    const { invoke } = await import('@tauri-apps/api/core');
    const original = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((async (cmd: string, args?: Record<string, unknown>) => { if (cmd === 'plugin:native-shell|call_control' && (args as { action?: string }).action === 'standby') throw 'No speech permission'; return original(cmd, args); }) as never);
    c.setStandby(true); await vi.advanceTimersByTimeAsync(0);
    vi.mocked(invoke).mockImplementation(original);
    expect(c.getSnapshot().error).toContain('No speech permission');
    expect(localStorage.getItem('freddai.call.standby')).toBe('true');
    await emit({ type: 'recording', path: '/tmp/n.m4a', reason: 'silence', msSinceVoiced: 900 });
    await vi.advanceTimersByTimeAsync(8000);
    expect(turns()).toEqual(['normal speech.']);
    await c.end();
  });

  it('logs never carry command text, also when a failed standby turn is resent with the next one', async () => {
    const c = await call(); await standbyOn(c);
    net.failStart = 1;
    await wake('first secret command');
    await wake('second secret command');
    expect(turns()).toEqual(['first secret command', 'first secret command second secret command']);
    for (const s of net.sent) if (s.cmd !== 'companion_start') for (const t of ['first secret', 'second secret']) expect(s.body, `${s.cmd}/${s.op}`).not.toContain(t);
    for (const s of net.sent) for (const m of MARKERS) expect(s.body.toLowerCase()).not.toContain(m);
    await c.end();
  });

  it('not_caught: a brief visible line, standby stays on, cleared by the next state change', async () => {
    const c = await call(); await standbyOn(c);
    await emit({ type: 'standby', state: 'waiting', reason: 'not_caught' });
    expect(c.getSnapshot()).toMatchObject({ standby: true, standbyState: 'waiting', standbyNotCaught: true, notice: "Didn't catch that — say “Hey Freddy” again" });
    expect(c.getSnapshot().error).toBeNull();
    await emit({ type: 'standby', state: 'awake' });
    expect(c.getSnapshot()).toMatchObject({ standby: true, standbyNotCaught: false, notice: null });
    await emit({ type: 'standby', state: 'waiting', reason: 'not_caught' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(c.getSnapshot()).toMatchObject({ standby: true, standbyNotCaught: false });
    expectPrivate([]);
    await c.end();
  });
});

// Native's own scenario fixture (scripts/tests/ios-call-endpointer/fixtures/standby-outbound.json), loaded dynamically so new scenarios are replayed automatically.
const FIXTURE = resolve(__dirname, '../../../../scripts/tests/ios-call-endpointer/fixtures/standby-outbound.json');
type Fixture = { preWakeMarkerWords?: string[]; scenarios: { name: string; events: Record<string, unknown>[] }[] };
const fixture: Fixture | null = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : null;
describe.skipIf(!fixture)('native standby-outbound.json scenarios replayed end to end', () => {
  it('the fixture is non-empty and has no recording events', () => {
    expect(fixture!.scenarios.length).toBeGreaterThan(0);
    for (const sc of fixture!.scenarios) expect(sc.events.some(e => e.type === 'recording'), sc.name).toBe(false);
  });
  for (const sc of fixture?.scenarios ?? []) {
    it(`scenario ${sc.name}`, async () => {
      const c = await call();
      c.setStandby(true); await vi.advanceTimersByTimeAsync(0);
      for (const e of sc.events) { net.handler(e); await vi.advanceTimersByTimeAsync(50); }
      await vi.advanceTimersByTimeAsync(20_000);
      const expected = sc.events.filter(e => e.type === 'standby-command').map(e => String(e.text).trim()).filter(Boolean);
      expectPrivate(expected); // no audio/transcribe calls, no pre-wake words, turns == commands: for every scenario, held or not
      const hold = sc.events.find(e => e.type === 'standby' && e.held === true);
      if (!hold) {
        expect(c.getSnapshot().standby).toBe(true);
        expect(c.getSnapshot().error).toBeNull();
      } else {
        const snap = c.getSnapshot();
        expect(snap.error, `${sc.name}: held failure must be visible`).toContain('Mic is off — tap the mic to talk normally');
        expect(snap.muted, `${sc.name}: mic-off / muted state`).toBe(true);
        expect(snap.standby).toBe(false);
        // Pref kept for a plain failure, cleared only when standby is unavailable on this device.
        expect(localStorage.getItem('freddai.call.standby')).toBe(hold.reason === 'unavailable' ? 'false' : 'true');
        expect(net.sent.filter(isAudio)).toEqual([]);
        // Nothing resumed by itself.
        expect(actions().filter(a => a.startsWith('resume'))).toEqual([]);
      }
      await c.end();
    });
  }
});
