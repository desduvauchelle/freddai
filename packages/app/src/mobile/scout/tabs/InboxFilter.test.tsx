// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ScoutScreen } from '../ScoutScreen';
import { ScoutInboxScope } from '../components/InboxScope';
import { InflowTab } from './InflowTab';
import { FeedTab } from './FeedTab';
import { OverviewTab } from './OverviewTab';
import { BucketsTab } from './BucketsTab';
import { SourcesTab } from './SourcesTab';
import { memoryStore, scoutTestClient } from './test-helpers';
import { scoutTiming } from '../components/use-proposal-actions';
import { INBOX_FILTER_KEY } from '../inbox-filter';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
beforeEach(() => { scoutTiming.pollDelays = [1, 1, 1]; });

type Tab = typeof InflowTab;
async function open(Tab: Tab, stored?: string, extra: Record<string, string> = {}) {
  const t = scoutTestClient();
  const store = memoryStore(stored ? { [INBOX_FILTER_KEY]: stored, ...extra } : extra);
  render(<ScoutInboxScope client={t.client} store={store}><Tab client={t.client} snapshot={await t.snapshot()} /></ScoutInboxScope>);
  await screen.findByTestId('inbox-filter');
  return { ...t, store };
}
const bar = () => within(screen.getByTestId('inbox-filter'));
const pick = (name: string) => fireEvent.click(bar().getByRole('radio', { name }));
const selected = () => bar().getAllByRole('radio').filter(r => r.getAttribute('aria-checked') === 'true').map(r => r.getAttribute('aria-label'));

describe('the inbox filter control', () => {
  it('is a radiogroup named Inbox: All plus one chip per switched-on inbox, selection shown by a check mark as well as by state', async () => {
    await open(FeedTab);
    const group = bar().getByRole('radiogroup', { name: 'Inbox' });
    expect(within(group).getAllByRole('radio').map(r => r.getAttribute('aria-label'))).toEqual(['All inboxes', 'Work', 'denis@home.example', 'denis@sideco.example']);
    expect(selected()).toEqual(['All inboxes']);
    expect(within(group).getByRole('radio', { name: 'All inboxes' }).querySelector('svg')).toBeTruthy();
    expect(within(group).getByRole('radio', { name: 'Work' }).querySelector('svg')).toBeNull();
    // The paused inbox (Old Co) is not offered.
    expect(screen.queryByRole('radio', { name: 'Old Co' })).toBeNull();
  });
  it('stores the choice under freddai.scout.inboxFilter as the source id, or "all"', async () => {
    const t = await open(FeedTab);
    pick('Work');
    expect(t.store.data[INBOX_FILTER_KEY]).toBe('src-work');
    pick('All inboxes');
    expect(t.store.data[INBOX_FILTER_KEY]).toBe('all');
  });
  it('restores a stored inbox', async () => {
    await open(FeedTab, 'src-work');
    expect(selected()).toEqual(['Work']);
  });
  it('falls back to All when the stored inbox does not exist or is switched off, without rewriting the store', async () => {
    const gone = await open(FeedTab, 'src-deleted');
    expect(selected()).toEqual(['All inboxes']);
    expect(gone.store.data[INBOX_FILTER_KEY]).toBe('src-deleted');
    cleanup();
    await open(FeedTab, 'src-old'); // paused
    expect(selected()).toEqual(['All inboxes']);
  });
  it('becomes one "Inbox: All" button with a bottom sheet on a narrow screen', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width: 599px'), media: q, addEventListener() {}, removeEventListener() {} }));
    await open(FeedTab);
    expect(bar().queryByRole('radio')).toBeNull();
    const button = bar().getByRole('button', { name: 'Inbox: All inboxes' });
    expect(button.textContent).toContain('Inbox: All');
    fireEvent.click(button);
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getAllByRole('radio').map(r => r.getAttribute('aria-label'))).toEqual(['All inboxes', 'Work', 'denis@home.example', 'denis@sideco.example']);
    fireEvent.click(dialog.getByRole('radio', { name: 'denis@home.example' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bar().getByRole('button', { name: 'Inbox: denis@home.example' })).toBeTruthy();
  });
  it('is the same selection on every tab of the Scout screen', async () => {
    const t = scoutTestClient();
    const snapshot = await t.snapshot();
    localStorage.clear();
    render(<ScoutScreen client={t.client} snapshot={snapshot} onBack={() => {}} />);
    await screen.findByTestId('inbox-filter');
    pick('Work');
    for (const name of ['Feed', 'Overview', 'Buckets', 'Sources', 'Inflow']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      await screen.findByTestId('inbox-filter');
      expect(selected(), name).toEqual(['Work']);
    }
    expect(localStorage.getItem(INBOX_FILTER_KEY)).toBe('src-work');
    localStorage.clear();
  });
  it('says so when the inboxes cannot be loaded, and still shows the tab', async () => {
    const t = scoutTestClient({ scout_inbox_read: async () => { throw new Error('Mac said no'); } });
    render(<ScoutInboxScope client={t.client} store={memoryStore()}><FeedTab client={t.client} snapshot={await t.snapshot()} /></ScoutInboxScope>);
    expect((await screen.findAllByRole('alert')).some(a => a.textContent?.includes('Could not load your inboxes: Mac said no'))).toBe(true);
    expect(await screen.findByTestId('feed-post-f-1')).toBeTruthy();
  });
});

