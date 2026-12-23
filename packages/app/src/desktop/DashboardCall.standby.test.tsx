/** Standby Mode on the dashboard (Master Chief) call: same toggle, saved preference, errors, status fields and command submit as the thread call. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DashboardCall, TOGGLE_STANDBY_EVENT, type DashboardCallState } from './DashboardCall';
import { clearListenSessions, type CallEvent, type CallIo } from './voiceCall';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
beforeEach(() => { localStorage.clear(); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { cleanup(); clearListenSessions(); vi.restoreAllMocks(); });

async function start(opts: { reject?: Error } = {}) {
  let emit!: (event: CallEvent) => void;
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    setStandby: vi.fn(async () => { if (opts.reject) throw opts.reject; }),
    armStandby: vi.fn(async () => {}),
    listen: vi.fn(async handler => { emit = handler; return () => {}; }),
  };
  const sendText = vi.fn(async (_text: string) => {});
  const onCallState = vi.fn<(s: DashboardCallState) => void>();
  render(<DashboardCall visible enabled hideLauncher connected io={io} sendText={sendText} view={{ busy: false, messages: [] }} onCallState={onCallState} />);
  await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
  const now = () => onCallState.mock.lastCall![0];
  return { io, sendText, now, emit: (e: CallEvent) => act(async () => { emit(e); }), toggle: () => act(async () => { window.dispatchEvent(new Event(TOGGLE_STANDBY_EVENT)); }) };
}

it('is off by default, toggles from the native tap, and reports waiting / awake / repeat', async () => {
  const t = await start();
  expect(t.io.setStandby).not.toHaveBeenCalled();
  expect(t.now()).toMatchObject({ active: true, standby: false });
  await t.toggle();
  expect(t.io.setStandby).toHaveBeenCalledWith(true);
  expect(localStorage.getItem('freddai.call.standby')).toBe('true');
  await t.emit({ type: 'standby', state: 'waiting' });
  expect(t.now()).toMatchObject({ standby: true, standbyState: 'waiting', phase: 'standby' });
  await t.emit({ type: 'standby', state: 'awake', reason: 'repeat' });
  expect(t.now()).toMatchObject({ standbyState: 'awake', standbyRepeat: true });
  await t.emit({ type: 'standby', state: 'awake', reason: 'live' });
  expect(t.now().standbyRepeat).toBeUndefined();
  await t.toggle();
  expect(t.io.setStandby).toHaveBeenLastCalledWith(false);
  expect(t.now()).toMatchObject({ standby: false });
});

it('applies the saved preference at call start and submits a stripped command at once', async () => {
  localStorage.setItem('freddai.call.standby', 'true');
  const t = await start();
  expect(t.io.armStandby).toHaveBeenCalledWith(true);
  expect(t.io.setStandby).not.toHaveBeenCalled();
  await t.emit({ type: 'standby', state: 'awake' });
  await t.emit({ type: 'standby-command', text: 'Hey Freddy, for HCCI add search' });
  expect(t.sendText).toHaveBeenCalledTimes(1);
  expect(String(t.sendText.mock.calls[0]?.[0])).toContain('for HCCI add search');
  expect(String(t.sendText.mock.calls[0]?.[0])).not.toMatch(/freddy/i);
});

it('shows a native rejection in the call error and turns standby off', async () => {
  const t = await start({ reject: new Error('Speech recognition permission is off') });
  await t.toggle();
  expect(t.now().error).toContain('Speech recognition permission is off');
  expect(t.now().standby).toBe(false);
});
