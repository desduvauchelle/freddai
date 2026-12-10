import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));
import { nativeCompanionClient } from './native-client';
import { withIpcTimeout } from './js-trace';

const BRIDGE = /bridge to the native layer did not answer/;
beforeEach(() => { vi.useFakeTimers(); invoke.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('rejects a snapshot that never answers after 30s with the bridge message and a req.timeout trace', async () => {
  invoke.mockReturnValue(new Promise(() => {}));
  const outcome = nativeCompanionClient.snapshot(new AbortController().signal).then(() => 'ok', (e: Error) => e);
  await vi.advanceTimersByTimeAsync(29_999);
  let settled = false; void outcome.then(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const error = await outcome as Error;
  expect(error.message).toMatch(BRIDGE);
  expect(error.message).toContain('snapshot within 30s');
  expect(console.info).toHaveBeenCalledWith('[jstrace]', expect.stringContaining('req.timeout op=snapshot ms=30000'));
  expect(console.error).toHaveBeenCalledWith('[ipc] timeout', 'snapshot', 30_000);
});

it('rejects a composer op that never answers after 30s, and upload 60s', async () => {
  invoke.mockReturnValue(new Promise(() => {}));
  const models = nativeCompanionClient.models!({} as never).then(() => 'ok', (e: Error) => e);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(((await models) as Error).message).toMatch(BRIDGE);
  const voice = nativeCompanionClient.speechConnection!('x', {}).then(() => 'ok', (e: Error) => e);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(((await voice) as Error).message).toContain('voice_connection within 30s');
  invoke.mockReturnValue(new Promise(() => {}));
  const upload = nativeCompanionClient.transcribeAudio!(new Blob([new Uint8Array(4)], { type: 'audio/wav' })).then(() => 'ok', (e: Error) => e);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(((await upload) as Error).message).toContain('upload within 60s');
});

it('does not touch a resolving op and clears its timer', async () => {
  invoke.mockResolvedValue({ projects: [], threads: [] });
  await expect(nativeCompanionClient.snapshot(new AbortController().signal)).resolves.toEqual({ projects: [], threads: [] });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(console.error).not.toHaveBeenCalledWith('[ipc] timeout', expect.anything(), expect.anything());
});

it('passes through rejections from the underlying call', async () => {
  await expect(withIpcTimeout('op', 1000, Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  expect(vi.getTimerCount()).toBe(0);
});
