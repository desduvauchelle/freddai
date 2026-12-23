import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn(async (command: string, _args?: unknown): Promise<unknown> => command === 'companion_snapshot' ? { projects: [], threads: [] } : { registered: true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const native = vi.hoisted(() => ({ reconcile: vi.fn(async (_pairs: string[]): Promise<{ state: string; detail?: string }> => ({ state: 'active' })) }));
vi.mock('./native-shell', () => ({
  probeNativeShell: async () => true, hasNativePush: () => true, registerForPush: async () => ({ granted: true }),
  onPushToken: async () => () => {}, onPushTokenError: async () => () => {}, reconcileCloudPush: native.reconcile,
}));
import { forgetCloudPush, startCloudPush } from './cloud-push';
import { nativeCompanionClient, onPushProblem } from './native-client';

const cloudCalls = () => invoke.mock.calls.filter(([command, args]) => command === 'companion_composer' && (args as { operation?: string }).operation === 'cloud_push').map(([, args]) => (args as { input: unknown }).input);
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
let problems: string[] = [], stop = () => {};

beforeEach(() => {
  localStorage.clear(); invoke.mockClear(); native.reconcile.mockReset(); native.reconcile.mockResolvedValue({ state: 'active' });
  problems = []; stop = onPushProblem(m => problems.push(m));
  vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { stop(); vi.restoreAllMocks(); });
// startPush runs once per module load, so tests drive the same entry point the snapshot uses.
const run = (permissionAlreadyReported = false) => startCloudPush({ send: input => (nativeCompanionClient.scheduleCommand as (op: string, input: unknown) => Promise<unknown>)('cloud_push', input), report: m => problems.push(m), permissionAlreadyReported });

it('persists a 32-hex pair, reconciles it, and sends cloud_push once', async () => {
  await run();
  const pair = localStorage.getItem('freddai.cloudpush.pair')!;
  expect(pair).toMatch(/^[0-9a-f]{32}$/);
  expect(native.reconcile).toHaveBeenCalledWith([pair]);
  expect(cloudCalls()).toEqual([{ pair, state: 'active' }]);
  await run();
  expect(cloudCalls()).toHaveLength(1);
  expect(localStorage.getItem('freddai.cloudpush.pair')).toBe(pair);
  expect(problems).toEqual([]);
});

it('re-sends when the state changes (pair null when not active) and after 24 h', async () => {
  await run();
  native.reconcile.mockResolvedValue({ state: 'iCloudUnavailable', detail: 'noAccount' });
  await run();
  expect(cloudCalls()).toEqual([{ pair: expect.any(String), state: 'active' }, { pair: null, state: 'iCloudUnavailable', detail: 'noAccount' }]);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 3_600_000);
  await run();
  expect(cloudCalls()).toHaveLength(3);
});

it('surfaces denied permission and iCloud unavailable, but not cloudKitNotEnabled', async () => {
  native.reconcile.mockResolvedValue({ state: 'permissionDenied' });
  await run();
  native.reconcile.mockResolvedValue({ state: 'iCloudUnavailable' });
  await run();
  expect(problems).toEqual(['Notifications are off for Freddai', 'iCloud is off on this iPhone — sign in to iCloud to get Mac notifications']);
  problems.length = 0;
  native.reconcile.mockResolvedValue({ state: 'cloudKitNotEnabled', detail: 'not signed' });
  await run();
  expect(problems).toEqual([]);
  expect(console.info).toHaveBeenCalledWith('cloudpush.state', expect.objectContaining({ state: 'cloudKitNotEnabled' }));
  expect(cloudCalls().at(-1)).toEqual({ pair: null, state: 'cloudKitNotEnabled', detail: 'not signed' });
});

it('does not repeat the denied-permission message the APNs registration already showed', async () => {
  native.reconcile.mockResolvedValue({ state: 'permissionDenied' });
  await run(true);
  expect(problems).toEqual([]);
});

it('keeps long CloudKit errors local without losing the failure state on the Mac', async () => {
  const detail = '[list:CKErrorDomain:10:2007] Invalid bundle ID for container ' + 'x'.repeat(201);
  native.reconcile.mockResolvedValue({ state: 'failed', detail });
  await run();
  expect(problems).toEqual(['Mac notifications via iCloud failed: ' + detail]);
  expect(cloudCalls()).toEqual([{ pair: null, state: 'failed' }]);
  expect(console.info).toHaveBeenCalledWith('cloudpush.state', expect.objectContaining({
    code: '[list:CKErrorDomain:10:2007]', reason: 'bundleContainerMismatch',
  }));
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('x'.repeat(201));
});

it('reports a native failure loudly', async () => {
  native.reconcile.mockRejectedValue(new Error('boom'));
  await run();
  expect(problems).toEqual(['Mac notifications via iCloud failed: boom']);
});

it('unpairing reconciles with no pairs and clears the pair id', async () => {
  await run();
  native.reconcile.mockClear();
  await forgetCloudPush();
  expect(native.reconcile).toHaveBeenCalledWith([]);
  expect(localStorage.getItem('freddai.cloudpush.pair')).toBeNull();
  await run();
  expect(native.reconcile.mock.calls.at(-1)![0]).toHaveLength(1);
});

it('the first snapshot triggers reconcile and cloud_push through the real client', async () => {
  await nativeCompanionClient.snapshot(new AbortController().signal);
  await flush(); await flush();
  expect(native.reconcile).toHaveBeenCalledTimes(1);
  expect(cloudCalls()).toHaveLength(1);
});
