// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { OverviewTab } from './OverviewTab';
import { scoutTestClient, type Intercepts } from './test-helpers';

afterEach(cleanup);
async function open(intercepts: Intercepts = {}, rename?: Record<string, string>) {
  const t = scoutTestClient(intercepts);
  const snap = await t.snapshot();
  const snapshot = rename ? { ...snap, workspaces: snap.workspaces?.map(w => ({ ...w, name: rename[w.id] ?? w.name })) } : snap;
  render(<OverviewTab client={t.client} snapshot={snapshot} />);
  return t;
}

describe('OverviewTab', () => {
  it('groups items by workspace with the focus lane above the backlog', async () => {
    await open();
    const work = await screen.findByTestId('workspace-ws-work');
    const text = work.textContent ?? '';
    expect(text.indexOf('Focus')).toBeGreaterThan(-1);
    expect(text.indexOf('Focus')).toBeLessThan(text.indexOf('Backlog'));
    const focusAt = text.indexOf('Quote follow-up'), backlogAt = text.indexOf('Invoice reminder: INV-2041');
    expect(focusAt).toBeGreaterThan(text.indexOf('Focus'));
    expect(focusAt).toBeLessThan(text.indexOf('Backlog'));
    expect(backlogAt).toBeGreaterThan(text.indexOf('Backlog'));
    const unassigned = screen.getByTestId('workspace-unassigned');
    expect(within(unassigned).getByText('Parcel delivery window')).toBeTruthy();
    expect(within(work).queryByText('Parcel delivery window')).toBeNull();
  });

  it('names workspaces from the snapshot and shows status, sender, subject and bucket on each row', async () => {
    await open({}, { 'ws-work': 'Work HQ' });
    const work = await screen.findByTestId('workspace-ws-work');
    expect(within(work).getByText('Work HQ')).toBeTruthy();
    const line = within(work).getByTestId('item-gmail:src-work:d4e5f6a1b2c3');
    expect(line.textContent).toContain('Needs you');
    expect(line.textContent).toContain('Maya Chen');
    expect(line.textContent).toContain('Quote follow-up');
    const invoice = within(work).getByTestId('item-gmail:src-work:a7b8c9d0e1f2');
    expect(invoice.textContent).toContain('Client requests');
  });

  it('lists what Scout ran by itself with an Undo that calls the client', async () => {
    const t = await open();
    const auto = await screen.findByTestId('item-gmail:src-personal:f6a1b2c3d4e5');
    expect(auto.textContent).toContain('Auto-ran: summarised to Feed · 95%');
    fireEvent.click(within(auto).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(auto.textContent).toContain('Restored to inbox'));
    expect(t.calls.find(c => c.op === 'scout_auto_undo')?.input).toEqual({ proposal_id: 'p-4' });
    expect(within(auto).queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('shows the Mac\'s error when an undo fails', async () => {
    await open({ scout_auto_undo: async () => { throw new Error('Gmail would not restore the label.'); } });
    const auto = await screen.findByTestId('item-gmail:src-personal:f6a1b2c3d4e5');
    fireEvent.click(within(auto).getByRole('button', { name: 'Undo' }));
    expect((await within(auto).findByRole('alert')).textContent).toContain('Gmail would not restore the label.');
  });

  it('opens a note, renders its markdown and marks it read', async () => {
    const t = await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Open note Client requests' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Tom Baker (CBAS): invoice resend pending')).toBeTruthy();
    await waitFor(() => expect(t.calls.find(c => c.op === 'scout_notes_mark_read')?.input).toEqual({ id: 'n-1' }));
    expect(within(dialog).getByText('History and chat for notes are on your Mac.')).toBeTruthy();
  });

  it('shows suggested buckets read-only and points to the Buckets tab', async () => {
    await open({
      scout_file_read: async (input, next) => {
        if (input.name !== 'scout-buckets.json') return next();
        const r = await next() as { content: string };
        const file = JSON.parse(r.content);
        file.buckets.push({ ...file.buckets[0], id: 'b-sugg', name: 'Travel receipts', suggested: true, suggestion: { pattern: 'p', summary: 'Receipts from airlines and hotels.', matchedItemIds: [], detectedAt: new Date().toISOString(), windowDays: 30, status: 'pending' } });
        return { exists: true, content: JSON.stringify(file) };
      },
    });
    const box = await screen.findByTestId('suggested-buckets');
    expect(within(box).getByText('Travel receipts')).toBeTruthy();
    expect(within(box).getByText('Receipts from airlines and hotels.')).toBeTruthy();
    expect(within(box).getByText('You can set these up in the Buckets tab.')).toBeTruthy();
    expect(within(box).queryByRole('button')).toBeNull();
  });

  it('opens an item in the detail sheet', async () => {
    await open();
    fireEvent.click(await screen.findByRole('button', { name: /open maya chen/i }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Following up on the quote/)).toBeTruthy();
  });

  it('shows the inbox error with the Mac\'s text and a Retry', async () => {
    await open({ scout_inbox_read: async () => { throw new Error('Inbox file is corrupt'); } });
    expect((await screen.findByRole('alert')).textContent).toBe('Inbox file is corrupt');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('reports a notes failure but still shows the items', async () => {
    await open({ scout_notes_list: async () => { throw new Error('Notes unavailable'); } });
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load notes: Notes unavailable');
    expect(screen.getByTestId('workspace-ws-work')).toBeTruthy();
  });
});
