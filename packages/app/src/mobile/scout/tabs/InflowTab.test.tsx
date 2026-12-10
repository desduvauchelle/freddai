// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { InflowTab } from './InflowTab';
import { scoutTiming } from '../components/use-proposal-actions';
import { scoutTestClient, SEND_PROPOSAL, UNREADABLE_SEND_PROPOSAL, withPending, type Intercepts } from './test-helpers';
import type { Proposal } from '../../../desktop/scout/auto-api';

afterEach(cleanup);
beforeEach(() => { scoutTiming.pollDelays = [1, 1, 1]; });

async function open(intercepts: Intercepts = {}) {
  const t = scoutTestClient(intercepts);
  render(<InflowTab client={t.client} snapshot={await t.snapshot()} />);
  return t;
}
const row = (id: string) => screen.findByTestId(`proposal-${id}`);
const rowText = (el: HTMLElement) => el.textContent ?? '';

describe('InflowTab', () => {
  it('shows saved proposals grouped by bucket with a count, then checks mail with a visible indicator', async () => {
    let finish!: () => void;
    const held = new Promise<void>(r => { finish = r; });
    await open({ scout_sync_now: async (_i, next) => { await held; return next(); } });
    const clients = await screen.findByRole('region', { name: 'Client requests' });
    expect(within(clients).getByRole('heading', { level: 2 }).textContent).toContain('3');
    expect(within(clients).getByText('Tom Baker')).toBeTruthy();
    expect(within(clients).getByText('Can you resend the March invoice?')).toBeTruthy();
    expect(within(clients).getAllByText('Read thread → Draft reply').length).toBe(2);
    expect(within(clients).getByText('Read thread → Send')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Bills' })).getByText('Label → Archive')).toBeTruthy();
    expect(await screen.findByText('Checking mail…')).toBeTruthy();
    finish();
    await waitFor(() => expect(screen.queryByText('Checking mail…')).toBeNull());
  });

  it('approving a proposal takes it out of the waiting list and shows it done', async () => {
    const t = await open();
    const bills = await row('p-3');
    fireEvent.click(within(bills).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bills' })).toBeNull());
    const handled = within(screen.getByRole('region', { name: 'Handled' }));
    expect(handled.getByText('Your electricity bill is ready')).toBeTruthy();
    expect(rowText(await row('p-3'))).toContain('Done');
    expect(t.calls.filter(c => c.op === 'scout_auto_respond').map(c => c.input)).toEqual([expect.objectContaining({ id: 'p-3', decision: 'approve' })]);
  });

  it('disables the buttons while a request is in flight so a double tap sends once', async () => {
    let release!: () => void;
    const t = await open({ scout_auto_respond: async (_i, next) => { await new Promise<void>(r => { release = r; }); return next(); } });
    const r = await row('p-3');
    const approve = within(r).getByRole('button', { name: 'Approve' });
    fireEvent.click(approve); fireEvent.click(approve);
    expect((within(r).getByRole('button', { name: 'Approving…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(r).getByRole('button', { name: 'Ignore' }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await waitFor(() => expect(rowText(screen.getByTestId('proposal-p-3'))).toContain('Done'));
    expect(t.calls.filter(c => c.op === 'scout_auto_respond')).toHaveLength(1);
  });

  it('a proposal that sends mail shows Review & send, and tapping it opens the sheet without approving', async () => {
    const t = await open();
    const r = await row('p-6');
    expect(within(r).queryByRole('button', { name: /^approve/i })).toBeNull();
    expect(within(r).queryByText(/approve on your Mac/i)).toBeNull();
    expect(within(r).getByRole('button', { name: 'Ignore' })).toBeTruthy();
    expect(within(r).getByRole('button', { name: 'Not now' })).toBeTruthy();
    fireEvent.click(within(r).getByRole('button', { name: 'Review & send' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Approve & send' })).toBeTruthy();
    expect(t.calls.filter(c => c.op === 'scout_auto_respond')).toHaveLength(0);
  });

  it('the sheet shows recipient, subject and the full body, and Approve & send approves exactly once', async () => {
    const t = await open();
    fireEvent.click(within(await row('p-6')).getByRole('button', { name: 'Review & send' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('outgoing-to').textContent).toBe('dana@northfield.example');
    expect(within(dialog).getByTestId('outgoing-subject').textContent).toBe('Re: Demo agenda for Thursday?');
    expect(within(dialog).getByTestId('outgoing-body').textContent).toContain('1. Authoring walkthrough (20 min)');
    expect(within(dialog).getByTestId('outgoing-body').textContent).toContain('I can do 10:00 or 14:30. Which suits you?');
    expect(within(dialog).getByText('A sent email cannot be undone.')).toBeTruthy();
    const send = within(dialog).getByRole('button', { name: 'Approve & send' });
    fireEvent.click(send); fireEvent.click(send);
    await waitFor(() => expect(rowText(screen.getByTestId('proposal-p-6'))).toContain('Done'));
    expect(t.calls.filter(c => c.op === 'scout_auto_respond').map(c => c.input)).toEqual([expect.objectContaining({ id: 'p-6', decision: 'approve' })]);
  });

  it('a forward shows who it goes to and the added note', async () => {
    const forward: Proposal = { ...SEND_PROPOSAL, id: 'p-fwd', actions: [{ ...SEND_PROPOSAL.actions[0]!, kind: 'forward', tool: 'Gmail forward', args: { to: ['accounts@acme.example'], cc: ['boss@acme.example'], body: 'Please file this.' } }] };
    await open(withPending([forward]));
    fireEvent.click(within(await row('p-fwd')).getByRole('button', { name: 'Review & send' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Forwards this email to:')).toBeTruthy();
    expect(within(dialog).getByTestId('outgoing-to').textContent).toBe('accounts@acme.example');
    expect(within(dialog).getByTestId('outgoing-cc').textContent).toBe('boss@acme.example');
    expect(within(dialog).getByTestId('outgoing-subject').textContent).toBe('Fwd: original subject');
    expect(within(dialog).getByTestId('outgoing-body').textContent).toBe('Please file this.');
  });

  it('a draft that cannot be read shows the error and offers no send button, and nothing is sent', async () => {
    const t = await open(withPending([UNREADABLE_SEND_PROPOSAL]));
    fireEvent.click(within(await row('p-nodraft')).getByRole('button', { name: 'Review & send' }));
    const dialog = await screen.findByRole('dialog');
    expect((await within(dialog).findAllByRole('alert')).map(a => a.textContent).join(' ')).toContain('has no recipient');
    expect(within(dialog).queryByRole('button', { name: /send/i })).toBeNull();
    expect(t.calls.filter(c => c.op === 'scout_auto_respond')).toHaveLength(0);
  });

  it('Approve all with a send asks first: it says how many emails will go out, Cancel sends nothing, confirming approves everything', async () => {
    const t = await open();
    const group = await screen.findByRole('region', { name: 'Client requests' });
    fireEvent.click(within(group).getByRole('button', { name: 'Approve all (3)' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('This will send 1 email.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(t.calls.filter(c => c.op === 'scout_auto_respond')).toHaveLength(0);
    fireEvent.click(within(group).getByRole('button', { name: 'Approve all (3)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Send email and approve/ }));
    expect(await screen.findByText(/Approved 3\./)).toBeTruthy();
    expect(t.calls.filter(c => c.op === 'scout_auto_respond').map(c => c.input.id)).toEqual(['p-1', 'p-2', 'p-6']);
  });

  it('Approve all with two sends says "This will send 2 emails."', async () => {
    await open(withPending([SEND_PROPOSAL]));
    fireEvent.click(within(await screen.findByRole('region', { name: 'Client requests' })).getByRole('button', { name: 'Approve all (4)' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('This will send 2 emails.');
  });

  it('Approve all without a send does not ask', async () => {
    const t = await open();
    fireEvent.click(within(await screen.findByRole('region', { name: 'Bills' })).getByRole('button', { name: 'Approve all (1)' }));
    expect(await screen.findByText(/Approved 1\./)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(t.calls.filter(c => c.op === 'scout_auto_respond')).toHaveLength(1);
  });

  it('Approve all skips a send whose draft cannot be read and says so', async () => {
    const t = await open(withPending([UNREADABLE_SEND_PROPOSAL]));
    fireEvent.click(within(await screen.findByRole('region', { name: 'Client requests' })).getByRole('button', { name: 'Approve all (3)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /Send email and approve/ }));
    expect(await screen.findByText(/Approved 3\. 1 skipped: their outgoing message could not be read\./)).toBeTruthy();
    expect(t.calls.filter(c => c.op === 'scout_auto_respond').map(c => c.input.id)).not.toContain('p-nodraft');
  });

  it('shows a sync failure in a banner with the Mac\'s own text and keeps the saved list', async () => {
    await open({ scout_sync_now: async () => { throw new Error('Gmail refused: token expired'); } });
    const banner = await screen.findByTestId('sync-error');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('Gmail refused: token expired');
    expect(screen.getByTestId('proposal-p-1')).toBeTruthy();
  });

  it('reports a source that failed to sync', async () => {
    await open({ scout_sync_now: async () => ({ syncedAt: Date.now(), sources: [{ sourceId: 'src-work', fetched: 0, newItems: 0, error: 'IMAP login failed' }], matched: 0, proposed: 0, executed: 0, needsAgent: 0 }) });
    expect((await screen.findByTestId('sync-error')).textContent).toContain('src-work: IMAP login failed');
  });

  it('the refresh button runs the sync again', async () => {
    const t = await open();
    await waitFor(() => expect(screen.queryByText('Checking mail…')).toBeNull());
    expect(t.calls.filter(c => c.op === 'scout_sync_now')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /check mail/i }));
    await waitFor(() => expect(t.calls.filter(c => c.op === 'scout_sync_now')).toHaveLength(2));
  });

  it('shows the Mac\'s error on the row when an approve is refused, and keeps the proposal waiting', async () => {
    await open({ scout_auto_respond: async () => { throw new Error('This bucket is paused. Resume it before approving; the proposal stays pending.'); } });
    const r = await row('p-1');
    fireEvent.click(within(r).getByRole('button', { name: 'Approve' }));
    expect((await within(r).findByRole('alert')).textContent).toContain('This bucket is paused');
    expect(within(r).getByRole('button', { name: 'Approve' })).toBeTruthy();
  });

  it('Ignore calls reject and Not now snoozes through the issue', async () => {
    const t = await open();
    fireEvent.click(within(await row('p-1')).getByRole('button', { name: 'Ignore' }));
    await waitFor(() => expect(screen.queryByTestId('proposal-p-1')).toBeNull());
    fireEvent.click(within(await row('p-2')).getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByTestId('proposal-p-2')).toBeNull());
    expect(t.calls.find(c => c.op === 'scout_auto_respond')?.input).toMatchObject({ id: 'p-1', decision: 'reject' });
    expect(t.calls.find(c => c.op === 'scout_auto_issue_action')?.input).toMatchObject({ id: 'iss-p-2', action: 'snooze' });
  });

  it('an executed proposal can be undone; undo calls the client', async () => {
    const t = await open();
    const r = await row('p-4');
    expect(rowText(r)).toContain('Done');
    fireEvent.click(within(r).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(rowText(r)).toContain('Restored to inbox'));
    expect(t.calls.find(c => c.op === 'scout_auto_undo')?.input).toEqual({ proposal_id: 'p-4' });
  });

  it('a failed proposal shows the failing step\'s error text', async () => {
    await open();
    expect(rowText(await row('p-5'))).toContain('Gmail refused the archive: the message no longer exists.');
  });

  it('follows a running approve until it settles', async () => {
    let running: Proposal | undefined;
    await open({
      scout_auto_respond: async (_i, next) => { const r = await next() as { proposal: Proposal }; running = { ...r.proposal, state: 'executing' }; return { proposal: running }; },
      scout_auto_run_status: async (_i, next) => { const r = await next() as { proposal: Proposal }; return { ...r, proposal: { ...r.proposal, state: 'executed' } }; },
    });
    fireEvent.click(within(await row('p-3')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(rowText(screen.getByTestId('proposal-p-3'))).toContain('Running…'));
    await waitFor(() => expect(rowText(screen.getByTestId('proposal-p-3'))).toContain('Done'));
  });

  it('shows the all clear state when nothing waits', async () => {
    await open({ scout_auto_proposals: async (i, next) => i.state === 'pending' ? { proposals: [] } : next() });
    expect(await screen.findByTestId('all-clear')).toBeTruthy();
    expect(screen.getByText('All clear.')).toBeTruthy();
  });

  it('tapping a row opens the email with the same buttons, and never injects script from HTML mail', async () => {
    const t = await open({ scout_mail_thread: async () => ({ thread_id: 't', subject: 's', messages: [{ id: 'm1', thread_id: 't', from: { name: 'Tom Baker', email: 'tom@cbas.example' }, to: [], cc: [], bcc: [], date: Date.now(), subject: 's', snippet: '', html: '<p>Hello Denis</p><script>alert(1)</script><img src=x onerror="alert(2)">', labels: [], attachments: [] }] }) });
    fireEvent.click(within(await row('p-1')).getByRole('button', { name: /open tom baker/i }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('What Scout proposes')).toBeTruthy();
    const frame = await waitFor(() => { const f = dialog.querySelector('iframe'); if (!f) throw new Error('no iframe'); return f; });
    const doc = frame.getAttribute('srcdoc') ?? '';
    expect(doc).toContain('Hello Denis');
    expect(doc).not.toMatch(/<script/i);
    expect(doc).not.toMatch(/onerror/i);
    expect(frame.getAttribute('sandbox')).not.toContain('allow-scripts');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(t.calls.some(c => c.op === 'scout_auto_respond' && c.input.id === 'p-1')).toBe(true));
  });

  it('shows plain text mail as text', async () => {
    await open();
    fireEvent.click(within(await row('p-1')).getByRole('button', { name: /open tom baker/i }));
    expect(await screen.findByText(/could you resend the March invoice/)).toBeTruthy();
  });
});
