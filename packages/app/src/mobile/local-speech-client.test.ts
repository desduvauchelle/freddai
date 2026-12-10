import { beforeEach, expect, it, vi } from 'vitest';
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));
import { nativeCompanionClient } from './native-client';
import { createFixtureClient } from './fixture-client';

beforeEach(() => { vi.useFakeTimers(); invoke.mockReset(); });

it('sends local_speech through the companion composer with a 90 s timeout (cold model load)', async () => {
  invoke.mockReturnValue(new Promise(() => {}));
  const outcome = nativeCompanionClient.localSpeech!('synthesize', { text: 'Hello.' }).then(() => 'ok', (e: Error) => e);
  expect(invoke).toHaveBeenCalledWith('companion_composer', { operation: 'local_speech', input: { operation: 'synthesize', text: 'Hello.' } });
  await vi.advanceTimersByTimeAsync(89_999);
  let settled = false; void outcome.then(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(((await outcome) as Error).message).toMatch(/local_speech/);
  vi.useRealTimers();
});

it('the fixture client reports local voice as not set up, so calls fall back to the device voice visibly', async () => {
  const client = createFixtureClient();
  await expect(client.localSpeech!('status')).resolves.toEqual({ available: false, reason: 'not_set_up', voice: null });
  await expect(client.localSpeech!('synthesize', { text: 'Hi.' })).rejects.toThrow(/local_voice:not_set_up/);
  await expect(client.localSpeech!('warm')).resolves.toEqual({});
});
