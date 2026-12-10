// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createFixtureClient } from '../fixture-client';
import type { CompanionClient, CompanionSnapshot } from '../companion';
import { ScoutScreen } from './ScoutScreen';

afterEach(cleanup);
const snapshotOf = (client: CompanionClient) => client.snapshot(new AbortController().signal);

describe('ScoutScreen', () => {
  it('shows the five tabs in order, each loading through the client', async () => {
    const client = createFixtureClient();
    render(<ScoutScreen client={client} snapshot={await snapshotOf(client)} onBack={() => {}} />);
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Inflow', 'Feed', 'Overview', 'Buckets', 'Sources']);
    expect(await screen.findByRole('region', { name: 'Client requests' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
    expect(await screen.findByText('Add a mail account in Freddai on your Mac')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Buckets' }));
    expect(await screen.findByText('Client requests')).toBeTruthy();
  });
  it('opens on the requested tab', async () => {
    const client = createFixtureClient();
    render(<ScoutScreen client={client} snapshot={await snapshotOf(client)} initialTab="feed" onBack={() => {}} />);
    expect(await screen.findByTestId('feed-post-f-1')).toBeTruthy();
  });
  it('shows the update message instead of tabs when the Mac does not offer Scout', async () => {
    const client = createFixtureClient();
    const snapshot: CompanionSnapshot = { ...(await snapshotOf(client)), hostCapabilities: {} };
    render(<ScoutScreen client={client} snapshot={snapshot} onBack={() => {}} />);
    expect(screen.getByText('Update Freddai on your Mac to use Scout.')).toBeTruthy();
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
  });
  it('shows the real error message when a load fails', async () => {
    const client = { ...createFixtureClient(), scout: async () => { throw new Error('Gmail refused: token expired'); } } as unknown as CompanionClient;
    render(<ScoutScreen client={client} snapshot={{ ...(await snapshotOf(createFixtureClient())) }} onBack={() => {}} />);
    await waitFor(() => expect(screen.getAllByRole('alert').map(a => a.textContent)).toContain('Gmail refused: token expired'));
    // The inbox list failed too: said loudly, with the Mac's text, not hidden.
    expect(screen.getAllByRole('alert').some(a => a.textContent?.includes('Could not load your inboxes: Gmail refused: token expired'))).toBe(true);
  });
});
