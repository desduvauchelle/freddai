// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AutoState } from '../../../desktop/scout/auto-api';
import { BucketsTab } from './BucketsTab';
import { ScoutInboxScope } from '../components/InboxScope';
import { memoryStore, scoutTestClient, type Intercepts } from './test-helpers';
import { readBuckets } from '../scout-client';
import { INBOX_FILTER_KEY } from '../inbox-filter';

afterEach(cleanup);
async function setup(intercepts: Intercepts = {}, stored?: string) {
  const t = scoutTestClient(intercepts);
  render(<ScoutInboxScope client={t.client} store={memoryStore(stored ? { [INBOX_FILTER_KEY]: stored } : {})}><BucketsTab client={t.client} snapshot={await t.snapshot()} /></ScoutInboxScope>);
  await screen.findByRole('button', { name: 'New bucket' });
  return t;
}
const card = (name: string) => screen.getByRole('button', { name: `Edit ${name}` }).closest('li') as HTMLElement;
const dialog = () => within(screen.getByRole('dialog'));
const writes = (calls: { op: string; input: Record<string, unknown> }[]) => calls.filter(c => c.op === 'scout_file_write' && c.input.name === 'scout-buckets.json');

describe('Buckets belong to inboxes', () => {
  it('groups buckets like the Mac: one heading per inbox in source order, then "No inbox chosen"', async () => {
    await setup();
    const headings = screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent!.replace(/\d+$/, ''));
    expect(headings).toEqual(['Work', 'Gmail · Personal', 'No inbox chosen']);
    expect(within(screen.getByRole('region', { name: 'Work' })).getAllByRole('button', { name: /^Edit / }).map(b => b.getAttribute('aria-label'))).toEqual(['Edit Client requests', 'Edit Bills']);
    expect(within(screen.getByRole('region', { name: 'Gmail · Personal' })).getAllByRole('button', { name: /^Edit / }).map(b => b.getAttribute('aria-label'))).toEqual(['Edit Newsletters', 'Edit VIP senders']);
  });
  it('shows each bucket\'s inbox name(s) on its row', async () => {
    await setup();
    expect(within(card('Client requests')).getByTestId('inboxes-b-clients').textContent).toBe('Work');
    expect(within(card('Newsletters')).getByTestId('inboxes-b-news').textContent).toBe('Gmail · Personal');
    expect(within(card('Bills')).getByTestId('inboxes-b-bills').textContent).toBe('Work');
    expect(within(card('Cold pitches')).getByTestId('inboxes-b-cold').textContent).toBe('No inbox chosen');
  });
  it('flags the unbound group with the desktop wording', async () => {
    await setup();
    const group = screen.getByRole('region', { name: 'No inbox chosen' });
    expect(within(group).getByTestId('group-unbound-note').textContent).toBe('These buckets match no mail and cannot run until you pick an inbox.');
    expect(screen.queryByTestId('group-src-work') && within(screen.getByTestId('group-src-work')).queryByTestId('group-unbound-note')).toBeNull();
  });
  it('an unbound bucket cannot be switched to Baby monitor or Automatic and the reason is shown; Off stays possible', async () => {
    const t = await setup();
    const c = card('Cold pitches');
    expect((within(c).getByRole('radio', { name: 'Baby monitor' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(c).getByRole('radio', { name: 'Automatic' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(c).getByTestId('mode-reason').textContent).toBe('Baby monitor and Automatic need an email account assigned. Pick one under Inboxes.');
    fireEvent.click(within(c).getByRole('radio', { name: 'Automatic' }));
    expect(t.calls.filter(x => x.op === 'scout_auto_activate')).toHaveLength(0);
  });
  it('shows the host\'s warnings for a bucket instead of dropping them', async () => {
    const warnings = ['This bucket has no rules, so it needs a Scout model to recognise mail. None is set.', 'Inboxes were added since you activated this bucket: review it.', 'The project chosen for this bucket no longer exists.'];
    await setup({ scout_auto_state: async (_i, next) => {
      const r = await next() as AutoState;
      return { ...r, buckets: r.buckets.map(b => (b.bucket_id === 'b-clients' ? { ...b, warnings } : b)) };
    } });
    const list = within(card('Client requests')).getByRole('list', { name: 'Warnings for Client requests' });
    expect(within(list).getAllByRole('listitem').map(li => li.textContent)).toEqual(warnings);
    expect(within(card('Bills')).queryByRole('list', { name: /Warnings/ })).toBeNull();
  });
});

describe('Bucket editor and inboxes', () => {
  it('an existing bucket shows its one inbox read-only: no checkboxes, no picker', async () => {
    await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Edit VIP senders' }));
    await screen.findByRole('dialog');
    const inboxes = within(await screen.findByTestId('bucket-inboxes'));
    expect(inboxes.getByTestId('inbox-fixed').textContent).toContain('Gmail · Personal');
    expect(inboxes.queryAllByRole('checkbox')).toHaveLength(0);
    expect(inboxes.queryByRole('combobox')).toBeNull();
  });
  it('editing a bucket leaves its sourceIds alone: rules, steps and the skill step survive', async () => {
    const t = await setup();
    const before = (await readBuckets(t.client)).buckets.find(b => b.id === 'b-vip')!;
    fireEvent.click(screen.getByRole('button', { name: 'Edit VIP senders' }));
    await screen.findByRole('dialog');
    fireEvent.change(dialog().getByLabelText('Bucket name'), { target: { value: 'VIPs' } });
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const after = (await readBuckets(t.client)).buckets.find(b => b.id === 'b-vip')!;
    expect(after.sourceIds).toEqual(['src-personal']);
    expect({ ...after, name: before.name, updatedAt: before.updatedAt }).toEqual(before);
  });
  it('a host rejection is shown in the sheet', async () => {
    await setup({ scout_file_write: async () => { throw new Error('buckets[0].sourceIds: a bucket belongs to exactly one inbox (got 2)'); } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit VIP senders' }));
    await screen.findByRole('dialog');
    fireEvent.change(dialog().getByLabelText('Bucket name'), { target: { value: 'VIPs' } });
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    expect((await dialog().findByRole('alert')).textContent).toContain('a bucket belongs to exactly one inbox (got 2)');
  });
  it('an unbound bucket shows the warning in its editor', async () => {
    await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Cold pitches' }));
    await screen.findByRole('dialog');
    expect(within(await screen.findByTestId('bucket-inboxes')).getByTestId('no-account-warning').textContent).toBe('No email account assigned. This bucket cannot run until you pick one.');
  });
  it('a new bucket starts on the filtered inbox, offers a single-choice picker, and saves with exactly one sourceId', async () => {
    const t = await setup({}, 'src-personal');
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    fireEvent.click(await screen.findByRole('button', { name: /Blank bucket/ }));
    const inboxes = within(await screen.findByTestId('bucket-inboxes'));
    expect(inboxes.queryAllByRole('checkbox')).toHaveLength(0);
    expect((inboxes.getByTestId('inbox-picker') as HTMLSelectElement).value).toBe('src-personal');
    fireEvent.change(inboxes.getByTestId('inbox-picker'), { target: { value: 'src-work' } });
    fireEvent.change(dialog().getByLabelText('Bucket name'), { target: { value: 'Receipts' } });
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await readBuckets(t.client)).buckets.find(b => b.name === 'Receipts')?.sourceIds).toEqual(['src-work']);
  });
  it('a new bucket under All inboxes starts on the default inbox (the first active Gmail one)', async () => {
    await setup();
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    fireEvent.click(await screen.findByRole('button', { name: /Blank bucket/ }));
    expect((within(await screen.findByTestId('bucket-inboxes')).getByTestId('inbox-picker') as HTMLSelectElement).value).toBe('src-work');
  });
  it('an unbound bucket can be bound to one inbox from its editor', async () => {
    const t = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Cold pitches' }));
    await screen.findByRole('dialog');
    fireEvent.change(within(await screen.findByTestId('bucket-inboxes')).getByTestId('inbox-picker'), { target: { value: 'src-personal' } });
    fireEvent.click(dialog().getByRole('button', { name: 'Remove Draft a polite decline' })); // that step needs reply text, which is written on the Mac
    fireEvent.click(dialog().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await readBuckets(t.client)).buckets.find(b => b.id === 'b-cold')?.sourceIds).toEqual(['src-personal']);
  });
  it('a new bucket cannot be saved with no inbox, and says why', async () => {
    const t = await setup({}, 'src-personal');
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    fireEvent.click(await screen.findByRole('button', { name: /Blank bucket/ }));
    fireEvent.change(await screen.findByTestId('inbox-picker'), { target: { value: '' } });
    fireEvent.change(dialog().getByLabelText('Bucket name'), { target: { value: 'Orphan' } });
    fireEvent.change(screen.getByTestId('inbox-picker'), { target: { value: '' } });
    expect(dialog().getByText('Pick an inbox')).toBeTruthy();
    expect((dialog().getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(writes(t.calls)).toHaveLength(0);
  });
  it('a template starts on the filtered inbox', async () => {
    await setup({}, 'src-broken');
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    const sheet = within(await screen.findByRole('dialog'));
    const template = sheet.getAllByRole('button').find(b => b.textContent?.includes('Newsletters'));
    expect(template).toBeTruthy();
    fireEvent.click(template!);
    expect((within(await screen.findByTestId('bucket-inboxes')).getByTestId('inbox-picker') as HTMLSelectElement).value).toBe('src-broken');
  });
});
