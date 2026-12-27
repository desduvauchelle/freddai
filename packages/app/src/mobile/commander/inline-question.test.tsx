import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Proposal } from '../../desktop/commander/api';
import { createFixtureClient } from '../fixture-client';
import { MobileApp } from '../MobileApp';
import { ProposalQuestions } from './CommanderChrome';
import type { CommanderClient } from '../companion';

vi.mock('../../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); localStorage.setItem('freddai.dashboard.mobileView', 'chief'); });
afterEach(cleanup);

const DAY = 24 * 3_600_000;
const proposal = (id: string, extra: Partial<Proposal> = {}): Proposal => ({
  id, tool: 'freddai_schedule_action', summary: `Fixture: ${id}`, project: 'commander', arguments: { schedule: 'fixture-schedule', action: 'run' },
  status: 'pending', result: null, error: null, thread: null, created_at: new Date().toISOString(), decided_at: null, ...extra,
});
const old = (n: number) => Array.from({ length: n }, (_, i) => proposal(`old-${i}`, { created_at: new Date(Date.now() - (3 + (i % 3)) * DAY).toISOString() }));
/** The fixture Master Chief conversation is `cmd1`. */
const queue = (extra: Proposal[] = []) => [proposal('mine', { caller_thread: 'cmd1', summary: 'Fixture: harmless test approval' }), proposal('elsewhere', { caller_thread: 'th-other' }), ...old(42), ...extra];

async function openChief(commanderProposals: Proposal[]) {
  const client = createFixtureClient({ commanderProposals });
  const respond = vi.spyOn(client.commander!, 'respond');
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
  const header = await screen.findByRole('banner', { name: 'Master Chief header' });
  return { client, respond, header };
}

describe('the inline approval question in the Master Chief chat', () => {
  it('with 44 pending proposals asks exactly one, in the transcript; composer area, avatar and sheet tabs carry no approval UI', async () => {
    const { header } = await openChief(queue());
    const group = await screen.findByRole('group', { name: 'Needs your answer' });
    expect(group.className).toBe('proposal-questions');
    expect(within(group).getAllByRole('article')).toHaveLength(1);
    expect(within(group).getByText('Fixture: harmless test approval')).toBeTruthy();
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['Yes', 'No']);
    expect(screen.getAllByRole('button', { name: /^(Yes|No)$/ })).toHaveLength(2);
    expect(group.closest('.companion-compose-area')).toBeNull();
    expect(document.querySelector('.companion-compose-area')?.querySelector('.proposal-questions, .commander-card, .commander-approvals, [aria-label*="approval" i]')).toBeNull();
    expect(header.querySelector('[data-needs], .companion-fh-badge')).toBeNull();
    expect(within(header).queryByRole('status')).toBeNull();
    fireEvent.click(await within(header).findByRole('button', { name: /open Board, Activity, Threads and Notes/ }));
    expect(screen.queryByRole('tab', { name: /Needs you|Waiting/ })).toBeNull();
    expect(within(screen.getByRole('dialog')).queryByText(/need you|needs you/i)).toBeNull();
  });

  it('Yes responds once with approve=true, the card goes away at once and a decision note stays in the transcript', async () => {
    const { respond } = await openChief(queue());
    const group = await screen.findByRole('group', { name: 'Needs your answer' });
    fireEvent.click(within(group).getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull());
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith({ id: 'mine', approve: true });
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect((await screen.findByRole('status', { name: 'Approved: Fixture: harmless test approval' })).className).toBe('decision-note');
  });

  it('approving a send-message proposal never shows the raw result JSON: the card is gone and only the note remains', async () => {
    const thread = '249f87f2-da4e-4ed4-b9d4-4051ff45efe6';
    const result = JSON.stringify({ thread, link: `freddai://thread/${thread}`, title: 'READ-ONLY investigation. Change nothing: no edits, no...', project: 'cd3cbf94-0902-419f-baf7-94a75d7f7b6f', delivered: 'started', watching: true, status: 'starting', note: 'The thread was not running, so interrupt behaved like queue.' });
    const { respond } = await openChief(queue());
    respond.mockResolvedValue(proposal('mine', { caller_thread: 'cmd1', tool: 'freddai_send_message', summary: 'Fixture: harmless test approval', status: 'approved', result, thread, decided_at: new Date().toISOString() }));
    const group = await screen.findByRole('group', { name: 'Needs your answer' });
    fireEvent.click(within(group).getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull());
    expect(screen.queryByRole('article', { name: /Proposal:/ })).toBeNull();
    expect(document.body.textContent).not.toMatch(/\{"thread"/);
    expect(document.body.textContent).not.toContain(thread);
    expect(document.body.textContent).not.toContain('freddai://');
  });

  it('a failed action leaves the card and shows a loud decision note with the error', async () => {
    const { respond } = await openChief(queue());
    respond.mockResolvedValue(proposal('mine', { caller_thread: 'cmd1', summary: 'Fixture: harmless test approval', status: 'failed', error: 'Project folder is missing', decided_at: new Date().toISOString() }));
    fireEvent.click(within(await screen.findByRole('group', { name: 'Needs your answer' })).getByRole('button', { name: 'Yes' }));
    const note = await screen.findByRole('alert', { name: /Failed: Fixture: harmless test approval/ });
    expect(note.textContent).toContain('Project folder is missing');
    expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
  });

  it('shows nothing for a proposal from another conversation, or one older than 24 hours', async () => {
    await openChief([proposal('elsewhere', { caller_thread: 'th-other' }), proposal('stale', { caller_thread: 'cmd1', created_at: new Date(Date.now() - DAY - 60_000).toISOString() }), ...old(5)]);
    await screen.findByText(/Two things need you/);
    expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
    expect(screen.queryByText(/Fixture: (elsewhere|stale)/)).toBeNull();
  });

  it('asks a proposal with no originating conversation in the main conversation', async () => {
    await openChief([proposal('email-follow-up'), ...old(3)]);
    const group = await screen.findByRole('group', { name: 'Needs your answer' });
    expect(within(group).getByText('Fixture: email-follow-up')).toBeTruthy();
  });
});

it('a question cached as pending is not asked after a relaunch until the Mac confirms it', async () => {
  const cached = proposal('mine', { caller_thread: 'cmd1', summary: 'Fixture: answered while away' });
  const client = createFixtureClient({ commanderProposals: [cached] });
  let answer!: (p: Proposal[]) => void;
  client.commander!.proposals = () => new Promise<Proposal[]>(resolve => { answer = resolve; });
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
  await screen.findByText(/Two things need you/);
  expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
  answer([{ ...cached, status: 'failed', error: 'Work is disabled.', decided_at: new Date().toISOString() }]);
  expect((await screen.findByRole('alert', { name: /Failed: Fixture: answered while away/ })).textContent).toContain('Work is disabled.');
  expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
});

describe('ProposalQuestions', () => {
  const render1 = (respond: CommanderClient['respond'], proposals = [proposal('p', { caller_thread: 't' })]) =>
    render(<ProposalQuestions proposals={proposals} thread="t" isChiefMain={false} projects={[]} respond={respond} />);

  it('No responds with approve=false and the card goes away', async () => {
    const respond = vi.fn<CommanderClient['respond']>().mockResolvedValue(proposal('p', { status: 'declined' }));
    const onDecided = vi.fn();
    render(<ProposalQuestions proposals={[proposal('p', { caller_thread: 't' })]} thread="t" isChiefMain={false} projects={[]} respond={respond} onDecided={onDecided} />);
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
    expect(onDecided).toHaveBeenCalledWith(expect.objectContaining({ id: 'p', status: 'declined' }));
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith({ id: 'p', approve: false });
  });

  it('a failed respond shows the error loudly and the card stays actionable', async () => {
    const respond = vi.fn<CommanderClient['respond']>().mockRejectedValueOnce(new Error('Mac host unavailable')).mockResolvedValueOnce(proposal('p', { status: 'approved', result: 'Done.' }));
    render1(respond);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Mac host unavailable');
    expect((screen.getByRole('button', { name: 'Yes' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('a card pending here that arrives as approved in the proposals prop (answered on another device) is not rendered', () => {
    const respond = vi.fn<CommanderClient['respond']>();
    const view = render1(respond);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    view.rerender(<ProposalQuestions proposals={[proposal('p', { caller_thread: 't', status: 'approved', result: '{"thread":"249f87f2-da4e-4ed4-b9d4-4051ff45efe6"}', decided_at: new Date().toISOString() })]} thread="t" isChiefMain={false} projects={[]} respond={respond} />);
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/\{"thread"/);
  });

  describe('start level', () => {
    const start = (extra: Partial<Proposal> = {}) => proposal('p', { caller_thread: 't', tool: 'freddai_start_task', arguments: { prompt: 'Build it' }, ...extra });
    it('shows the level chip for bypass and ask, and nothing when absent', () => {
      render1(vi.fn(), [start({ permission_mode: 'bypass' })]);
      expect(screen.getByText('Starts with Full access').getAttribute('data-level')).toBe('bypass');
      cleanup(); render1(vi.fn(), [start({ permission_mode: 'ask' })]);
      expect(screen.getByText('Starts with Ask for approval')).toBeTruthy();
      cleanup(); render1(vi.fn(), [start()]);
      expect(screen.queryByText(/Starts with/)).toBeNull();
    });
    it('Start with Ask instead sends permission_mode ask, with the edited prompt too; Yes sends none', async () => {
      const respond = vi.fn<CommanderClient['respond']>().mockResolvedValue(start({ status: 'approved' }));
      render1(respond, [start({ permission_mode: 'bypass' })]);
      fireEvent.click(screen.getByRole('button', { name: 'Start with Ask instead' }));
      await waitFor(() => expect(respond).toHaveBeenCalledWith({ id: 'p', approve: true, permission_mode: 'ask' }));
      cleanup(); respond.mockClear();
      render1(respond, [start({ permission_mode: 'bypass' })]);
      fireEvent.click(screen.getByRole('button', { name: /Edit/ }));
      fireEvent.change(screen.getByLabelText('Task prompt'), { target: { value: 'Build it v2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Start with Ask instead' }));
      await waitFor(() => expect(respond).toHaveBeenCalledWith({ id: 'p', approve: true, prompt: 'Build it v2', permission_mode: 'ask' }));
      cleanup(); respond.mockClear();
      render1(respond, [start({ permission_mode: 'bypass' })]);
      fireEvent.click(screen.getByRole('button', { name: /Yes/ }));
      await waitFor(() => expect(respond).toHaveBeenCalledWith({ id: 'p', approve: true }));
    });
    it('is absent for ask, null and missing levels', () => {
      for (const permission_mode of ['ask', null, undefined] as const) {
        render1(vi.fn(), [start({ permission_mode })]);
        expect(screen.queryByRole('button', { name: 'Start with Ask instead' })).toBeNull();
        cleanup();
      }
    });
  });

  it('renders nothing when no proposal belongs to this conversation', () => {
    const { container } = render1(vi.fn(), [proposal('p', { caller_thread: 'other' })]);
    expect(container.firstChild).toBeNull();
  });
});
