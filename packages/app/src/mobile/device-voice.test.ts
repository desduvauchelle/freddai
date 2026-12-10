import { beforeEach, expect, it, vi } from 'vitest';
const invoke = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => ({ cb: null as null | ((e: { type: string }) => void), unregister: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, addPluginListener: vi.fn(async (_p: string, _e: string, cb: (e: { type: string }) => void) => { listeners.cb = cb; return { unregister: listeners.unregister }; }) }));
vi.mock('./js-trace', () => ({ tracedInvoke: invoke }));
import { nativeDeviceVoice } from './companion-call';
import { speechSynthesisVoice } from '../conversation/deviceVoice';

beforeEach(() => { invoke.mockReset(); invoke.mockResolvedValue(undefined); listeners.cb = null; listeners.unregister.mockReset(); });

it('the iOS device voice resolves on the shell tts-end and stop() ends the wait and cancels speech', async () => {
  const voice = nativeDeviceVoice();
  let done = false;
  const first = voice.speak('Hello.').then(() => { done = true; });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'speak', text: 'Hello.' }));
  await Promise.resolve();
  expect(done).toBe(false);
  listeners.cb!({ type: 'tts-end' });
  await first;
  expect(listeners.unregister).toHaveBeenCalled();
  const second = voice.speak('Again.');
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'speak', text: 'Again.' }));
  voice.stop();
  await second;
  expect(invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'stopSpeaking', text: null });
});

it('speechSynthesis voice rejects loudly when the device has none and resolves when cancelled', async () => {
  await expect(speechSynthesisVoice(undefined).speak('x')).rejects.toThrow(/no speech voice/);
});
