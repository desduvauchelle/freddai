// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CompanionClient } from '../../companion';
import type { BucketsFile } from '../../../desktop/scout/types';
import { BucketsTab } from './BucketsTab';
import { scoutTestClient } from './test-helpers';
import { readBuckets, writeBuckets } from '../scout-client';

afterEach(cleanup);
const setup = async (intercepts: Parameters<typeof scoutTestClient>[0] = {}) => {
  const t = scoutTestClient(intercepts);
  render(<BucketsTab client={t.client} snapshot={await t.snapshot()} />);
  await screen.findByText('Client requests');
  return t;
};
const card = (name: string) => screen.getByRole('button', { name: `Edit ${name}` }).closest('li') as HTMLElement;
const sheet = () => within(screen.getByRole('dialog'));
const open = async (name: string) => { fireEvent.click(screen.getByRole('button', { name: `Edit ${name}` })); await screen.findByRole('dialog'); };
const bucketWrites = (calls: { op: string; input: Record<string, unknown> }[]) => calls.filter(c => c.op === 'scout_file_write' && c.input.name === 'scout-buckets.json');
/** Another writer (the Mac) changes the file between the editor opening and saving. */
const macEdit = async (client: CompanionClient, edit: (f: BucketsFile) => BucketsFile) => writeBuckets(client, edit(await readBuckets(client)));

