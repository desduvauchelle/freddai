import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async (command: string, _args?: unknown): Promise<unknown> => command === 'companion_snapshot' ? { projects: [], threads: [] } : { registered: true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const native = vi.hoisted(() => ({ token: null as null | ((token: string, environment: 'sandbox' | 'production') => void), error: null as null | ((message: string) => void), register: vi.fn(async () => ({ granted: true })), reconcile: vi.fn(async (_pairs: string[]): Promise<{ state: string; detail?: string }> => ({ state: 'active' })) }));
vi.mock('./native-shell', () => ({
  probeNativeShell: async () => true, hasNativePush: () => true, registerForPush: native.register, reconcileCloudPush: native.reconcile,
  onPushToken: async (handler: typeof native.token) => { native.token = handler; return () => {}; },
  onPushTokenError: async (handler: typeof native.error) => { native.error = handler; return () => {}; },
}));
import { nativeCompanionClient, onPushProblem } from './native-client';

const pushCalls = () => invoke.mock.calls.filter(([command, args]) => command === 'companion_composer' && (args as { operation?: string }).operation === 'push_token');
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('registers after the first snapshot and sends a token to the Mac once per 24 h unless it changes', async () => {
  const signal = new AbortController().signal;
  await nativeCompanionClient.snapshot(signal);
  await nativeCompanionClient.snapshot(signal);
  await flush();
  expect(native.register).toHaveBeenCalledTimes(1);
  expect(native.token).toBeTypeOf('function');

  native.token!('abc123', 'sandbox');
  await flush();
  expect(pushCalls()).toEqual([['companion_composer', { operation: 'push_token', input: { platform: 'ios', token: 'abc123', environment: 'sandbox' } }]]);
  expect(JSON.parse(localStorage.getItem('freddai.push.sent')!)).toMatchObject({ token: 'abc123', environment: 'sandbox' });

  native.token!('abc123', 'sandbox');
  await flush();
  expect(pushCalls()).toHaveLength(1);

  native.token!('def456', 'sandbox');
  await flush();
  expect(pushCalls()).toHaveLength(2);

  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 3_600_000);
  native.token!('def456', 'sandbox');
  await flush();
  expect(pushCalls()).toHaveLength(3);
});

it('surfaces a rejected push_token op and native registration errors instead of swallowing them', async () => {
  const problems: string[] = [];
  const stop = onPushProblem(message => problems.push(message));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  invoke.mockImplementationOnce(async () => { throw 'Unknown companion operation: push_token'; });
  native.token!('feed01', 'production');
  await flush();
  native.error!('no valid aps-environment entitlement');
  stop();
  expect(problems).toEqual([
    "Phone notifications: couldn't register this phone with your Mac: Unknown companion operation: push_token",
    'Phone notifications: no valid aps-environment entitlement',
  ]);
  expect(error).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem('freddai.push.sent')).toBeNull();
});