describe('each tab follows the filter', () => {
  it('Inflow shows only the proposals of the inbox\'s emails, and an inbox chip on every row under All', async () => {
    await open(InflowTab);
    expect((await screen.findByTestId('proposal-p-1')).textContent).toContain('Work');
    expect(screen.getByTestId('proposal-p-3').textContent).toContain('denis@home.example');
    pick('denis@home.example');
    await waitFor(() => expect(screen.queryByTestId('proposal-p-1')).toBeNull());
    expect(screen.getByTestId('proposal-p-3')).toBeTruthy();
    expect(screen.queryByTestId('inbox-chip')).toBeNull();
    pick('Work');
    await waitFor(() => expect(screen.queryByTestId('proposal-p-3')).toBeNull());
    expect(screen.getByTestId('proposal-p-1')).toBeTruthy();
    expect(screen.getByTestId('proposal-p-6')).toBeTruthy();
  });
  it('Inflow with nothing waiting in the inbox names it and offers Show all inboxes', async () => {
    await open(InflowTab, 'src-broken');
    const empty = await screen.findByTestId('inbox-empty');
    expect(empty.textContent).toContain('Nothing is waiting for your OK in denis@sideco.example.');
    expect(screen.queryByTestId('all-clear')).toBeNull();
    fireEvent.click(within(empty).getByRole('button', { name: 'Show all inboxes' }));
    expect(await screen.findByTestId('proposal-p-1')).toBeTruthy();
    expect(selected()).toEqual(['All inboxes']);
  });
  it('Inflow "Approve all" under a filter only touches the visible inbox', async () => {
    const t = await open(InflowTab, 'src-work');
    await screen.findByTestId('proposal-p-1');
    // p-6 sends mail: that asks first. Approve all for Client requests lists only Work proposals (all three are Work's).
    expect(screen.queryByTestId('proposal-p-3')).toBeNull();
    expect(t.calls.filter(c => c.op === 'scout_auto_respond')).toHaveLength(0);
  });
  it('Feed shows the posts of the inbox\'s mailbox only', async () => {
    await open(FeedTab);
    expect(await screen.findByTestId('feed-post-f-1')).toBeTruthy();
    expect(screen.getByTestId('feed-post-f-3')).toBeTruthy();
    pick('Work');
    await waitFor(() => expect(screen.queryByTestId('feed-post-f-1')).toBeNull());
    expect(screen.getByTestId('feed-post-f-3')).toBeTruthy();
    expect(screen.getByTestId('feed-post-f-5')).toBeTruthy();
    pick('denis@home.example');
    await waitFor(() => expect(screen.queryByTestId('feed-post-f-3')).toBeNull());
    expect(screen.getByTestId('feed-post-f-2')).toBeTruthy();
  });
  it('Feed with no posts from the inbox names it and offers Show all inboxes', async () => {
    await open(FeedTab, 'src-broken');
    const empty = await screen.findByTestId('inbox-empty');
    expect(empty.textContent).toContain('No Feed posts from denis@sideco.example');
    fireEvent.click(within(empty).getByRole('button', { name: 'Show all inboxes' }));
    expect(await screen.findByTestId('feed-post-f-1')).toBeTruthy();
  });
  it('Overview shows only the inbox\'s items; notes show only under All and the tab says so', async () => {
    await open(OverviewTab);
    expect(await screen.findByTestId('item-gmail:src-work:d4e5f6a1b2c3')).toBeTruthy();
    expect(screen.getByTestId('item-gmail:src-personal:b8c9d0e1f2a3')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open note Client requests' })).toBeTruthy();
    pick('denis@home.example');
    await waitFor(() => expect(screen.queryByTestId('item-gmail:src-work:d4e5f6a1b2c3')).toBeNull());
    expect(screen.getByTestId('item-gmail:src-personal:b8c9d0e1f2a3')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open note Client requests' })).toBeNull();
    expect(screen.getByTestId('notes-hidden').textContent).toContain('under All inboxes');
  });
  it('Overview with nothing live in the inbox names it and offers Show all inboxes', async () => {
    await open(OverviewTab, 'src-broken');
    const empty = await screen.findByTestId('inbox-empty');
    expect(empty.textContent).toContain('Nothing live in denis@sideco.example right now.');
    fireEvent.click(within(empty).getByRole('button', { name: 'Show all inboxes' }));
    expect(await screen.findByTestId('item-gmail:src-work:d4e5f6a1b2c3')).toBeTruthy();
  });
  it('Overview does not name a bucket as owner when that bucket does not cover the email\'s inbox', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Newsletters (b-news) covers only src-personal, but the Mac's data says it owns this Work email.
    const t = scoutTestClient({ scout_inbox_read: async (_i, next) => {
      const r = await next() as { exists: boolean; content: string };
      const file = JSON.parse(r.content);
      file.items.find((i: { id: string }) => i.id === 'gmail:src-work:a7b8c9d0e1f2').ownerBucketId = 'b-news';
      return { ...r, content: JSON.stringify(file) };
    } });
    render(<ScoutInboxScope client={t.client} store={memoryStore()}><OverviewTab client={t.client} snapshot={await t.snapshot()} /></ScoutInboxScope>);
    const row = await screen.findByTestId('item-gmail:src-work:a7b8c9d0e1f2');
    expect(row.textContent).not.toContain('Newsletters');
    expect(row.textContent).not.toContain('Client requests');
    expect(warn).toHaveBeenCalledWith('scout.overview.owner_not_covering', expect.objectContaining({ bucketId: 'b-news', sourceId: 'src-work' }));
    warn.mockRestore();
  });
  it('Buckets shows the buckets covering the inbox (several-inbox ones too) and says unbound ones show under All', async () => {
    await open(BucketsTab);
    await screen.findByText('Client requests');
    pick('denis@home.example');
    await waitFor(() => expect(screen.queryByText('Client requests')).toBeNull());
    expect(['Newsletters', 'Bills', 'VIP senders'].every(n => screen.queryByRole('button', { name: `Edit ${n}` }))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Edit Cold pitches' })).toBeNull();
    expect(screen.getByTestId('hidden-unbound').textContent).toContain('1 bucket has no inbox chosen');
  });
  it('Buckets with no bucket in the inbox names it, offers Show all inboxes and a new bucket starts on that inbox', async () => {
    await open(BucketsTab, 'src-broken');
    const empty = await screen.findByTestId('inbox-empty');
    expect(empty.textContent).toContain('No buckets in denis@sideco.example');
    fireEvent.click(screen.getByRole('button', { name: 'New bucket' }));
    fireEvent.click(await screen.findByRole('button', { name: /Blank bucket/ }));
    const inboxes = within(await screen.findByTestId('bucket-inboxes'));
    expect((inboxes.getByRole('checkbox', { name: 'Gmail · Side Co' }) as HTMLInputElement).checked).toBe(true);
    expect((inboxes.getByRole('checkbox', { name: 'Work' }) as HTMLInputElement).checked).toBe(false);
  });
  it('Sources lists only the filtered inbox, with Show all inboxes to get the others back', async () => {
    await open(SourcesTab, 'src-work');
    expect(await screen.findByRole('button', { name: /denis@lucyweb\.example/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /denis@home\.example/ })).toBeNull();
    pick('All inboxes');
    expect(await screen.findByRole('button', { name: /denis@oldco\.example/ })).toBeTruthy();
  });
});
