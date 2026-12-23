import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDeepLinks, type DeepLinkDelivery } from './deep-link';

const bridge = vi.hoisted(() => ({
  queue: [] as unknown[],
  take: vi.fn(),
  listener: null as null | (() => void),
  tauri: true,
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => bridge.tauri, invoke: bridge.take }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (_name: string, handler: () => void) => { bridge.listener = handler; return () => { bridge.listener = null; }; } }));

const ID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const flushPromises = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

beforeEach(() => {
  bridge.tauri = true; bridge.listener = null;
  bridge.queue = [];
  bridge.take.mockReset().mockImplementation(async () => bridge.queue.splice(0));
});
afterEach(cleanup);

function setup(initial: { enabled?: boolean; ready: boolean }) {
  const onThread = vi.fn(), onRejected = vi.fn();
  const view = renderHook(props => useDeepLinks({ enabled: true, ...props, onThread, onRejected }), { initialProps: initial });
  return { onThread, onRejected, view };
}

it('cold start: a link queued natively before the UI existed is held until the UI is ready, then applied once', async () => {
  bridge.queue.push({ kind: 'thread', id: ID } satisfies DeepLinkDelivery);
  const { onThread, view } = setup({ ready: false });
  await flushPromises();
  expect(bridge.take).toHaveBeenCalledTimes(1);
  expect(onThread).not.toHaveBeenCalled();
  view.rerender({ ready: true });
  expect(onThread).toHaveBeenCalledExactlyOnceWith(ID);
  view.rerender({ ready: true });
  expect(onThread).toHaveBeenCalledTimes(1);
});

it('already running: the deep-link event drains the queue and applies immediately when ready', async () => {
  const { onThread, onRejected } = setup({ ready: true });
  await flushPromises();
  expect(onThread).not.toHaveBeenCalled();
  bridge.queue.push({ kind: 'thread', id: ID }, { kind: 'rejected', reason: 'wrong_host' });
  await act(async () => { bridge.listener?.(); });
  await flushPromises();
  expect(onThread).toHaveBeenCalledExactlyOnceWith(ID);
  expect(onRejected).toHaveBeenCalledExactlyOnceWith('wrong_host');
});

it('applies several queued links in arrival order', async () => {
  const other = '00000000-0000-4000-8000-000000000000';
  bridge.queue.push({ kind: 'thread', id: ID }, { kind: 'thread', id: other });
  const { onThread, view } = setup({ ready: false });
  await flushPromises();
  view.rerender({ ready: true });
  expect(onThread.mock.calls.map(c => c[0])).toEqual([ID, other]);
});

it('does nothing in a window that must not navigate or outside Tauri', async () => {
  bridge.queue.push({ kind: 'thread', id: ID });
  const off = setup({ enabled: false, ready: true });
  await flushPromises();
  expect(bridge.take).not.toHaveBeenCalled();
  off.view.unmount();
  bridge.tauri = false;
  setup({ ready: true });
  await flushPromises();
  expect(bridge.take).not.toHaveBeenCalled();
});

it('a failing drain is reported to the user, not swallowed', async () => {
  bridge.take.mockRejectedValue(new Error('boom'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { onRejected } = setup({ ready: true });
  await flushPromises();
  expect(onRejected).toHaveBeenCalledWith('take_failed');
  expect(error).toHaveBeenCalled();
  error.mockRestore();
});

it('board links reach onBoard once, in order with threads, after ready', async () => {
  bridge.queue.push({ kind: 'board', id: 'board_0123456789ab' }, { kind: 'thread', id: ID });
  const onThread = vi.fn(), onRejected = vi.fn(), onBoard = vi.fn();
  const view = renderHook(props => useDeepLinks({ enabled: true, ...props, onThread, onBoard, onRejected }), { initialProps: { ready: false } });
  await flushPromises();
  expect(onBoard).not.toHaveBeenCalled();
  view.rerender({ ready: true });
  expect(onBoard).toHaveBeenCalledExactlyOnceWith('board_0123456789ab');
  expect(onThread).toHaveBeenCalledExactlyOnceWith(ID);
  expect(onRejected).not.toHaveBeenCalled();
});

it('a board link with no onBoard handler is refused loudly, never dropped', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  bridge.queue.push({ kind: 'board', id: 'board_0123456789ab' });
  const { onRejected } = setup({ ready: true });
  await flushPromises();
  expect(onRejected).toHaveBeenCalledExactlyOnceWith('board_unsupported');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('deep_link.board_unhandled'));
  warn.mockRestore();
});
