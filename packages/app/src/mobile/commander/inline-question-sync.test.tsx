import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Proposal } from '../../desktop/commander/api';
import { createFixtureClient } from '../fixture-client';
import { MobileApp } from '../MobileApp';
import { COMMANDER_POLL_MS } from './useCommanderData';

vi.mock('../../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); localStorage.setItem('freddai.dashboard.mobileView', 'chief'); });
afterEach(() => { vi.useRealTimers(); cleanup(); vi.restoreAllMocks(); });

const proposal = (id: string, extra: Partial<Proposal> = {}): Proposal => ({
  id, tool: 'freddai_schedule_action', summary: `Fixture: ${id}`, project: 'commander', arguments: { schedule: 'fixture-schedule', action: 'run' },
  status: 'pending', result: null, error: null, thread: null, created_at: new Date().toISOString(), decided_at: null, caller_thread: 'cmd1', ...extra,
});
const cards = () => document.querySelectorAll('.proposal-questions');
const composeHasApproval = () => document.querySelector('.companion-compose-area')?.querySelector('.proposal-questions, .commander-card, .commander-approvals, [aria-label*="approval" i]');
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('a held question syncs into the Master Chief chat from the Mac', () => {
  it('new request appears on poll, vanishes when answered elsewhere, and shows at once on reopening the app', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let served: Proposal[] = [];
    const client = createFixtureClient({ commanderProposals: [] });
    vi.spyOn(client.commander!, 'proposals').mockImplementation(async () => served);
    render(<MobileApp client={client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
    await screen.findByRole('banner', { name: 'Master Chief header' });
    await flush(50);

    // 1. Empty list: no card, nothing approval-related near the composer.
    expect(cards()).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
    expect(composeHasApproval()).toBeNull();

    // 2. A fresh pending proposal appears on the next poll: exactly one Yes/No card.
    served = [proposal('held-1')];
    await flush(COMMANDER_POLL_MS + 100);
    const group = await screen.findByRole('group', { name: 'Needs your answer' });
    expect(cards()).toHaveLength(1);
    expect(group.querySelectorAll('article')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^(Yes|No)$/ }).map(b => b.textContent)).toEqual(['Yes', 'No']);
    expect(group.closest('.companion-compose-area')).toBeNull();
    expect(composeHasApproval()).toBeNull();

    // 3. Answered on another device: the card is gone and no badge or count is left anywhere.
    served = [proposal('held-1', { status: 'approved', decided_at: new Date().toISOString(), result: 'Done.' })];
    await flush(COMMANDER_POLL_MS + 100);
    expect(cards()).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Needs your answer' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Yes|No)$/ })).toBeNull();
    // The header and chat carry no badge or count (the dashboard pill is fed by the fixture's static status, not by proposals).
    const header = screen.getByRole('banner', { name: 'Master Chief header' });
    expect(header.querySelector('[data-needs], .companion-fh-badge')).toBeNull();
    expect(document.querySelector('.companion-compose-area [data-needs], .companion-compose-area .companion-fh-badge')).toBeNull();
    expect(header.closest('.commander-pill')).toBeNull();
    expect(within(header).queryByRole('status')).toBeNull();
    expect(header.textContent ?? '').not.toMatch(/need(s)? you|\bwaiting|pending approval|\d+ (pending|approval)/i);

    // 4. Reopening the app: a new pending proposal shows immediately, without waiting for the poll tick.
    served = [proposal('held-2', { summary: 'Fixture: second question' })];
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(50); });
    expect(visibility).toHaveBeenCalled();
    expect(cards()).toHaveLength(1);
    expect(screen.getByText('Fixture: second question')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^(Yes|No)$/ })).toHaveLength(2);
  });
});