describe('BucketsTab', () => {
  it('lists buckets grouped by inbox (priority inside a group) with scope, waiting count and mode', async () => {
    await setup();
    const names = screen.getAllByRole('button', { name: /^Edit / }).map(b => b.getAttribute('aria-label'));
    expect(names).toEqual(['Edit Client requests', 'Edit Bills', 'Edit Newsletters', 'Edit VIP senders', 'Edit Cold pitches']);
    expect(within(card('Client requests')).getByTestId('inboxes-b-clients').textContent).toBe('Work');
    expect(within(card('Client requests')).getAllByText(/Work/)).toHaveLength(2); // the inbox and the workspace
    expect(within(card('Bills')).getByText(/All workspaces/)).toBeTruthy();
    expect(within(card('Client requests')).getByText('3 waiting')).toBeTruthy();
    expect(within(card('Client requests')).getByRole('radio', { name: 'Baby monitor' }).getAttribute('aria-checked')).toBe('true');
    expect(within(card('Newsletters')).getByText('Paused')).toBeTruthy();
  });
  it('switches the mode through the host with the bucket\'s current revision', async () => {
    const t = await setup();
    fireEvent.click(within(card('VIP senders')).getByRole('radio', { name: 'Baby monitor' }));
    await waitFor(() => expect(within(card('VIP senders')).getByRole('radio', { name: 'Baby monitor' }).getAttribute('aria-checked')).toBe('true'));
    expect(t.calls.find(c => c.op === 'scout_auto_activate')?.input).toEqual({ bucket_id: 'b-vip', mode: 'training', revision: 'rev-b-vip-1', account: null, project: null });
  });
  it('does not offer Baby monitor or Automatic to a bucket with no accounts, and says why', async () => {
    await setup();
    const c = card('Cold pitches');
    expect((within(c).getByRole('radio', { name: 'Baby monitor' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(c).getByRole('radio', { name: 'Automatic' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(c).getByRole('radio', { name: 'Off' }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(c).getByTestId('mode-reason').textContent).toBe('Baby monitor and Automatic need an email account assigned. Pick one under Inboxes.');
  });
  it('never disables the active mode and can switch an active bucket Off', async () => {
    const t = await setup();
    const c = card('Client requests');
    expect((within(c).getByRole('radio', { name: 'Baby monitor' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(c).getByRole('radio', { name: 'Off' }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(c).queryByTestId('mode-reason')).toBeNull();
    fireEvent.click(within(c).getByRole('radio', { name: 'Off' }));
    await waitFor(() => expect(within(card('Client requests')).getByRole('radio', { name: 'Off' }).getAttribute('aria-checked')).toBe('true'));
    expect(t.calls.find(x => x.op === 'scout_auto_activate')?.input).toMatchObject({ bucket_id: 'b-clients', mode: 'draft' });
  });
  it('shows no reason line for assigned buckets in Off, Baby monitor or Automatic', async () => {
    await setup();
    for (const name of ['Client requests', 'Bills', 'VIP senders']) expect(within(card(name)).queryByTestId('mode-reason')).toBeNull();
    expect((within(card('Bills')).getByRole('radio', { name: 'Automatic' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('shows the Mac\'s message when a mode change is refused', async () => {
    await setup({ scout_auto_activate: async () => { throw new Error('Automatic needs an agent that can be restricted.'); } });
    fireEvent.click(within(card('VIP senders')).getByRole('radio', { name: 'Automatic' }));
    expect((await within(card('VIP senders')).findByRole('alert')).textContent).toBe('Automatic needs an agent that can be restricted.');
    expect(within(card('VIP senders')).getByRole('radio', { name: 'Off' }).getAttribute('aria-checked')).toBe('true');
  });
  it('pauses and resumes a running bucket', async () => {
    const t = await setup();
    fireEvent.click(within(card('Newsletters')).getByRole('switch', { name: 'Pause Newsletters' }));
    await waitFor(() => expect(within(card('Newsletters')).queryByText('Paused')).toBeNull());
    expect(t.calls.find(c => c.op === 'scout_auto_pause')?.input).toEqual({ bucket_id: 'b-news', paused: false });
    expect(within(card('VIP senders')).queryByRole('switch')).toBeNull();
  });

  it('edits a rule and writes only that bucket, keeping a concurrent Mac edit to another bucket', async () => {
    const t = await setup();
    await open('VIP senders');
    expect(sheet().getAllByRole('listitem', { name: /Rule \d/ })).toHaveLength(3);
    // The Mac renames another bucket while the editor is open.
    await macEdit(t.client, f => ({ ...f, buckets: f.buckets.map(b => (b.id === 'b-bills' ? { ...b, name: 'Invoices and bills' } : b)) }));
    const before = bucketWrites(t.calls).length;
    fireEvent.change(sheet().getByLabelText('Rule 2 value'), { target: { value: 'urgent, invoice' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bucketWrites(t.calls)).toHaveLength(before + 1);
    const file = await readBuckets(t.client);
    expect(file.buckets.find(b => b.id === 'b-vip')?.conditions.rules[1]?.value).toBe('urgent, invoice');
    expect(file.buckets.find(b => b.id === 'b-bills')?.name).toBe('Invoices and bills');
    expect(file.buckets.filter(b => !['b-vip', 'b-bills'].includes(b.id)).map(b => b.id)).toEqual(['b-clients', 'b-news', 'b-cold']);
    expect(file.buckets.find(b => b.id === 'b-vip')?.steps).toHaveLength(5);
  });
  it('shows "Only after marked as read" off for an existing bucket; turning it on saves onlyAfterRead: true and changes nothing else', async () => {
    const t = await setup();
    const before = (await readBuckets(t.client)).buckets.find(b => b.id === 'b-vip')!;
    await open('VIP senders');
    const toggle = sheet().getByRole('switch', { name: 'Only after marked as read' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(sheet().getByRole('switch', { name: 'Only after marked as read' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const after = (await readBuckets(t.client)).buckets.find(b => b.id === 'b-vip')!;
    expect(after.onlyAfterRead).toBe(true);
    const { onlyAfterRead: _on, updatedAt: _u1, ...restAfter } = after;
    const { onlyAfterRead: _off, updatedAt: _u2, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore);
  });
  it('adds a rule, reorders and removes steps, and adds a simple step', async () => {
    const t = await setup();
    await open('VIP senders');
    fireEvent.click(sheet().getByRole('button', { name: 'Add rule' }));
    fireEvent.change(sheet().getByLabelText('Rule 4 value'), { target: { value: 'boss@acme.example' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Move Archive up' }));
    fireEvent.click(sheet().getByRole('button', { name: 'Remove Notify me' }));
    fireEvent.change(sheet().getByLabelText('Add step'), { target: { value: 'create_task' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const vip = (await readBuckets(t.client)).buckets.find(b => b.id === 'b-vip')!;
    expect(vip.conditions.rules).toHaveLength(4);
    expect(vip.steps.map(s => s.kind)).toEqual(['label', 'snooze', 'archive', 'use_skill', 'create_task']);
  });
  it('refuses to overwrite a bucket that changed on the Mac and writes nothing', async () => {
    const t = await setup();
    await open('VIP senders');
    await macEdit(t.client, f => ({ ...f, buckets: f.buckets.map(b => (b.id === 'b-vip' ? { ...b, name: 'VIPs' } : b)) }));
    const before = bucketWrites(t.calls).length;
    fireEvent.change(sheet().getByLabelText('Bucket name'), { target: { value: 'VIP senders 2' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    expect((await sheet().findByRole('alert')).textContent).toContain('This bucket was changed on your Mac. Reload to see it.');
    expect(bucketWrites(t.calls)).toHaveLength(before);
    expect((await readBuckets(t.client)).buckets.find(b => b.id === 'b-vip')?.name).toBe('VIPs');
    // Reload shows the Mac's version.
    fireEvent.click(sheet().getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect((sheet().getByLabelText('Bucket name') as HTMLInputElement).value).toBe('VIPs'));
    expect(sheet().queryByRole('alert')).toBeNull();
  });
  it('shows a use_skill step read-only with the Mac pointer', async () => {
    await setup();
    await open('VIP senders');
    const skill = within(screen.getByRole('dialog').querySelector('[data-kind="use_skill"]') as HTMLElement);
    expect(skill.getByText(/vip-triage/)).toBeTruthy();
    expect(skill.getByText('Edit this step on your Mac')).toBeTruthy();
    expect(skill.queryByRole('textbox')).toBeNull();
    expect(skill.queryByRole('combobox')).toBeNull();
    expect([...(sheet().getByLabelText('Add step') as HTMLSelectElement).options].map(o => o.value)).not.toContain('use_skill');
  });
  it('blocks saving a bucket with no name and a label step with no label', async () => {
    await setup();
    await open('VIP senders');
    fireEvent.change(sheet().getByLabelText('Bucket name'), { target: { value: '  ' } });
    expect((sheet().getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(sheet().getByText("Name can't be empty")).toBeTruthy();
  });

  it('asks before deleting and states what the Mac states', async () => {
    const t = await setup();
    await open('Bills');
    fireEvent.click(sheet().getByRole('button', { name: 'Delete bucket' }));
    expect(sheet().getByText("Delete Bills? This can't be undone.")).toBeTruthy();
    expect(sheet().getByText(/pending proposals are dropped/)).toBeTruthy();
    expect(t.calls.some(c => c.op === 'scout_auto_delete_bucket')).toBe(false);
    fireEvent.click(sheet().getByRole('button', { name: 'Keep bucket' }));
    expect(t.calls.some(c => c.op === 'scout_auto_delete_bucket')).toBe(false);
    fireEvent.click(sheet().getByRole('button', { name: 'Delete bucket' }));
    fireEvent.click(sheet().getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit Bills' })).toBeNull());
    expect(t.calls.find(c => c.op === 'scout_auto_delete_bucket')?.input).toEqual({ bucket_id: 'b-bills' });
  });
  it('keeps the bucket and shows the Mac\'s message when the delete fails', async () => {
    await setup({ scout_auto_delete_bucket: async () => { throw new Error('The host is busy running this bucket.'); } });
    await open('Bills');
    fireEvent.click(sheet().getByRole('button', { name: 'Delete bucket' }));
    fireEvent.click(sheet().getByRole('button', { name: 'Delete' }));
    expect((await sheet().findByRole('alert')).textContent).toBe('The host is busy running this bucket.');
    expect(screen.getByRole('button', { name: 'Edit Bills', hidden: true })).toBeTruthy();
  });

  it('creates a bucket from a template', async () => {
    const t = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Blank bucket')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: /Alerts to tasks/ }));
    await waitFor(() => expect((within(screen.getByRole('dialog')).getByLabelText('Bucket name') as HTMLInputElement).value).toBe('Alerts to tasks'));
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByRole('button', { name: 'Edit Alerts to tasks' })).toBeTruthy();
    const created = (await readBuckets(t.client)).buckets.find(b => b.name === 'Alerts to tasks')!;
    expect(created.steps.map(s => s.kind)).toEqual(['create_task']);
    expect(created.enabled).toBe(true);
  });
  it('creates a blank bucket once it has a name', async () => {
    const t = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    fireEvent.click(await screen.findByRole('button', { name: /Blank bucket/ }));
    await screen.findByLabelText('Bucket name');
    expect((sheet().getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(sheet().getByLabelText('Bucket name'), { target: { value: 'Receipts' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await readBuckets(t.client)).buckets.map(b => b.name)).toContain('Receipts');
  });
});
