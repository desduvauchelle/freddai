// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FeedTab } from './FeedTab';
import { scoutTestClient, type Intercepts } from './test-helpers';

afterEach(cleanup);
async function open(intercepts: Intercepts = {}) {
  const t = scoutTestClient(intercepts);
  render(<FeedTab client={t.client} snapshot={await t.snapshot()} />);
  return t;
}
describe('FeedTab', () => {
  it('shows sender, subject, summary, highlights and time of each post', async () => {
    await open();
    const post = await screen.findByTestId('feed-post-f-1');
    expect(within(post).getByText('The Neuron')).toBeTruthy();
    expect(within(post).getByText('This week in AI')).toBeTruthy();
    expect(within(post).getByText(/Ten launches this week/)).toBeTruthy();
    expect(within(post).getAllByText('Key point one').length).toBe(1);
    expect(post.textContent).toMatch(/neuron\.example · 2h/);
  });

  it('loads the next page with the before cursor', async () => {
    const t = scoutTestClient();
    const base = t.client.scout!;
    const client = { ...t.client, scout: (op: string, input?: unknown) => base(op as never, op === 'scout_feed_list' ? { ...(input as object), limit: 2 } : input) } as typeof t.client;
    const seen: unknown[] = [];
    const tracked = { ...client, scout: (op: string, input?: unknown) => { if (op === 'scout_feed_list') seen.push(input); return client.scout!(op as never, input); } } as typeof t.client;
    render(<FeedTab client={tracked} snapshot={await t.snapshot()} />);
    await screen.findByTestId('feed-post-f-2');
    expect(screen.queryByTestId('feed-post-f-3')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByTestId('feed-post-f-4');
    expect(screen.getByTestId('feed-post-f-3')).toBeTruthy();
    expect(seen[1]).toMatchObject({ before: 'f-2' });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByTestId('feed-post-f-5');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
  });

  it('opens the source mail read-only in the detail sheet', async () => {
    await open();
    fireEvent.click(await screen.findByRole('button', { name: /open email from the neuron/i }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Email')).toBeTruthy();
    await waitFor(() => expect(dialog.querySelector('iframe')).toBeTruthy());
    expect(within(dialog).queryByRole('button', { name: /approve|ignore|not now/i })).toBeNull();
  });

  it('shows the desktop empty wording', async () => {
    await open({ scout_feed_list: async () => ({ entries: [] }) });
    expect(await screen.findByText('Nothing in your Feed yet')).toBeTruthy();
    expect(screen.getByText('Add a Feed step to a bucket to see emails here.')).toBeTruthy();
  });

  it('shows the Mac\'s error with a Retry when the feed fails to load', async () => {
    await open({ scout_feed_list: async () => { throw new Error('Feed store is locked'); } });
    expect((await screen.findByTestId('feed-load-error')).textContent).toContain('Feed store is locked');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('shows the error of a failed second page without losing the first', async () => {
    let n = 0;
    await open({ scout_feed_list: async (_i, next) => { if (++n === 1) return { entries: (await next() as { entries: unknown[] }).entries.slice(0, 2), nextBefore: 'f-2' }; throw new Error('older page unavailable'); } });
    await screen.findByTestId('feed-post-f-2');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect((await screen.findByTestId('feed-more-error')).textContent).toContain('older page unavailable');
    expect(screen.getByTestId('feed-post-f-1')).toBeTruthy();
  });
});
