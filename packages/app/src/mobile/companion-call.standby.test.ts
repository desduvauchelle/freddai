/** Phone transport for Standby Mode: the `standby` call_control action, native `standby` events, and the post-wake command recording. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { companionCallIo } from './companion-call';
import { VoiceCallController, type CallEvent, type CallThread } from '../desktop/voiceCall';
import type { CompanionClient } from './companion';
const native = vi.hoisted(() => ({ supported: true, handler: (_event: unknown) => {}, unregister: vi.fn(), invoke: vi.fn(async (_cmd: string, _args?: unknown) => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, addPluginListener: vi.fn(async (_plugin, _event, handler) => { native.handler = handler; return { unregister: native.unregister }; }) }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => native.supported, discardFiles: vi.fn() }));
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const CALL = 'plugin:native-shell|call_control';
const standbyCalls = () => native.invoke.mock.calls.filter(c => (c[1] as { action?: string } | undefined)?.action === 'standby').map(c => c[1]);
function setup(text = 'Hey Freddy, what is on my calendar') {
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => ({ text })) } as unknown as CompanionClient;
  return { client, io: companionCallIo(client) };
}
beforeEach(() => { native.supported = true; vi.clearAllMocks(); native.invoke.mockImplementation(async () => {}); localStorage.clear(); });

describe('companion call transport: Standby Mode', () => {
  it('sends nothing about standby when the preference is unset', async () => {
    const { io } = setup();
    const controller = new VoiceCallController(io, () => ({ isBusy: () => false, stopTurn: vi.fn(), sendText: vi.fn() }) as unknown as CallThread, { speak: false, mode: 'queue' });
    await controller.begin();
    expect(standbyCalls()).toEqual([]);
    await controller.end();
  });

  it('setStandby invokes the standby action with on / off', async () => {
    const { io } = setup();
    await io.listen(() => {}); await io.start();
    await io.setStandby!(true);
    await io.setStandby!(false);
    expect(native.invoke).toHaveBeenCalledWith(CALL, { action: 'standby', text: 'on' });
    expect(native.invoke).toHaveBeenCalledWith(CALL, { action: 'standby', text: 'off' });
    await io.stop();
  });

  it('a saved preference arms standby BEFORE start (never `standby on` after); a rejected arm aborts the start loudly', async () => {
    localStorage.setItem('freddai.call.standby', 'true');
    const { io } = setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    native.invoke.mockImplementation(async (_c, args) => { if ((args as { action: string }).action === 'standby-arm') throw 'Speech recognition is not allowed. Enable it in Settings.'; });
    const controller = new VoiceCallController(io, () => ({ isBusy: () => false, stopTurn: vi.fn(), sendText: vi.fn() }) as unknown as CallThread, { speak: false, mode: 'queue' });
    await controller.begin(); await flush();
    const names = native.invoke.mock.calls.map(c => (c[1] as { action: string }).action);
    expect(names).toContain('standby-arm');
    expect(names).not.toContain('start');
    expect(names).not.toContain('standby');
    expect(controller.getSnapshot().error).toContain('Speech recognition is not allowed');
    expect(controller.getSnapshot().standby).toBe(false);
    await controller.end();
  });

  it('has no standby support off the native shell', () => {
    native.supported = false;
    expect(setup().io.setStandby).toBeUndefined();
  });

  it('forwards native standby events to the controller', async () => {
    const { io } = setup();
    const events: CallEvent[] = [];
    await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'standby', state: 'waiting' });
    native.handler({ type: 'standby', state: 'off', reason: 'failed', error: 'route changed' });
    expect(events).toEqual([{ type: 'standby', state: 'waiting' }, { type: 'standby', state: 'off', reason: 'failed', error: 'route changed' }]);
    await io.stop();
  });

  it('privacy: while only waiting events arrive nothing is transcribed or uploaded', async () => {
    const { io, client } = setup();
    const events: CallEvent[] = [];
    await io.listen(e => events.push(e)); await io.start();
    for (const state of ['waiting', 'suspended', 'waiting'] as const) native.handler({ type: 'standby', state });
    await flush();
    expect(client.transcribe).not.toHaveBeenCalled();
    expect(events.every(e => e.type === 'standby')).toBe(true);
    await io.stop();
  });

  it('fail closed: a legacy standbyCommand recording is never transcribed or uploaded and is reported', async () => {
    const { io, client } = setup();
    const events: CallEvent[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/cmd.m4a', reason: 'silence', msSinceVoiced: 900, standbyCommand: true });
    await flush();
    expect(client.transcribe).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'standby-blocked', reason: 'standby_command_recording' }]);
    await io.stop();
  });

  it('fail closed: any recording while standby is waiting is blocked', async () => {
    const { io, client } = setup();
    const events: CallEvent[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await io.listen(e => events.push(e)); await io.start();
    await io.setStandby!(true);
    native.handler({ type: 'standby', state: 'waiting' });
    native.handler({ type: 'recording', path: '/tmp/rogue.m4a', msSinceVoiced: 900 });
    await flush();
    expect(client.transcribe).not.toHaveBeenCalled();
    expect(events).toContainEqual({ type: 'standby-blocked', reason: 'recording_while_waiting' });
    await io.stop();
  });

  it('regression: with standby off an ordinary recording is transcribed as before', async () => {
    const { io } = setup('Hello from the phone');
    const events: CallEvent[] = [];
    await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/plain.m4a', msSinceVoiced: 900 });
    await flush();
    expect(events).toContainEqual({ type: 'segment-end', msSinceVoiced: 900 });
    expect(events).toContainEqual({ type: 'segment', text: 'Hello from the phone' });
    expect(events.some(e => e.type === 'standby-blocked')).toBe(false);
    await io.stop();
  });

  it('end to end: a standby-command is submitted as one turn right away', async () => {
    const { io } = setup();
    const sendText = vi.fn(async () => {});
    const controller = new VoiceCallController(io, () => ({ isBusy: () => false, stopTurn: vi.fn(), sendText }) as unknown as CallThread, { speak: false, mode: 'queue' });
    await controller.begin();
    controller.setStandby(true);
    native.handler({ type: 'standby', state: 'waiting' });
    native.handler({ type: 'standby', state: 'awake' });
    native.handler({ type: 'standby-command', text: 'what is on my calendar' });
    native.handler({ type: 'standby', state: 'waiting' });
    await flush();
    expect(sendText).toHaveBeenCalledExactlyOnceWith('what is on my calendar');
    expect(controller.getSnapshot().standbyState).toBe('waiting');
    await controller.end();
  });
});
