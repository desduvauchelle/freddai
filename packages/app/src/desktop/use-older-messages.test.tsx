// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useOlderMessages } from './use-older-messages';
import type { Message } from './types';

const msg = (n: number): Message => ({ id: `m${n}`, role: 'user', text: `t${n}` } as Message);
const viewport = { current: null };

describe('useOlderMessages', () => {
  it('shows only the host window until older messages are requested, then prepends them', async () => {
    const fetchPage = vi.fn(async () => ({ messages: [msg(1), msg(2)], before: null }));
    const { result } = renderHook(() => useOlderMessages({ id: 't', messages: [msg(3), msg(4)], historyBefore: 'm3' }, fetchPage, viewport));
    expect(result.current.messages.map(m => m.id)).toEqual(['m3', 'm4']);
    expect(result.current.hasOlder).toBe(true);
    await act(async () => { expect(await result.current.loadOlder()).toBe(true); });
    expect(fetchPage).toHaveBeenCalledWith('t', 'm3');
    expect(result.current.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(result.current.hasOlder).toBe(false);
  });

  it('keeps older pages when the newest window slides, and surfaces a failed page loudly', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchPage = vi.fn().mockResolvedValueOnce({ messages: [msg(1), msg(2)], before: 'm1' }).mockRejectedValueOnce(new Error('boom'));
    const { result, rerender } = renderHook(({ messages }) => useOlderMessages({ id: 't', messages, historyBefore: 'm3' }, fetchPage, viewport), { initialProps: { messages: [msg(3), msg(4)] } });
    await act(async () => { await result.current.loadOlder(); });
    rerender({ messages: [msg(3), msg(4), msg(5)] });
    expect(result.current.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    await act(async () => { expect(await result.current.loadOlder()).toBe(false); });
    await waitFor(() => expect(result.current.error).toBe('boom'));
    expect(result.current.hasOlder).toBe(true);
    expect(error).toHaveBeenCalled();
  });

  it('has nothing older for a thread the host sent whole', () => {
    const { result } = renderHook(() => useOlderMessages({ id: 't', messages: [msg(1)], historyBefore: null }, vi.fn(), viewport));
    expect(result.current.hasOlder).toBe(false);
  });
});

it('keeps conversation between paged reports and a sliding tool-only tail, including streaming and reload', async () => {
  const rows = [msg(11032), msg(12525), msg(12526), msg(12527), msg(12538),
    ...Array.from({ length: 80 }, (_, i) => ({ ...msg(12539+i), role: 'tool' as const }))];
  const page = vi.fn(async (_: string, before: string) => ({ messages: rows.slice(0, rows.findIndex(m => m.id === before)), before: null }));
  const mount = (messages: Message[]) => renderHook(({ messages }) => useOlderMessages({
    id: 'chief', messages, historyBefore: messages[0].id,
  }, page, viewport), { initialProps: { messages } });
  const live = mount(rows.slice(1,41));
  await act(async () => { await live.result.current.loadOlder(); });
  for (let i = 42; i <= rows.length; i += 1) live.rerender({ messages: rows.slice(i-40,i) });
  expect(live.result.current.messages.filter(m => m.role !== 'tool')).toEqual(rows.slice(0,5));
  const tail = [...rows.slice(-38), msg(12619), msg(12620)];
  live.rerender({ messages: tail });
  tail[39] = { ...tail[39], text: 'finished' };
  live.rerender({ messages: [...tail] });
  const reload = mount(tail);
  await act(async () => { await reload.result.current.loadOlder(); });
  expect(live.result.current.messages).toEqual([...rows, ...tail.slice(-2)]);
  expect(reload.result.current.messages).toEqual(live.result.current.messages);
});

it('rejects a late page after a non-overlapping refresh and reloads from the new cursor', async () => {
  let release!: () => void;
  const page = vi.fn(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { messages: [msg(1)], before: null };
  });
  const { result, rerender } = renderHook(({ n }) => useOlderMessages({ id: 't', messages: [msg(n)], historyBefore: 'm'+n }, page, viewport), { initialProps: { n: 2 } });
  let pending!: Promise<boolean>;
  act(() => { pending = result.current.loadOlder(); });
  rerender({ n: 90 });
  await act(async () => { release(); expect(await pending).toBe(false); });
  expect(result.current.messages).toEqual([msg(90)]);
  expect(result.current.hasOlder).toBe(true);
});

it('prepends history arriving during two reports and a live question without losing the old tail', async () => {
  let release!: () => void;
  const fetchPage = async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { messages: [msg(1)], before: null };
  };
  const report = (n: number): Message => ({ ...msg(n), role: 'assistant', text: 'Report ' + n });
  const { result, rerender } = renderHook(({ messages }) => useOlderMessages({
    id: 'chief', messages, historyBefore: messages[0].id,
  }, fetchPage, viewport), { initialProps: { messages: [msg(2), report(3)] } });
  let pending!: Promise<boolean>;
  act(() => { pending = result.current.loadOlder(); });
  rerender({ messages: [report(3), report(4)] });
  rerender({ messages: [report(4), msg(5)] });
  await act(async () => { release(); expect(await pending).toBe(true); });
  expect(result.current.messages).toEqual([msg(1), msg(2), report(3), report(4), msg(5)]);
});
