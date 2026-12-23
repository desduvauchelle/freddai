import { describe, expect, it, vi } from 'vitest';
import { cardStatus, parseReviewCall, rowReviews, type Review } from './callbackStatus';
import { groupTranscript } from './transcript';

const acc: Review = { outcome: 'accepted' }, notMet: Review = { outcome: 'not_met' }, needs: Review = { outcome: 'needs_user', userQuestion: 'Ok?' };
const s = (o: Parameters<typeof cardStatus>[0]) => { const r = cardStatus(o); return [r.key, r.label, r.tone]; };

describe('cardStatus', () => {
  it.each([
    ['failed', 'Failed', 'danger'], ['expired', 'Overdue', 'warning'], ['interrupted', 'Interrupted', 'neutral'], ['stopped', 'Stopped', 'neutral'],
    ['waiting', 'Waiting', 'neutral'], ['blocked', 'Blocked', 'danger'], ['missing', 'Unavailable', 'neutral'], ['mystery', 'Update', 'neutral'],
  ])('thread state %s wins over everything else', (state, label, tone) => {
    for (const review of [undefined, acc, notMet, needs]) {
      const r = cardStatus({ state, cardStatus: 'DONE', replyStatus: 'DECISION NEEDED', review });
      expect([r.label, r.tone]).toEqual([label, tone]);
    }
  });
  it('handed over beats every status line: a stopped thread whose work moved on is not a blocker for the owner', () => {
    for (const st of ['DONE', 'BLOCKED', 'DECISION NEEDED', 'NEEDS YOUR CHECK', 'RESEARCH ONLY', null])
      expect(s({ state: 'done', cardStatus: st, replyStatus: st, review: { outcome: 'superseded' } })).toEqual(['handed_over', 'Handed over', 'neutral']);
    expect(s({ state: 'failed', cardStatus: 'BLOCKED', review: { outcome: 'superseded' } })).toEqual(['failed', 'Failed', 'danger']);
  });
  it('a superseded review only counts when the host took it', () => {
    const call = (id: string, outcome: string) => ({ id: 'c-' + id, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name: 'mcp__freddai__freddai_review_result', input: { id: 'todo', outcome, outcome_line: 'Moved.', superseded_by: 'new' } }) });
    const result = (id: string, body: object, failed = false) => ({ id: 'r-' + id, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(body), ...(failed ? { is_error: true } : {}) }) });
    const review = (messages: { id: string; role: string; text: string }[]) => {
      const items = groupTranscript(messages as never);
      return rowReviews(items, items.map((_, i) => i), ['old'])[0]?.outcome;
    };
    expect(review([call('a', 'superseded'), result('a', { ok: true, outcome: 'superseded' })])).toBe('superseded');
    expect(review([call('a', 'superseded'), result('a', { ok: false, error: 'Cannot supersede: thread new was not found.' })])).toBeUndefined();
    expect(review([call('a', 'superseded'), result('a', { error: 'x' }, true)])).toBeUndefined();
    expect(review([call('a', 'superseded')])).toBeUndefined();
    // The refused `accepted` attempts before it do not matter; a refused superseded leaves the earlier verdict.
    expect(review([call('a', 'accepted'), result('a', { ok: false }), call('b', 'superseded'), result('b', { ok: true })])).toBe('superseded');
    expect(review([call('a', 'needs_user'), result('a', { ok: true }), call('b', 'superseded'), result('b', { ok: false })])).toBe('needs_user');
    const codex = (ok: boolean) => [{ id: 'm', role: 'tool', text: JSON.stringify({ type: 'mcpToolCall', id: 'x', server: 'freddai', tool: 'freddai_review_result', status: 'completed', arguments: { id: 'todo', outcome: 'superseded', outcome_line: 'Moved.' }, result: { structuredContent: { ok } } }) }];
    expect(review(codex(true))).toBe('superseded');
    expect(review(codex(false))).toBeUndefined();
  });
  it('sent back beats every status line', () => {
    for (const st of ['DONE', 'BLOCKED', 'DECISION NEEDED', 'NEEDS YOUR CHECK', 'RESEARCH ONLY', null])
      expect(s({ state: 'done', cardStatus: st, review: notMet })).toEqual(['sent_back', 'Sent back', 'warning']);
  });
  it.each([
    ['BLOCKED', 'Blocked', 'danger'], ['DECISION NEEDED', 'Decision needed', 'decision'], ['NEEDS YOUR CHECK', 'Needs your check', 'check'],
  ])('%s beats an accepted or needs_user review', (st, label, tone) => {
    for (const review of [undefined, acc, needs]) {
      expect(s({ state: 'done', cardStatus: st, review })).toEqual([expect.any(String), label, tone]);
      expect(s({ state: 'done', replyStatus: st, review })).toEqual([expect.any(String), label, tone]);
    }
  });
  it('is case and whitespace insensitive', () => {
    expect(cardStatus({ state: 'done', cardStatus: '  needs   your check ' }).label).toBe('Needs your check');
  });
  it('the reply status overrides the card snapshot', () => {
    expect(cardStatus({ state: 'done', cardStatus: 'DONE', replyStatus: 'DECISION NEEDED' }).label).toBe('Decision needed');
    expect(cardStatus({ state: 'done', cardStatus: 'BLOCKED', replyStatus: 'DONE', review: acc }).label).toBe('Completed');
    expect(cardStatus({ state: 'done', cardStatus: 'BLOCKED', replyStatus: ' ' }).label).toBe('Blocked');
  });
  it('needs_user with a question is a decision, without one a check, when nothing louder applies', () => {
    for (const st of [null, 'DONE']) {
      expect(s({ state: 'done', cardStatus: st, review: needs })).toEqual(['decision', 'Decision needed', 'decision']);
      expect(s({ state: 'done', cardStatus: st, review: { outcome: 'needs_user' } })).toEqual(['check', 'Needs your check', 'check']);
    }
  });
  it('research only, unless a review needs the user', () => {
    expect(s({ state: 'done', cardStatus: 'RESEARCH ONLY' })).toEqual(['research', 'Research only', 'info']);
    expect(s({ state: 'done', cardStatus: 'RESEARCH ONLY', review: acc })[1]).toBe('Research only');
    expect(s({ state: 'done', cardStatus: 'RESEARCH ONLY', review: needs })[1]).toBe('Decision needed');
  });
  it('Completed only when the review accepted it', () => {
    expect(s({ state: 'done', review: acc })).toEqual(['completed', 'Completed', 'success']);
    expect(s({ state: 'done', cardStatus: 'DONE', review: acc })[1]).toBe('Completed');
    for (const o of [{ state: 'done' }, { state: 'done', cardStatus: 'DONE' }, { state: 'done', replyStatus: 'DONE' }, { state: 'done', review: needs }, { state: 'done', review: notMet }, { state: 'failed', review: acc }])
      if (!('review' in o) || o.review !== acc) expect(cardStatus(o).label).not.toBe('Completed');
  });
  it('DONE without a review is not reviewed; nothing at all is just finished', () => {
    expect(s({ state: 'done', cardStatus: 'DONE' })).toEqual(['done_unreviewed', 'Done, not reviewed', 'neutral']);
    expect(s({ state: 'done', replyStatus: 'DONE' })[1]).toBe('Done, not reviewed');
    expect(s({ state: 'done' })).toEqual(['finished', 'Finished', 'neutral']);
    expect(s({ state: 'done', cardStatus: 'SOMETHING ELSE' })[1]).toBe('Finished');
  });
});

