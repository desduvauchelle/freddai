import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache';
import { currentViewScope } from './companion-cache';
import { createTestHost, msg, row } from './test-companion-host';
import { resetNavTimingForTests, navTimingEvents } from '../diagnostics/nav-timing';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
import { MobileApp } from './MobileApp';

beforeAll(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); resetNavTimingForTests(); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const threads = () => [row('a', 'Alpha thread', [msg('a1', 'alpha first'), msg('a2', 'alpha second')]), row('b', 'Beta thread', [msg('b1', 'beta first')]), row('e', 'Empty thread', [])];
const openThread = async (title: RegExp) => userEvent.click((await screen.findAllByRole('button', { name: title }))[0]);
const back = async () => userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));

it('(i) re-opening a thread left seconds ago shows its messages at once, with one fetch in flight and none aborted', async () => {
  const host = createTestHost(threads());
  const invoke = createMemoryViewCacheInvoke();
  render(<MobileApp client={host.client} viewCacheInvoke={invoke} />);
  await openThread(/Alpha thread/);
  await screen.findByText('alpha second');
  await back();
  await openThread(/Beta thread/);
  await screen.findByText('beta first');
  await back();
  host.setSilent(true);
  await openThread(/Alpha thread/);
  // No await between the click and the assertion on the content: it is already there (held by the engine), while the network is silent.
  expect(screen.getByText('alpha second')).toBeTruthy();
  expect(screen.queryByText('Loading conversation…')).toBeNull();
  await act(async () => { await new Promise(r => setTimeout(r, 1300)); });
  expect(host.maxInFlight).toBe(1);
  expect(host.aborted).toBe(0);
  const open = host.calls.at(-1)!.args;
  expect(open.openThreads).toEqual(['a']);
  expect(open.loadedThreads).toContain('a');
  expect(screen.getByText('alpha second')).toBeTruthy();
});

it('(ii) a message that arrived while the thread was closed appears once', async () => {
  const host = createTestHost(threads());
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await openThread(/Alpha thread/);
  await screen.findByText('alpha second');
  await back();
  host.update('a', t => ({ ...t, messages: [...t.messages, msg('a3', 'arrived while away')] }));
  await new Promise(r => setTimeout(r, 1300));
  await openThread(/Alpha thread/);
  await screen.findByText('arrived while away');
  await waitFor(() => expect(screen.getAllByText('arrived while away')).toHaveLength(1));
  expect(screen.getAllByText('alpha first')).toHaveLength(1);
  expect(screen.getAllByText('alpha second')).toHaveLength(1);
});

it('(iii) relaunch with a silent Mac: the last thread comes from disk with an Updating status; the Mac answering replaces it with no duplicates', async () => {
  const invoke = createMemoryViewCacheInvoke();
  const first = createTestHost(threads());
  const run = render(<MobileApp client={first.client} viewCacheInvoke={invoke} />);
  await openThread(/Alpha thread/);
  await screen.findByText('alpha second');
  run.unmount(); // flushes the pending cache writes
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  expect([...invoke.state.scopes.get(currentViewScope())!.keys()].sort()).toEqual(expect.arrayContaining(['list', 'thread:a', 'ui:nav']));

  resetNavTimingForTests();
  const second = createTestHost(threads());
  second.setSilent(true);
  render(<MobileApp client={second.client} viewCacheInvoke={invoke} />);
  await screen.findByText('alpha second');
  expect(screen.getByText('Updating…')).toBeTruthy();
  expect(second.calls.at(-1)!.args).toMatchObject({ revision: 0, loadedThreads: [] });
  expect(navTimingEvents().find(e => e.ev === 'nav_timing' && e.surface === 'mobile.boot' && e.state === 'content')).toMatchObject({ source: 'disk' });
  expect(navTimingEvents().find(e => e.ev === 'launch_cache.read')).toMatchObject({ hit: true });
  // The Mac answers: the disk copy is replaced wholesale.
  second.update('a', t => ({ ...t, messages: [msg('a1', 'alpha first'), msg('a2', 'alpha second'), msg('a3', 'only on the Mac')] }));
  second.setSilent(false);
  await screen.findByText('only on the Mac', undefined, { timeout: 4000 });
  expect(screen.getAllByText('alpha second')).toHaveLength(1);
  expect(screen.queryByText('Updating…')).toBeNull();
});

it('(iv) the Mac rejecting keeps the content and says so; a never-loaded thread shows the error with Retry', async () => {
  const host = createTestHost(threads());
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await openThread(/Alpha thread/);
  await screen.findByText('alpha second');
  host.setReject('HTTP 401 unauthorized: device revoked');
  expect(await screen.findByText('Showing the last loaded messages', undefined, { timeout: 5000 })).toBeTruthy();
  expect(screen.getByText('alpha second')).toBeTruthy();
  expect(screen.getByText("Can't reach your Mac")).toBeTruthy();
  await back();
  await openThread(/Beta thread/);
  expect(await screen.findByText('Couldn’t load this conversation', undefined, { timeout: 5000 })).toBeTruthy();
  const before = host.calls.length;
  host.setReject(null);
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('beta first', undefined, { timeout: 4000 });
  expect(host.calls.length).toBeGreaterThan(before);
});

it('(v) a thread the Mac says is empty shows "No messages yet."', async () => {
  const host = createTestHost(threads());
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await openThread(/Empty thread/);
  expect(await screen.findByText('No messages yet.')).toBeTruthy();
  expect(screen.queryByText('Loading conversation…')).toBeNull();
});

it('a thread the Mac deleted loses its disk entry', async () => {
  const invoke = createMemoryViewCacheInvoke();
  const host = createTestHost(threads());
  render(<MobileApp client={host.client} viewCacheInvoke={invoke} />);
  await openThread(/Alpha thread/);
  await screen.findByText('alpha second');
  await back();
  await act(async () => { await new Promise(r => setTimeout(r, 2300)); });
  await waitFor(() => expect(invoke.state.scopes.get(currentViewScope())?.has('thread:a')).toBe(true));
  host.remove('a');
  await waitFor(() => expect(invoke.state.scopes.get(currentViewScope())?.has('thread:a')).toBe(false), { timeout: 5000 });
});

it('(vi) with a poll in flight on a slow host, opening a never-loaded thread issues its request immediately', async () => {
  const host = createTestHost(threads());
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await screen.findAllByRole('button', { name: /Alpha thread/ });
  host.setSilent(true);
  // Wait for the background poll to be issued and left unanswered.
  await waitFor(() => expect(host.calls.some(c => !c.settled)).toBe(true), { timeout: 8000 });
  const pending = host.calls.filter(c => !c.settled).length;
  const before = host.calls.length;
  expect(host.calls.at(-1)!.args.openThreads ?? []).not.toContain('a');
  await openThread(/Alpha thread/);
  // No waiting for the poll: the request carrying the transcript is already on the wire, with the poll's reply superseded.
  await waitFor(() => expect(host.calls.length).toBeGreaterThan(before), { timeout: 500 });
  expect(pending).toBeGreaterThan(0);
  const fetched = host.calls.at(-1)!;
  expect(fetched.args.openThreads).toEqual(['a']);
  expect(fetched.args.loadedThreads ?? []).not.toContain('a');
  expect(host.calls.slice(before - pending, before).every(c => c.aborted)).toBe(true);
  host.setSilent(false);
  await screen.findByText('alpha second');
  expect(screen.queryByText('Couldn’t load this conversation')).toBeNull();
}, 15000);
