import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { firstChunkStart, useThreadHistory } from './use-thread-history';
import type { CompanionClient, CompanionThread } from './companion';

const message = (id: string) => ({ id, text: id, role: 'assistant' });
const thread = (messages = [message('m100'), message('m101')]): CompanionThread => ({ id: 't', messages, historyBefore: 'm100', project: 'p', title: 't', status: 'done', updated: 1, canReply: true, queued: 0, error: null });

describe('two-commit prepend', () => {
  it('lands the half nearest the viewport first, and a single row in one go', () => {
    expect(firstChunkStart(40)).toBe(20);
    expect(firstChunkStart(5)).toBe(2);
    expect(firstChunkStart(1)).toBe(0);
    expect(firstChunkStart(0)).toBe(0);
  });
  it('re-anchors the viewport after each of the two commits and ends with the full ordered window', async () => {
    const view = { current: Object.assign(document.createElement('div'), { scrollTop: 10 }) };
    let height = 200; const tops: number[] = [];
    Object.defineProperty(view.current, 'scrollHeight', { get: () => height });
    const page = Array.from({ length: 40 }, (_, i) => message(`m${i}`));
    const client = { history: vi.fn(async () => ({ messages: page, before: null })) } as unknown as CompanionClient;
    const task = thread();
    const seen: number[] = [];
    const { result } = renderHook(() => { const h = useThreadHistory(task, client, view); seen.push(h.messages.length); return h; });
    const original = view.current.scrollTop;
    Object.defineProperty(view.current, 'scrollTop', { get: () => original, set: v => { tops.push(v); }, configurable: true });
    act(() => { void result.current.loadOlder(); });
    height = 400;
    await waitFor(() => expect(result.current.hasOlder).toBe(false), { timeout: 3000 });
    expect(tops).toHaveLength(2);
    expect(seen.some(n => n === 22)).toBe(true); // the first commit carried only the newer half (20 of 40 rows + the 2 held)
    expect(result.current.messages.map(m => m.id)).toEqual([...page.map(m => m.id), 'm100', 'm101']);
  });
});
