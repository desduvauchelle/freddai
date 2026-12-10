import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionSnapshot } from './companion';
import { selectRecentThreads } from '../recentThreads';
import { createThreadRecencyTracker } from '../thread-recency';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never; });
afterEach(() => { cleanup(); localStorage.clear(); });
// Threads the host did not load: no messages, messagesLoaded=false (the companion row carries no transcript).
const unloaded = (count: number): CompanionSnapshot => ({
  projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: false }],
  threads: Array.from({ length: count }, (_, i) => ({ id: `t${i}`, project: 'a', title: `Task ${String(i).padStart(2, '0')}`, status: 'done', updated: 100 + i, last_user_message_at: 100 + i, messages: [], messagesLoaded: false, canReply: false, queued: 0, error: null })),
});

it('Recent view lists threads whose transcripts are not loaded', async () => {
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn().mockResolvedValue(unloaded(1021)) }}/>);
  await screen.findByRole('combobox', { name: 'Thread view' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Thread view' }), { target: { value: 'recent' } });
  await waitFor(() => expect(screen.queryAllByRole('button', { name: /^Task \d\d/ })).toHaveLength(50));
  expect(screen.queryByText('No recent threads')).toBeNull();
});

it('selectRecentThreads and the recency tracker ignore transcripts entirely', () => {
  const rows = Array.from({ length: 3 }, (_, i) => ({ id: `s${i}`, updated: 10 + i, status: 'done', last_user_message_at: null as number | null, messages: [] as { id: string; role: string }[], summary: { message_count: 2 } }));
  expect(selectRecentThreads(rows).threads.map(t => t.id)).toEqual(['s2', 's1', 's0']);
  const tracked = createThreadRecencyTracker()(rows);
  expect(tracked.map(t => t.last_user_message_at)).toEqual([10, 11, 12]);
});
