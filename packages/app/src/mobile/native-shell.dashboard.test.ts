import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, addPluginListener: vi.fn() }));

beforeEach(() => { vi.resetModules(); invoke.mockReset(); Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true }); });
afterEach(() => { delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__; });

const model = (n: number) => ({ n }) as never;
async function shell() {
  invoke.mockImplementation(async (cmd: string) => cmd.endsWith('|ping') ? { installed: true } : undefined);
  const mod = await import('./native-shell');
  await mod.probeNativeShell();
  invoke.mockClear();
  return mod;
}
const sends = () => invoke.mock.calls.filter(c => String(c[0]).endsWith('set_dashboard')).map(c => (c[1] as { model: { n: number } }).model.n);

it('does not send a dashboard model the shell already holds', async () => {
  const { setDashboard } = await shell();
  await setDashboard(model(1)); await setDashboard(model(1));
  expect(sends()).toEqual([1]);
  await setDashboard(model(2));
  expect(sends()).toEqual([1, 2]);
});
it('while a send is in flight only the newest model behind it goes out', async () => {
  const { setDashboard } = await shell();
  let release!: () => void;
  invoke.mockImplementationOnce(() => new Promise<void>(r => { release = r; }));
  const first = setDashboard(model(1));
  const burst = [setDashboard(model(2)), setDashboard(model(3)), setDashboard(model(4))];
  release();
  await Promise.all([first, ...burst]);
  expect(sends()).toEqual([1, 4]);
});
it('a failed send rejects loudly and the same model is sent again next time', async () => {
  const { setDashboard } = await shell();
  invoke.mockRejectedValueOnce(new Error('native down'));
  await expect(setDashboard(model(1))).rejects.toThrow('native down');
  await setDashboard(model(1));
  expect(sends()).toEqual([1, 1]);
});
