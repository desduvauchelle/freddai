import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionSnapshot } from './companion';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never; });
afterEach(() => { cleanup(); localStorage.clear(); });

const thread = (id: string, status: string) => ({ id, project: 'a', title: `Task ${id}`, pinned: false, status, updated: 1, messages: [], canReply: false, queued: 0, error: null });
const snapshot = (statuses: Record<string, string>): CompanionSnapshot => ({
  projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: false }],
  threads: Object.entries(statuses).map(([id, status]) => thread(id, status)),
} as unknown as CompanionSnapshot);
const rowFor = (title: string) => screen.getAllByRole('button').find(b => b.classList.contains('companion-row') && b.textContent?.includes(title));

it('sweeps a mobile list row and shows a done badge when its thread goes running -> done, not on first load', async () => {
  let current = snapshot({ a: 'running', b: 'done' });
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn(async () => structuredClone(current)) }} />);
  await waitFor(() => expect(rowFor('Task a')).toBeTruthy());
  // Already-done thread on the very first snapshot never pings.
  expect(rowFor('Task b')!.classList.contains('companion-row-celebrate')).toBe(false);
  expect(rowFor('Task a')!.classList.contains('companion-row-celebrate')).toBe(false);
  current = snapshot({ a: 'done', b: 'done' });
  await waitFor(() => expect(rowFor('Task a')!.classList.contains('companion-row-celebrate')).toBe(true), { timeout: 5000 });
  const row = rowFor('Task a')!;
  expect(row.querySelector('.state-dot-celebrate')).toBeTruthy();
  expect(row.querySelector('.companion-done-badge')?.textContent).toContain('done');
  expect(rowFor('Task b')!.querySelector('.companion-done-badge')).toBeNull();
}, 10000);
