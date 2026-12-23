import { describe, expect, it } from 'vitest';
import type { Proposal } from '../../desktop/commander/api';
import { inlineProposalsFor, PROPOSAL_QUESTION_TTL_MS } from '../../conversation/inlineProposals';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const proposal = (id: string, extra: Partial<Proposal> = {}): Proposal => ({
  id, tool: 'freddai_schedule_action', summary: id, project: 'commander', arguments: {}, status: 'pending', result: null, error: null, thread: null,
  created_at: ago(60_000), decided_at: null, ...extra,
});
const ids = (list: Proposal[]) => list.map(p => p.id);

describe('inlineProposalsFor', () => {
  it('keeps only pending proposals of this conversation, oldest first', () => {
    const list = [proposal('new', { caller_thread: 't1', created_at: ago(1000) }), proposal('old', { caller_thread: 't1', created_at: ago(3_600_000) }), proposal('other', { caller_thread: 't2' }),
      proposal('done', { caller_thread: 't1', status: 'approved' }), proposal('no', { caller_thread: 't1', status: 'declined' }), proposal('bad', { caller_thread: 't1', status: 'failed' })];
    expect(ids(inlineProposalsFor(list, 't1', false, NOW))).toEqual(['old', 'new']);
    expect(ids(inlineProposalsFor(list, 't2', true, NOW))).toEqual(['other']);
  });
  it('asks a proposal with no originating conversation only in the chief main conversation', () => {
    const list = [proposal('email'), proposal('null', { caller_thread: null })];
    expect(ids(inlineProposalsFor(list, 'main', true, NOW))).toEqual(['email', 'null']);
    expect(inlineProposalsFor(list, 'other', false, NOW)).toEqual([]);
  });
  it('drops proposals older than 24 hours and keeps the one right on the limit', () => {
    const list = [proposal('edge', { caller_thread: 't', created_at: ago(PROPOSAL_QUESTION_TTL_MS) }), proposal('stale', { caller_thread: 't', created_at: ago(PROPOSAL_QUESTION_TTL_MS + 1) })];
    expect(ids(inlineProposalsFor(list, 't', true, NOW))).toEqual(['edge']);
  });
  it('ignores proposals with an unparseable or empty date instead of showing them', () => {
    const list = [proposal('nan', { caller_thread: 't', created_at: 'not a date' }), proposal('empty', { caller_thread: 't', created_at: '' }), proposal('ok', { caller_thread: 't' })];
    expect(ids(inlineProposalsFor(list, 't', true, NOW))).toEqual(['ok']);
  });
  it('returns nothing without a conversation and does not mutate its input', () => {
    const list = [proposal('b', { caller_thread: 't', created_at: ago(1000) }), proposal('a', { caller_thread: 't', created_at: ago(5000) })];
    expect(inlineProposalsFor(list, null, true, NOW)).toEqual([]);
    expect(inlineProposalsFor(list, undefined, true, NOW)).toEqual([]);
    expect(inlineProposalsFor(list, '', true, NOW)).toEqual([]);
    inlineProposalsFor(list, 't', true, NOW);
    expect(ids(list)).toEqual(['b', 'a']);
  });
});