const call = (id: string, name: string, input: unknown, toolId = 'tu-' + id) => JSON.stringify({ type: 'tool_use', id: toolId, name, input, caller: { type: 'direct' } });
describe('parseReviewCall', () => {
  it('reads the real tool_use shape, with or without the MCP prefix', () => {
    const input = { id: 'todo-1', outcome: 'needs_user', outcome_line: ' Auth is fixed. ', user_question: 'Retry in the app?', verification: [] };
    for (const name of ['mcp__freddai__freddai_review_result', 'freddai_review_result'])
      expect(parseReviewCall(call('1', name, input))).toMatchObject({ toolUseId: 'tu-1', todoId: 'todo-1', selfContained: false, review: { outcome: 'needs_user', outcomeLine: 'Auth is fixed.', userQuestion: 'Retry in the app?' } });
  });
  it('ignores other tools, bad outcomes and non-JSON', () => {
    expect(parseReviewCall(call('1', 'mcp__freddai__freddai_read_thread', { outcome: 'accepted' }))).toBeNull();
    expect(parseReviewCall(call('1', 'freddai_review_result', { outcome: 'maybe' }))).toBeNull();
    expect(parseReviewCall('freddai_review_result plain text review_result')).toBeNull();
  });
});

describe('parseReviewCall: other stored shapes', () => {
  const args = { id: 'todo-9', outcome: 'needs_user', outcome_line: 'Apple rejected "CloudKit" registration.', user_question: 'Can you unlock the Mac?\nThen retry?', verification: [{ requirement: 'r', status: 'unclear', evidence: 'e' }] };
  const pretty = (extra: Record<string, unknown>) => JSON.stringify({ type: 'mcpToolCall', server: 'freddai', tool: 'freddai_review_result', status: 'completed', ...extra }, null, 2);
  const mcp = (head: string) => JSON.stringify({ type: 'mcpToolCall', id: 'exec-1', status: 'completed', server: 'freddai', tool: 'freddai_review_result', preview_head: head, preview_tail: '"thread":"th-1"' });
  it('Codex mcpToolCall with the whole call in preview_head', () => {
    const head = pretty({ id: 'exec-1', arguments: args, result: { content: [{ type: 'text', text: '{"ok":true}' }] } });
    expect(parseReviewCall(mcp(head), 'm1')).toEqual({ toolUseId: 'exec-1', todoId: 'todo-9', selfContained: true,
      review: { outcome: 'needs_user', outcomeLine: 'Apple rejected "CloudKit" registration.', userQuestion: 'Can you unlock the Mac?\nThen retry?' } });
  });
  it('truncated preview_head: fields are read with tolerant regexes', () => {
    const head = pretty({ id: 'exec-1', arguments: args, result: { content: [{ type: 'text', text: 'x'.repeat(3000) }] } }).slice(0, 1500);
    expect(() => JSON.parse(head)).toThrow();
    expect(parseReviewCall(mcp(head))?.review).toEqual({ outcome: 'needs_user', outcomeLine: 'Apple rejected "CloudKit" registration.', userQuestion: 'Can you unlock the Mac?\nThen retry?' });
    const cut = head.slice(0, head.indexOf('"user_question"') + 30);
    expect(parseReviewCall(mcp(cut))?.review.outcome).toBe('needs_user');
    expect(parseReviewCall(mcp(cut))?.review.userQuestion).toBeUndefined();
  });
  it('an oversized tool_use stored as name + preview_head with "input"', () => {
    const head = JSON.stringify({ type: 'tool_use', id: 'tu', name: 'mcp__freddai__freddai_review_result', input: { id: 'todo-2', outcome: 'accepted', outcome_line: 'Done.', verification: [] } }, null, 2).slice(0, 200);
    const raw = JSON.stringify({ type: 'tool_use', id: 'tu', name: 'mcp__freddai__freddai_review_result', preview_head: head.replace('"input"', '"input"') });
    expect(parseReviewCall(raw)).toMatchObject({ todoId: 'todo-2', review: { outcome: 'accepted', outcomeLine: 'Done.' } });
  });
  it('Codex function call with arguments as a JSON string', () => {
    const raw = JSON.stringify({ type: 'function_call', name: 'freddai_review_result', arguments: JSON.stringify(args) });
    expect(parseReviewCall(raw)?.review.outcome).toBe('needs_user');
  });
  it('does not mistake a shell command or a result for a call; warns once per message when the outcome is unreadable', () => {
    expect(parseReviewCall(JSON.stringify({ type: 'commandExecution', command: 'grep freddai_review_result x' }))).toBeNull();
    expect(parseReviewCall(JSON.stringify({ type: 'tool_use', name: 'ToolSearch', input: { query: 'select:mcp__freddai__freddai_review_result' } }))).toBeNull();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = mcp('{ "arguments": { "id": "t", "outc');
    expect(parseReviewCall(bad, 'msg-x')).toBeNull();
    expect(parseReviewCall(bad, 'msg-x')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('chief.review_call_unparsed');
    warn.mockRestore();
  });
  it('rowReviews matches a self-contained Codex record to its target by the thread it echoes', () => {
    const m = (id: string, text: string) => ({ id, role: 'tool', text, callback: { id: 'c', targets: [] } });
    const items = groupTranscript([m('a', JSON.stringify({ type: 'mcpToolCall', tool: 'freddai_review_result', preview_head: pretty({ arguments: { id: 'x', outcome: 'accepted' } }) + ' thread th-2' }))]);
    expect(rowReviews(items, [0], ['th-1', 'th-2'])[1]?.outcome).toBe('accepted');
    expect(rowReviews(items, [0], ['th-1', 'th-2'])[0]).toBeUndefined();
  });
});

describe('rowReviews', () => {
  const tool = (id: string, text: string) => ({ id, role: 'tool', text, callback: { id: 'c', targets: [] } });
  const row = (msgs: ReturnType<typeof tool>[]) => { const items = groupTranscript(msgs); return { items, indices: items.map((_, i) => i) }; };
  it('single target: the last review call in the row', () => {
    const { items, indices } = row([tool('a', call('1', 'freddai_review_result', { outcome: 'not_met' })), tool('b', call('2', 'mcp__freddai__freddai_review_result', { outcome: 'accepted' }))]);
    expect(rowReviews(items, indices, ['t1'])).toEqual([{ outcome: 'accepted', outcomeLine: undefined, userQuestion: undefined }]);
  });
  it('no review call: undefined', () => {
    const { items, indices } = row([tool('a', JSON.stringify({ type: 'tool_use', name: 'Bash', input: {} }))]);
    expect(rowReviews(items, indices, ['t1'])).toEqual([undefined]);
  });
  it('several targets: matched through the tool result that echoes the to-do thread; unmatched calls are dropped', () => {
    const result = (tu: string, thread: string) => JSON.stringify({ type: 'tool_result', tool_use_id: tu, preview_head: `{"todo":{"id":"x","thread":"${thread}"}}` });
    const { items, indices } = row([
      tool('a', call('1', 'freddai_review_result', { id: 'x', outcome: 'accepted' })), tool('r1', result('tu-1', 'thread-b')),
      tool('c', call('2', 'freddai_review_result', { id: 'y', outcome: 'not_met' })),
    ]);
    const out = rowReviews(items, indices, ['thread-a', 'thread-b']);
    expect(out[0]).toBeUndefined();
    expect(out[1]?.outcome).toBe('accepted');
  });
});
