import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { isNativeShell, probeNativeShell } from './native-shell';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionClient } from './companion';

afterEach(cleanup);

beforeAll(() => {
  window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never;
});

it('is not a native shell outside the Tauri iOS build', async () => {
  expect(isNativeShell()).toBe(false);
  expect(await probeNativeShell()).toBe(false);
  expect(isNativeShell()).toBe(false);
});

it('keeps the web header and composer in a conversation when the native shell is unavailable', async () => {
  const client: CompanionClient = {
    ...disconnectedClient,
    async snapshot() {
      return {
        projects: [{ id: 'p', name: 'Project', canStart: true } as never],
        threads: [{ id: 't', project: 'p', title: 'Hello thread', status: 'done', updated: 1, messages: [], canReply: true, queued: 0, error: null }],
      };
    },
  };
  render(<MobileApp client={client} />);
  fireEvent.click((await screen.findAllByRole('button', { name: /Hello thread/ }))[0]);
  expect(await screen.findByRole('textbox', { name: 'Reply' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thread actions' })).toBeTruthy();
});

it('shows Stopping… immediately, ignores repeat taps, and clears once the thread is interrupted', async () => {
  let status = 'running';
  let release!: () => void;
  const action = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const client: CompanionClient = {
    ...disconnectedClient,
    action: action as never,
    async snapshot() {
      return {
        projects: [{ id: 'p', name: 'Project', canStart: true } as never],
        threads: [{ id: 't', project: 'p', title: 'Busy thread', status, updated: 1, messages: [], canReply: true, queued: 0, error: null }],
      };
    },
  };
  render(<MobileApp client={client} />);
  fireEvent.click((await screen.findAllByRole('button', { name: /Busy thread/ }))[0]);
  const stop = (await screen.findAllByRole('button', { name: /Stop current turn/ }))[0];
  fireEvent.click(stop);
  const busy = await screen.findAllByRole('button', { name: 'Stopping…' });
  expect(busy.length).toBeGreaterThan(0);
  expect(busy.every(b => b.getAttribute('aria-busy') === 'true' && (b as HTMLButtonElement).disabled)).toBe(true);
  for (const b of busy) fireEvent.click(b);
  expect(action).toHaveBeenCalledTimes(1);
  status = 'interrupted';
  release();
  await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Stopping…' })).toHaveLength(0), { timeout: 5000 });
  expect(screen.queryAllByRole('button', { name: /Stop current turn/ })).toHaveLength(0);
});

it('unpins while a stop request is still pending without waiting for that request', async () => {
  let release!: () => void;
  let pinned = true;
  const action = vi.fn(({ action }: { action: string }) => {
    if (action === 'stop') return new Promise<void>(resolve => { release = resolve; });
    pinned = action === 'pin';
    return Promise.resolve();
  });
  render(<MobileApp client={{ ...disconnectedClient, action: action as never, snapshot: async () => ({
    projects: [{ id: 'p', name: 'Project', canStart: false }],
    threads: [{ id: 't', project: 'p', title: 'Pin while stopping', status: 'running', pinned, updated: 1, messages: [], canReply: true, queued: 0, error: null }],
  }) }} />);
  fireEvent.click((await screen.findAllByRole('button', { name: /Pin while stopping/ }))[0]);
  fireEvent.click((await screen.findAllByRole('button', { name: /Stop current turn/ }))[0]);
  await waitFor(() => expect(action).toHaveBeenCalledWith({ thread: 't', action: 'stop' }));
  const pin = screen.getByRole('button', { name: 'Unpin thread' }) as HTMLButtonElement;
  expect(pin.disabled).toBe(false);
  fireEvent.click(pin);
  await waitFor(() => expect(action).toHaveBeenCalledWith({ thread: 't', action: 'unpin' }));
  expect(pinned).toBe(false);
  release();
});
