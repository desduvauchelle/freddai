import { createFixtureClient } from '../../fixture-client';
import type { CompanionClient, CompanionSnapshot } from '../../companion';
import type { Proposal } from '../../../desktop/scout/auto-api';
import type { ScoutOperation } from '../types';

type Next = () => Promise<unknown>;
export type Intercepts = Partial<Record<ScoutOperation, (input: Record<string, unknown>, next: Next) => Promise<unknown>>>;

/** The offline fixture client with some Scout operations replaced. Every call is recorded in `calls`. */
export function scoutTestClient(intercepts: Intercepts = {}) {
  const base = createFixtureClient();
  const calls: { op: ScoutOperation; input: Record<string, unknown> }[] = [];
  const client = {
    ...base,
    scout: async (op: ScoutOperation, input?: unknown) => {
      const params = (input ?? {}) as Record<string, unknown>;
      calls.push({ op, input: params });
      const next: Next = () => base.scout!(op, input);
      return intercepts[op] ? intercepts[op]!(params, next) : next();
    },
  } as unknown as CompanionClient;
  return { client, calls, snapshot: () => client.snapshot(new AbortController().signal) as Promise<CompanionSnapshot> };
}

/** A pending proposal that sends mail, filed on the fixture's "Quote follow-up" item. */
export const SEND_PROPOSAL: Proposal = {
  id: 'p-send', request_id: 'req-p-send', issue_id: 'iss-p-send', bucket_id: 'b-clients', bucket_revision: 'rev', item_id: 'gmail:src-work:d4e5f6a1b2c3', evidence: [],
  actions: [{ step_id: 's1', kind: 'send', tool: 'Gmail send', support: 'enforced', account: 'denis@lucyweb.example', destination: 'maya@acme.example', args: { to: ['maya@acme.example'], subject: 'Re: Quote follow-up', body: 'Thanks Maya, quote attached.' }, args_hash: 'h' }],
  stop_reason: null, state: 'pending', created_at: Date.now() - 5 * 60_000, decided_at: null, approved_revision: null, run_thread: null, results: [],
};

/** A pending send whose draft the Mac sent without a recipient: the phone cannot show what would go out. */
export const UNREADABLE_SEND_PROPOSAL: Proposal = {
  ...SEND_PROPOSAL, id: 'p-nodraft', request_id: 'req-p-nodraft', issue_id: 'iss-p-nodraft',
  actions: [{ ...SEND_PROPOSAL.actions[0]!, args: {} }],
};

/** Adds `extra` to the host's pending proposals. */
export const withPending = (extra: Proposal[]): Intercepts => ({
  scout_auto_proposals: async (input, next) => {
    const r = await next() as { proposals: Proposal[] };
    return input.state === 'pending' ? { proposals: [...r.proposals, ...extra] } : r;
  },
});

/** An in-memory stand-in for localStorage; `data` shows what was stored under which key. */
export function memoryStore(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v; } };
}
