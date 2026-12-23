import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache';
import { createTestHost, msg, row } from './test-companion-host';
import { readOutbox } from './outbox';
import { MobileApp } from './MobileApp';

let send: (prompt: string) => Promise<void>;
vi.mock('./CompanionCall', () => ({
  CALL_CONTROL_EVENT: 'fixture-control', CALL_ATTACHMENT_EVENT: 'fixture-attachment',
  CompanionCall: (props: { sendText: typeof send }) => { send = props.sendText; return null; },
}));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => null }));
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function open() {
  localStorage.clear();
  const host = createTestHost([row('a', 'Alpha thread', [msg('a1', 'alpha first')])]);
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await userEvent.click((await screen.findAllByRole('button', { name: /Alpha thread/ }))[0]);
  await screen.findByText('alpha first');
  return host.client;
}

it('saves a voice reply before transport, preserving the target and steer option', async () => {
  for (let pair = 0; pair < (process.env.VOICE_OUTBOX_REPLAY ? 12 : 1); pair++) {
    const client = await open();
    let start = 0, elapsed = -1, saved = false;
    const reply = vi.spyOn(client, 'reply').mockImplementation(async input => {
      elapsed = performance.now() - start;
      saved = readOutbox().some(item => item.id === input.requestId && item.prompt === input.prompt);
    });
    for (const pass of ['cold', 'warm']) {
      const prompt = pass + ' <voice-call>fixture</voice-call>';
      reply.mockClear();
      await act(async () => {
        start = performance.now();
        await send(prompt);
        expect(reply).toHaveBeenCalledTimes(1);
      });
      if (process.env.VOICE_OUTBOX_REPLAY) console.log('voice_replay', pair, pass, elapsed);
      expect(saved).toBe(true);
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'a', prompt, options: expect.objectContaining({ steer: true }) }));
    }
    cleanup();
  }
}, 30000);

it('holds an interruption behind the outstanding request and sends it exactly once on ack', async () => {
  const client = await open();
  let acknowledge!: () => void;
  const reply = vi.spyOn(client, 'reply').mockImplementationOnce(() => new Promise<void>(resolve => { acknowledge = resolve; })).mockResolvedValue(undefined);
  const first = 'question <voice-call>fixture</voice-call>';
  const next = 'correction <voice-call>fixture</voice-call>';
  await act(async () => { await send(first); await send(next); });
  expect(reply).toHaveBeenCalledTimes(1);
  expect(readOutbox().map(m => m.prompt)).toEqual([first, next]);
  await act(async () => { acknowledge(); });
  expect(reply.mock.calls.map(([m]) => m.prompt)).toEqual([first, next]);
  expect(reply.mock.calls[1][0].options?.steer).toBe(true);
  expect(readOutbox()).toEqual([]);
});

it('does not jump a blocked predecessor or lose it on a rejected send', async () => {
  const client = await open();
  const reply = vi.spyOn(client, 'reply').mockRejectedValue(new Error('invalid request'));
  await act(async () => { await send('first'); });
  await act(async () => { await send('second'); });
  expect(reply).toHaveBeenCalledTimes(1);
  expect(readOutbox().map(m => m.prompt)).toEqual(['first', 'second']);
  expect(readOutbox()[0].blocked).toBe(true);
});
