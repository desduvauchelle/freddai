import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { mergeHistory, useThreadHistory } from './use-thread-history';
import type { CompanionClient, CompanionThread } from './companion';
const message = (id: string, text = id) => ({ id, text, role: 'assistant' });
const thread = (id = 't', messages = [message('60'), message('61')]): CompanionThread => ({ id, messages, historyBefore: '60', project: 'p', title: id, status: 'done', updated: 1, canReply: true, queued: 0, error: null });
const viewport = () => ({ current: Object.assign(document.createElement('div'), { scrollTop: 10 }) });
describe('paged companion history', () => {
  it('deduplicates overlapping pages and updates streaming entries', () => {
    expect(mergeHistory([message('a'), message('b')], [message('b', 'updated'), message('c')])).toEqual([message('a'), message('b', 'updated'), message('c')]);
  });
  it('keeps older pages across polls and anchors the viewport', async () => {
    const view = viewport(); let reads = 0;
    // The chunk commits synchronously: the first read captures the anchor (200), the read after the rows landed sees the taller content (300).
    Object.defineProperty(view.current, 'scrollHeight', { get: () => (reads++ === 0 ? 200 : 300) });
    const client = { history: vi.fn(async () => ({ messages: [message('59'), message('60')], before: null })) } as unknown as CompanionClient;
    const { result, rerender } = renderHook(({ task }) => useThreadHistory(task, client, view), { initialProps: { task: thread() } });
    await act(async () => { await result.current.loadOlder(); });
    expect(view.current.scrollTop).toBe(110);
    rerender({ task: thread('t', [message('60'), message('61', 'streaming'), message('62')]) });
    expect(result.current.messages.map(m => m.id)).toEqual(['59', '60', '61', '62']);
    expect(result.current.messages[2].text).toBe('streaming');
    expect(result.current.hasOlder).toBe(false);
  });
  it('discards a page completing after a thread switch', async () => {
    let resolve!: (value: { messages: ReturnType<typeof message>[]; before: null }) => void;
    const client = { history: vi.fn(() => new Promise(r => { resolve = r; })) } as unknown as CompanionClient;
    const view = viewport();
    const { result, rerender } = renderHook(({ task }) => useThreadHistory(task, client, view), { initialProps: { task: thread() } });
    act(() => { void result.current.loadOlder(); });
    rerender({ task: thread('other', [message('x')]) });
    await act(async () => { resolve({ messages: [message('old')], before: null }); });
    expect(result.current.messages).toEqual([message('x')]);
  });
  it('a page of the thread left meanwhile does not let the current thread ask twice', async () => {
    const release: (() => void)[] = [];
    const client = { history: vi.fn((id: string) => new Promise(r => { release.push(() => r({ messages: [message(`${id}-old`)], before: null })); })) } as unknown as CompanionClient;
    const view = viewport();
    const { result, rerender } = renderHook(({ task }) => useThreadHistory(task, client, view), { initialProps: { task: thread() } });
    act(() => { void result.current.loadOlder(); });
    rerender({ task: thread('other', [message('60')]) });
    act(() => { void result.current.loadOlder(); });
    await act(async () => { release[0](); });
    act(() => { void result.current.loadOlder(); });
    expect(client.history).toHaveBeenCalledTimes(2);
  });
  it('allows retry after failure and resets disjoint snapshots instead of hiding gaps', async () => {
    const client = { history: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ messages: [message('59')], before: null }) } as unknown as CompanionClient;
    const view = viewport();
    const { result, rerender } = renderHook(({ task }) => useThreadHistory(task, client, view), { initialProps: { task: thread() } });
    await act(async () => { await result.current.loadOlder(); });
    expect(result.current.error).toContain('offline');
    await act(async () => { await result.current.loadOlder(); });
    expect(result.current.error).toBe('');
    rerender({ task: { ...thread('t', [message('200')]), historyBefore: '200' } });
    await waitFor(() => expect(result.current.messages).toEqual([message('200')]));
    expect(result.current.hasOlder).toBe(true);
  });
});

