import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Proposal, Todo } from '../desktop/commander/api';
import { createFixtureClient } from './fixture-client';
import { MobileApp } from './MobileApp';
import { buildDashboardModel, withCommanderState } from './native-dashboard';
import type { CompanionClient, CompanionSnapshot } from './companion';

/**
 * Whole-UI check of the removal of every aggregated "needs you" on mobile: realistic data (1 fresh proposal for the chief thread, 43 declined,
 * 65 review to-dos on distinct threads, 2 threads waiting on a permission prompt) and every screen the owner can reach. A waiting thread keeps
 * its own per-thread status and stays reachable; nothing is counted, badged, sectioned or asked in the composer area.
 */
vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const DAY = 24 * 3_600_000;
const NEEDS = /needs? you|waiting on you/i;
const proposal = (id: string, extra: Partial<Proposal> = {}): Proposal => ({
  id, tool: 'freddai_schedule_action', summary: `Fixture: ${id}`, project: 'commander', arguments: { schedule: 'fixture-schedule', action: 'run' },
  status: 'pending', result: null, error: null, thread: null, created_at: new Date().toISOString(), decided_at: null, ...extra,
});
const declined = Array.from({ length: 43 }, (_, i) => proposal(`old-${i}`, { status: 'declined', decided_at: new Date().toISOString(), created_at: new Date(Date.now() - (3 + (i % 3)) * DAY).toISOString() }));
const reviewTodo = (i: number, status: Todo['status'] = 'needs_review'): Todo => ({
  id: `review-${i}`, title: `Review result ${i}`, description: null, project: 'lucy-web', owner: 'thread', thread: `review-thread-${i}`, status, due: null, check_back_at: null,
  verification: [], completion_basis: null, completion_note: null, created_at: new Date(Date.now() - (i + 2) * 3_600_000).toISOString(), updated_at: new Date(Date.now() - (i + 1) * 60_000).toISOString(), history: [],
}) as Todo;
const WAITING = [{ id: 't3', title: 'Run the iOS install script on device' }, { id: 't2', title: 'Native drawer for thread list' }];

