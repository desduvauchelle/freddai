import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient } from '../fixture-client';
import { MobileApp } from '../MobileApp';
import { navDiagnostics } from '../nav-diagnostics';

vi.mock('../../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never; });
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.useRealTimers(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A fixture client that behaves like the real Mac: slow manager_ensure, a thread id returned by start that only shows up in snapshots a moment later. */
function realisticClient(opts: { ensureMs?: number; startMs?: number; visibleAfterMs?: number; startError?: string } = {}) {
  const client = createFixtureClient();
  const ensureOriginal = client.commander!.ensureManager!.bind(client.commander);
  client.commander!.ensureManager = async project => { await sleep(opts.ensureMs ?? 30); return ensureOriginal(project); };
  const startOriginal = client.start.bind(client);
  let startedAt = 0, startedId = '';
  client.start = async input => {
    await sleep(opts.startMs ?? 30);
    if (opts.startError) throw new Error(opts.startError);
    startedId = await startOriginal(input); startedAt = Date.now(); return startedId;
  };
  const snapshotOriginal = client.snapshot.bind(client);
  client.snapshot = async (signal, thread) => {
    const snap = await snapshotOriginal(signal, thread);
    if (startedId && Date.now() - startedAt < (opts.visibleAfterMs ?? 0)) snap.threads = snap.threads.filter(t => t.id !== startedId);
    return snap;
  };
  return client;
}
async function openFirstRun(client: ReturnType<typeof createFixtureClient>) {
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open project Lucy Web' }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Manager' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  await screen.findByText("What should I be doing for Lucy Web?");
}

it('keeps the sent message on screen while the manager is created and logs each step to the Mac', async () => {
  const client = realisticClient({ ensureMs: 150, startMs: 150, visibleAfterMs: 2500 });
  const log = vi.fn(); client.log = log;
  await openFirstRun(client);
  fireEvent.click(screen.getByRole('button', { name: 'What needs me right now?' }));
  // While the Mac creates the manager the user sees progress, not a silent screen.
  expect(await screen.findByText('Starting the manager…')).toBeTruthy();
  await waitFor(() => expect(screen.queryAllByText('What needs me right now?').filter(el => !el.closest('.manager-first-starters')).length).toBeGreaterThan(0));
  // The bubble stays through the window where the new thread is missing from snapshots.
  const renders = vi.spyOn(navDiagnostics, 'render');
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    expect(screen.queryAllByText('What needs me right now?').filter(el => !el.closest('.manager-first-starters')).length).toBeGreaterThan(0);
    await sleep(100);
  }
  // No render loop after the send: a handful of renders as state arrives, not dozens per second.
  expect(renders.mock.calls.length).toBeLessThan(40);
  renders.mockRestore();
  expect(await screen.findByRole('banner', { name: 'Lucy Web manager header' })).toBeTruthy();
  const events = log.mock.calls.map(c => c[0]);
  expect(events.filter(e => e !== 'nav')).toEqual(['manager.first_send.begin', 'manager.first_send.ensure_ok', 'manager.first_send.outbox_saved', 'manager.first_send.delivered']);
  expect(JSON.stringify(log.mock.calls)).not.toContain('What needs me right now?');
}, 15000);

it('a start the Mac rejects stays on screen as a Not sent bubble and is logged, never a blank screen', async () => {
  const client = realisticClient({ startError: 'Choose an agent account in New thread or Settings.' });
  const log = vi.fn(); client.log = log;
  await openFirstRun(client);
  fireEvent.click(screen.getByRole('button', { name: 'Give me a status of this project' }));
  expect(await screen.findByText(/Not sent · Choose an agent account/)).toBeTruthy();
  expect(screen.getAllByText('Give me a status of this project').length).toBeGreaterThan(0);
  const failed = log.mock.calls.find(c => c[0] === 'manager.first_send.delivery_failed');
  expect(failed?.[1]).toMatchObject({ project: 'lucy-web-manager', error: 'Choose an agent account in New thread or Settings.', retryable: false });
});

it('a manager_ensure failure is shown inside the first-run state once, logged, and the text is kept', async () => {
  const client = createFixtureClient();
  client.commander!.ensureManager = async () => { throw new Error('Unknown host command: manager_ensure'); };
  const log = vi.fn(); client.log = log;
  await openFirstRun(client);
  fireEvent.click(screen.getByRole('button', { name: 'What needs me right now?' }));
  const alerts = await screen.findAllByText(/Couldn't start the manager: Unknown host command: manager_ensure/);
  expect(alerts).toHaveLength(1);
  expect(alerts[0].closest('.manager-first')).toBeTruthy();
  expect(log.mock.calls.map(c => c[0]).filter(e => e !== 'nav')).toEqual(['manager.first_send.begin', 'manager.first_send.ensure_failed', 'manager.first_send.rejected']);
  expect(log.mock.calls.find(c => c[0] === 'manager.first_send.ensure_failed')?.[1]).toMatchObject({ project: 'lucy-web', error: 'Unknown host command: manager_ensure' });
});
