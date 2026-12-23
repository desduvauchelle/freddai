// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { InflowTab } from './InflowTab';
import { scoutTiming } from '../components/use-proposal-actions';
import { scoutTestClient, SEND_PROPOSAL, type Intercepts } from './test-helpers';
import type { Proposal } from '../../../desktop/scout/auto-api';

afterEach(cleanup);
beforeEach(() => { scoutTiming.pollDelays = [1, 1, 1]; });

const WHY = 'the email no longer exists at the provider';
/** A deferral that ended without running: stale, waiting steps skipped with "Not run: <why>", held_reason = why. */
const ENDED: Proposal = {
  ...SEND_PROPOSAL, id: 'p-ended', request_id: 'req-p-ended', issue_id: 'iss-p-ended', state: 'stale', held_reason: WHY,
  actions: [{ step_id: 'a1', kind: 'archive', tool: 'Gmail archive', support: 'enforced', account: 'denis@lucyweb.example', destination: 'inbox', args: {}, args_hash: 'h' }],
  results: [{ step_id: 'a1', claim_id: null, state: 'skipped', error: `Not run: ${WHY}` }],
};
const withStale = (extra: Proposal[]): Intercepts => ({
  scout_auto_proposals: async (input, next) => {
    const r = await next() as { proposals: Proposal[] };
    return input.state === 'stale' ? { proposals: [...r.proposals, ...extra] } : r;
  },
});

describe('InflowTab: a read deferral that ended without running', () => {
  it('shows Not run with the host reason, under Handled, with no Approve, Ignore or re-approval banner', async () => {
    const t = scoutTestClient(withStale([ENDED]));
    render(<InflowTab client={t.client} snapshot={await t.snapshot()} />);
    const row = await screen.findByTestId('proposal-p-ended');
    expect(row.textContent).toContain('Not run');
    expect(within(row).getByTestId('not-run-reason').textContent).toBe(`Not run: ${WHY}`);
    expect(within(row).queryByRole('button', { name: /Approve|Ignore|Not now|Retry|Undo/ })).toBeNull();
    expect(row.textContent).not.toContain('Out of date');
    expect(within(screen.getByRole('region', { name: 'Handled' })).getByTestId('proposal-p-ended')).toBeTruthy();
  });
});