/** The fixture Mac with the heavy data of the real account: 2 waiting threads (t3 already is; t2 is made so), 65 review to-dos, 1 fresh + 43 declined proposals. */
function realisticClient() {
  const base = createFixtureClient({ commanderProposals: [proposal('mine', { caller_thread: 'cmd1', summary: 'Fixture: harmless test approval' }), ...declined] });
  const respond = vi.spyOn(base.commander!, 'respond');
  const client: CompanionClient = {
    ...base,
    snapshot: async (...args: Parameters<CompanionClient['snapshot']>) => {
      const snapshot = await base.snapshot(...args);
      const pending = snapshot.threads.find(t => t.id === 't3')!.pending;
      return { ...snapshot, threads: snapshot.threads.map(t => t.id === 't2' ? { ...t, status: 'waiting', pending } : t) };
    },
    // 65 review + 11 open + 14 in progress to-dos on the chief board (the fixture's own to-dos are replaced).
    commander: { ...base.commander!, todos: async (project?: string | null) => project ? base.commander!.todos(project) : [...Array.from({ length: 65 }, (_, i) => reviewTodo(i)), ...Array.from({ length: 11 }, (_, i) => reviewTodo(100 + i, 'open')), ...Array.from({ length: 14 }, (_, i) => reviewTodo(200 + i, 'in_progress'))] },
  };
  return { client, respond };
}
/** Visible text of the UI chrome. Chat message bodies are excluded: the fixture's canned assistant replies are conversation content, not interface. */
const chrome = (root: Element = document.body) => { const copy = root.cloneNode(true) as Element; copy.querySelectorAll('.message-markdown').forEach(e => e.remove()); return copy.textContent ?? ''; };
const bodyText = () => chrome();
function expectNoNeedsYou(where: string) {
  expect(bodyText(), where).not.toMatch(NEEDS);
  expect(document.querySelector('[data-needs]'), `${where}: data-needs`).toBeNull();
  expect(document.querySelector('.companion-fh-badge'), `${where}: avatar badge`).toBeNull();
  expect(document.querySelector('.companion-compose-area .proposal-questions, .companion-compose-area .commander-card, .companion-compose-area .commander-approvals, .companion-compose-area [aria-label*="approval" i]'), `${where}: composer area`).toBeNull();
}
async function openDashboard(view: 'overview' | 'chief') {
  localStorage.setItem('freddai.dashboard.mobileView', view);
  const tools = realisticClient();
  render(<MobileApp client={tools.client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  return tools;
}

describe('no aggregated needs-you on mobile web', () => {
  it('overview dashboard: no section, count or wording; both waiting threads are ordinary Recent rows with their own status, and tapping one opens the thread and its permission request', async () => {
    const { respond } = await openDashboard('overview');
    const recent = await screen.findByRole('region', { name: 'Recent conversations' });
    for (const w of WAITING) expect(await within(recent).findByRole('button', { name: new RegExp(`${w.title}.*Waiting`) })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expectNoNeedsYou('overview dashboard');
    fireEvent.click(within(recent).getByRole('button', { name: new RegExp(`${WAITING[0].title}.*Waiting`) }));
    expect((await screen.findAllByText(/pnpm ios:install/)).length).toBeGreaterThan(0);
    expect(respond).toHaveBeenCalledTimes(0);
  });

  it('Master Chief dashboard cluster: the pill reads only running and done, nothing is counted or flagged', async () => {
    const { respond } = await openDashboard('chief');
    const cluster = await screen.findByRole('region', { name: 'Master Chief cluster' });
    const pill = await within(cluster).findByRole('button', { name: /status: \d+ running · \d+ done/ });
    expect(pill.textContent).toMatch(/^\d+ running\d+ done$/);
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expectNoNeedsYou('chief dashboard');
    expect(respond).toHaveBeenCalledTimes(0);
  });

  it('Master Chief chat asks exactly one inline Yes/No; the avatar sheet tabs carry no needs-you, no review section and no count; nothing responds', async () => {
    const { respond } = await openDashboard('chief');
    fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
    const header = await screen.findByRole('banner', { name: 'Master Chief header' });
    const group = await screen.findByRole('group', { name: 'Needs your answer' });
    expect(document.querySelectorAll('.proposal-questions')).toHaveLength(1);
    expect(within(group).getAllByRole('article')).toHaveLength(1);
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['Yes', 'No']);
    expect(group.closest('.companion-compose-area')).toBeNull();
    expect(header.querySelector('[data-needs], .companion-fh-badge')).toBeNull();
    // The one allowed wording is the inline card's own accessible name; the visible text carries none.
    expect(bodyText()).not.toMatch(NEEDS);
    fireEvent.click(await within(header).findByRole('button', { name: /open Board, Activity, Threads and Notes/ }));
    const dialog = await screen.findByRole('dialog');
    for (const tab of ['Board', 'Activity', 'Threads', 'Notes', 'Settings']) {
      fireEvent.click(await within(dialog).findByRole('tab', { name: tab }));
      expect(within(dialog).queryByRole('list', { name: 'To-dos to review' }), `${tab}: review section`).toBeNull();
      expect(chrome(dialog), `${tab} tab`).not.toMatch(NEEDS);
      expect(dialog.querySelector('[data-needs]'), `${tab}: data-needs`).toBeNull();
      if (tab === 'Board') {
        // 65 review to-dos are ordinary rows of the to-do list, not a dedicated panel.
        await waitFor(() => expect(dialog.querySelectorAll('.thread-card').length).toBeGreaterThan(20));
        // Heading counts come from open / in-progress to-dos only; the 65 review rows sit at the very end, under no heading and in no count.
        const counts = [...dialog.querySelectorAll('h3, [class*="section"] > *')].map(e => e.textContent ?? '');
        const heading = (label: string) => [...dialog.querySelectorAll('*')].find(e => e.children.length <= 1 && new RegExp(`^${label}\\s*\\d+$`, 'i').test(e.textContent ?? ''))?.textContent ?? '';
        expect(heading('Next').replace(/\D/g, '')).toBe('11');
        expect(Number(heading('In progress').replace(/\D/g, ''))).toBeGreaterThanOrEqual(14);
        expect(counts.join('|')).not.toMatch(/\b(65|76|90)\b/);
        expect(dialog.querySelectorAll('.chief-review-rows li')).toHaveLength(65);
        expect(dialog.querySelectorAll('.chief-review-rows .thread-card-status')[0].textContent).toBe('Not reviewed');
      }
    }
    expect(within(dialog).queryByRole('tab', { name: /Needs you|Waiting/ })).toBeNull();
    expect(document.querySelectorAll('.proposal-questions')).toHaveLength(1);
    expect(respond).toHaveBeenCalledTimes(0);
  });

  it('a manager chat entry (project Manager tab) and its chat carry no needs-you wording or count', async () => {
    const { client, respond } = realisticClient();
    render(<MobileApp client={client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open project Freddai' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Manager' }));
    const card = await screen.findByRole('region', { name: 'Freddai manager' });
    expect(card.textContent).not.toMatch(NEEDS);
    expectNoNeedsYou('manager entry');
    fireEvent.click(within(card).getByRole('button', { name: 'Open chat' }));
    await screen.findByRole('banner');
    expectNoNeedsYou('manager chat');
    expect(respond).toHaveBeenCalledTimes(0);
  });
});

describe('the model sent to the native iPhone/iPad/Android dashboard', () => {
  it('has needsYou 0 and an empty list, no manager dot count, and the waiting threads in the ordinary thread list with their own waiting status', async () => {
    const { client } = realisticClient();
    const snapshot: CompanionSnapshot = await client.snapshot(new AbortController().signal);
    const state = await client.commander!.state();
    const model = buildDashboardModel(snapshot, true, '', {}, false);
    expect(model.needsYou).toEqual([]);
    expect(model.commander!.needsYou).toBe(0);
    expect(withCommanderState(model, { ...state.status, needs_you: 99 } as never)).toMatchObject({ needsYou: 0 });
    for (const p of model.projects) { expect(p.managerWaiting, p.id).toBe(0); expect(p.activity, p.id).not.toMatch(NEEDS); expect(p.activity, p.id).not.toMatch(/need you/); }
    for (const w of WAITING) expect(model.recentThreads.find(t => t.id === w.id), w.id).toMatchObject({ status: 'waiting', title: w.title });
    expect(JSON.stringify({ ...model, needsYou: undefined, commander: { ...model.commander, needsYou: undefined }, projects: model.projects.map(p => ({ ...p, managerWaiting: undefined })) })).not.toMatch(NEEDS);
  });
});
