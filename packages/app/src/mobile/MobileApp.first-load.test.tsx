import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionSnapshot } from './companion';
import { clearSnapshotCache, writeSnapshotCache } from './snapshot-cache';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia; });
afterEach(() => { cleanup(); clearSnapshotCache(); localStorage.clear(); vi.restoreAllMocks(); });
const snap: CompanionSnapshot = { projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: true }], threads: [{ id: 't1', project: 'a', title: 'Fix login', status: 'done', updated: 5, canReply: true, queued: 0, error: null, messages: [] }] };
const pending = () => new Promise<CompanionSnapshot>(() => {});

it('no cache: the connecting screen shows until the Mac answers', async () => {
  render(<MobileApp desktop client={{ ...disconnectedClient, snapshot: pending }} />);
  expect(await screen.findByText('Connecting to your Mac…')).toBeTruthy();
  expect(screen.queryByText('Syncing…')).toBeNull();
});

it('cache: no connecting screen, the avatar shows syncing while the live snapshot is pending', async () => {
  writeSnapshotCache(snap);
  render(<MobileApp desktop client={{ ...disconnectedClient, snapshot: pending }} />);
  expect(await screen.findByText('Syncing…')).toBeTruthy();
  expect(screen.queryByText('Connecting to your Mac…')).toBeNull();
});

it('cache + failed first snapshot: stale event logged, banner shown, never silently healthy', async () => {
  writeSnapshotCache(snap);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<MobileApp desktop client={{ ...disconnectedClient, snapshot: () => Promise.reject(new Error('HTTP 401 unauthorized pairing revoked')) }} />);
  expect(await screen.findByText(/Showing saved data/)).toBeTruthy();
  await waitFor(() => expect(warn.mock.calls.some(c => String(c[1]).includes('companion.cache_stale'))).toBe(true));
  expect(screen.queryByText('Connecting to your Mac…')).toBeNull();
});

it('loaded, then a failed poll: still no connecting screen', async () => {
  let n = 0;
  const snapshot = vi.fn(async () => { if (n++ === 0) return snap; throw new Error('network down'); });
  render(<MobileApp desktop client={{ ...disconnectedClient, snapshot }} />);
  await waitFor(() => expect(snapshot).toHaveBeenCalled());
  await waitFor(() => expect(snapshot.mock.calls.length).toBeGreaterThan(1), { timeout: 4000 });
  expect(screen.queryByText('Connecting to your Mac…')).toBeNull();
});