// 2026-12-21 21:23, iPhone: Master Chief opened blank over "Load older messages": the newest 40 messages were all rows the chat hides and nothing paged back.
describe('filling the screen from older pages', () => {
  const hidden = (id: string) => ({ id, text: '{}', role: 'tool' });
  // Stored: 10 visible messages (0..9), then 250 hidden rows (10..259). The phone holds the newest 40; a page is 60, like the Mac's.
  const stored = Array.from({ length: 260 }, (_, i) => i < 10 ? message(String(i)) : hidden(String(i)));
  const page = (before: string) => { const end = stored.findIndex(m => m.id === before), start = Math.max(0, end - 60); return { messages: stored.slice(start, end), before: start > 0 ? stored[start].id : null }; };
  const open = () => ({ ...thread('chief', stored.slice(-40)), historyBefore: stored[220].id });
  /** A 700 px screen where only visible messages take room (100 px each). */
  const screenFor = (drawn: () => number, clientHeight = 700) => {
    const view = viewport();
    Object.defineProperty(view.current, 'clientHeight', { get: () => clientHeight });
    Object.defineProperty(view.current, 'scrollHeight', { get: () => Math.max(clientHeight, drawn() * 100) });
    return view;
  };
  const drawnIn = (result: { current: { messages: { role: string }[] } }) => () => result.current.messages.filter(m => m.role !== 'tool').length;

  it('pages back by itself until the latest visible messages are on screen, then stops, pinned to the latest', async () => {
    const client = { history: vi.fn(async (_id: string, before: string) => page(before)) } as unknown as CompanionClient;
    const holder: { current: { messages: { role: string }[] } } = { current: { messages: [] } };
    const view = screenFor(drawnIn(holder));
    const { result } = renderHook(({ task }) => { const h = useThreadHistory(task, client, view); holder.current = h; return h; }, { initialProps: { task: open() } });
    expect(result.current.loading).toBe(true); // the button reads "Loading older messages…" from the first frame, not an idle "Load older messages"
    await waitFor(() => expect(drawnIn(result)()).toBe(10));
    await waitFor(() => expect(result.current.loading).toBe(false));
    // 220 older messages in pages of 60: four pages, no more, although history could go on had there been any.
    expect(client.history).toHaveBeenCalledTimes(4);
    expect(result.current.messages.map(m => m.id)).toEqual(stored.map(m => m.id));
    expect(result.current.hasOlder).toBe(false);
    expect(view.current.scrollTop).toBe(view.current.scrollHeight - 700 + 10);
  });
  it('stops as soon as the screen is filled and leaves the rest to scrolling', async () => {
    const many = Array.from({ length: 400 }, (_, i) => i < 360 ? message(String(i)) : hidden(String(i)));
    const client = { history: vi.fn(async (_id: string, before: string) => { const end = many.findIndex(m => m.id === before), start = Math.max(0, end - 60); return { messages: many.slice(start, end), before: start > 0 ? many[start].id : null }; }) } as unknown as CompanionClient;
    const holder: { current: { messages: { role: string }[] } } = { current: { messages: [] } };
    const view = screenFor(drawnIn(holder));
    const { result } = renderHook(({ task }) => { const h = useThreadHistory(task, client, view); holder.current = h; return h; }, { initialProps: { task: { ...thread('chief', many.slice(-40)), historyBefore: many[360].id } } });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(client.history).toHaveBeenCalledTimes(1);
    expect(result.current.hasOlder).toBe(true);
    // Older history still pages on request.
    await act(async () => { await result.current.loadOlder(); });
    expect(client.history).toHaveBeenCalledTimes(2);
    expect(result.current.messages[0].id).toBe('240');
  });
  it('stops on a failed page and shows the error with a retry, instead of looping', async () => {
    const client = { history: vi.fn().mockRejectedValue(new Error('offline')) } as unknown as CompanionClient;
    const view = screenFor(() => 0);
    const { result } = renderHook(({ task }) => useThreadHistory(task, client, view), { initialProps: { task: open() } });
    await waitFor(() => expect(result.current.error).toContain('offline'));
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(client.history).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    expect(result.current.hasOlder).toBe(true);
  });
  it('holds back over a transcript the Mac has not confirmed, and starts once it is live', async () => {
    const client = { history: vi.fn(async (_id: string, before: string) => page(before)) } as unknown as CompanionClient;
    const view = screenFor(() => 0);
    const task = open();
    const { result, rerender } = renderHook(({ fill }) => useThreadHistory(task, client, view, undefined, { fill }), { initialProps: { fill: false } });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(client.history).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
    rerender({ fill: true });
    await waitFor(() => expect(client.history).toHaveBeenCalled());
  });
  it('gives up after its page budget when every older page is hidden too', async () => {
    let n = 0;
    const client = { history: vi.fn(async () => ({ messages: [hidden(`h${++n}`)], before: `h${n}` })) } as unknown as CompanionClient;
    const view = screenFor(() => 0);
    const { result } = renderHook(({ task }) => useThreadHistory(task, client, view), { initialProps: { task: open() } });
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(client.history).toHaveBeenCalledTimes(40);
    expect(result.current.hasOlder).toBe(true);
  });
});
