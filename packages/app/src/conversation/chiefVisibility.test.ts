// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../desktop/types';
import { callbackRows } from './CallbackCard';
import { chiefVisibility, mergeDuplicateRows } from './chiefVisibility';
import { parseReviewCall } from './callbackStatus';
import { groupTranscript } from './transcript';
import { chiefSays, expiredFallback, finalCompletion, heartbeat, owner, reportCheck, reviewCall, startTaskCall, THREAD, wakeRow, type ReviewShape } from './chiefFixtures';

const analyse = (messages: Message[], show = false) => {
  const items = groupTranscript(messages);
  const vis = chiefVisibility(items, callbackRows(items, true), { show });
  const textOf = (i: number) => (items[i].kind === 'tools' ? items[i].messages[0] : items[i].message).text;
  /** Callback ids that render, with the thread each lists. */
  const cards = vis.rows.flatMap((row, r) => row.callback && row.spoken && !vis.hiddenRows.has(r)
    ? [{ id: row.callback.id, threads: row.callback.targets.filter((_, t) => !vis.verdicts[r]?.keep || vis.verdicts[r]!.keep!.includes(t)).map(t => t.thread) }] : []);
  const hiddenLines = [...vis.hiddenItems.keys()].map(textOf);
  return { items, vis, cards, hiddenLines, threadsWithCards: cards.flatMap(c => c.threads) };
};
const SHAPES: ReviewShape[] = ['full', 'head', 'compacted'];

describe('screenshot sequence of the Master Chief chat', () => {
  const build = (shape: ReviewShape) => {
    const iveyA = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', shape, question: 'Deploy to production?' }], text: 'The [Ivey exclusion](freddai://thread/' + THREAD.ivey + ') passed local tests. The audit remains open.' });
    const iveyB = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', shape, question: 'Which customers stay excluded?' }], text: '**DECIDE:** Which customers stay excluded?' });
    const deskA = wakeRow({ targets: [{ thread: THREAD.desk }], review: [{ outcome: 'not_met', shape }], text: 'Sent the [Desk wireframes](freddai://thread/' + THREAD.desk + ') back for revision.' });
    const deskB = wakeRow({ targets: [{ thread: THREAD.desk }], review: [{ outcome: 'not_met', shape }], text: 'The [Desk wireframes](freddai://thread/' + THREAD.desk + ') now pass all 15 walkthroughs. Sent back again.' });
    const navExpired = expiredFallback(THREAD.nav, 'Master Chief iPhone navigation flash');
    const navAsk = wakeRow({ targets: [{ thread: THREAD.nav }], review: [{ outcome: 'needs_user', shape, question: 'Does the flash still happen?' }], text: '**Freddai is reinstalled and running on your iPhone.**' });
    const voice = [
      wakeRow({ targets: [{ thread: THREAD.voice }, { thread: THREAD.composer }], review: [{ outcome: 'accepted', shape: 'full', thread: THREAD.voice }], text: '**REQUEST:** [Improve voice calls](freddai://thread/' + THREAD.voice + ')' }),
      wakeRow({ targets: [{ thread: THREAD.voice }], review: [{ outcome: 'needs_user', shape, question: 'Keep the mic pause?' }], text: '**REQUEST:** Improve voice responsiveness' }),
      wakeRow({ targets: [{ thread: THREAD.voice }], review: [{ outcome: 'needs_user', shape, question: 'Unlock the iPad?' }], text: 'Can you unlock the iPad mini?' }),
      wakeRow({ targets: [{ thread: THREAD.voice }], review: [{ outcome: 'needs_user', shape, question: 'Keep the 450 ms pause?' }], text: '**REQUEST:** Improve voice call responsiveness' }),
    ];
    return {
      messages: [
        owner('o1', 'Can you start the iPhone reinstall?'), chiefSays('underway', 'Underway. [Freddai iPhone reinstall](freddai://thread/' + THREAD.nav + ')'),
        ...iveyA, ...deskA, ...voice[0], navExpired, ...voice[1], ...iveyB, ...deskB,
        heartbeat('hb1'), chiefSays('hb-reply', 'The [Ivey audit](freddai://thread/' + THREAD.audit + ') remains blocked pending production approval. All campaigns are paused.'),
        reportCheck('rc1', THREAD.game), chiefSays('rc-reply', 'The [game update](freddai://thread/' + THREAD.game + ') is testing gameplay controls before installation. Estimated another 10–15 minutes.'),
        ...voice[2], ...voice[3], ...navAsk, owner('o2', 'Thanks'), chiefSays('direct', 'You are welcome.'),
      ],
    };
  };
  it.each(SHAPES)('shows only the decision cards, hides routine rows and lines, keeps direct answers (%s review records)', shape => {
    const { messages } = build(shape);
    const { vis, cards, hiddenLines, threadsWithCards } = analyse(messages);
    // One decision per thread: Ivey (the later one), voice (the last one), nav (after the expired fallback); Desk wireframes: nothing.
    expect(threadsWithCards.sort()).toEqual([THREAD.ivey, THREAD.nav, THREAD.voice].sort());
    expect(cards).toHaveLength(3);
    expect(vis.stats.hidden).toMatchObject({ routine: 3, routine_notice: 2 });   // desk x2, expired fallback
    expect(vis.stats.hidden.superseded).toBe(1 + 3);                               // ivey A; voice rows 1-3
    expect(hiddenLines.join('\n')).toContain('remains blocked pending production approval');
    expect(hiddenLines.join('\n')).toContain('10–15 minutes');
    const rendered = new Set(vis.rows.flatMap((row, r) => vis.hiddenRows.has(r) ? [] : row.indices));
    const idx = (id: string) => analyse(messages).items.findIndex(i => (i.kind === 'tools' ? i.messages[0] : i.message).id === id);
    for (const id of ['o1', 'underway', 'o2', 'direct']) expect(rendered.has(idx(id)), id).toBe(true);
    expect(vis.hiddenItems.has(idx('underway'))).toBe(false);
  });
  it('keeps the same cards when review records were compacted by the host and the host fix put the verdict back', () => {
    const full = analyse(build('full').messages).vis.visibleCardIds.length;
    expect(analyse(build('compacted').messages).vis.visibleCardIds).toHaveLength(full);
  });
  it('a record the host stripped of its arguments cannot be read: the row is routine unless the reply says otherwise (loud: chief.review_call_unparsed)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const msgs = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', shape: 'stripped', question: 'q' }], text: 'Awaiting your call on the rollout.' });
    expect(analyse(msgs).cards).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith('chief.review_call_unparsed', expect.anything());
    const said = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', shape: 'stripped' }], text: '**STATUS: DECISION NEEDED**\n\n**DECIDE:** Roll out now?' });
    expect(analyse(said).cards).toHaveLength(1);
    warn.mockRestore();
  });
  it('two targets: the card lists only the thread it is the latest card for', () => {
    const msgs = [
      ...wakeRow({ targets: [{ thread: THREAD.voice }, { thread: THREAD.composer }], review: [{ outcome: 'not_met', shape: 'full', thread: THREAD.voice, todo: 't1' }, { outcome: 'accepted', shape: 'full', thread: THREAD.composer, todo: 't2' }], text: 'Both finished.' }),
      ...wakeRow({ targets: [{ thread: THREAD.voice }], review: [{ outcome: 'needs_user', question: 'q?' }], text: 'Question for you.' }),
    ];
    const { cards, vis } = analyse(msgs);
    expect(cards.map(c => c.threads)).toEqual([[THREAD.composer], [THREAD.voice]]);
    expect(vis.verdicts[0]).toMatchObject({ kinds: ['routine', 'final'], keep: [1] });
  });
});

describe('plain routine lines', () => {
  it('keeps a heartbeat or report-check reply that asks the owner something or reports a blocker', () => {
    const msgs = [
      heartbeat('h1'), chiefSays('a1', 'Nothing needs you right now.'),
      heartbeat('h2'), chiefSays('a2', '[Lucy build](freddai://thread/' + THREAD.ivey + ') is waiting.\n\n**DECIDE:** Ship it today?'),
      reportCheck('r1', THREAD.game), chiefSays('a3', 'The game is **STATUS: BLOCKED**'),
      reportCheck('r2', THREAD.game), chiefSays('a4', '**STATUS: BLOCKED**\n\nNo simulator available.'),
      heartbeat('h3'), chiefSays('a5', '**YOU CHECK:** The new splash screen on your iPhone.'),
      owner('o', 'What is running?'), chiefSays('a6', 'Two things.'),
    ];
    const { hiddenLines } = analyse(msgs);
    expect(hiddenLines).toEqual(['Nothing needs you right now.', 'The game is **STATUS: BLOCKED**']);
    // a mention inside a sentence is not a STATUS line, so the third reply is routine; the DECIDE, STATUS and YOU CHECK ones stay
    expect(hiddenLines).not.toContain('Two things.');
  });
  it('a turn ends at the next user message and reasoning goes with a hidden reply', () => {
    const items: Message[] = [heartbeat('h'), { id: 'r', role: 'reasoning', text: 'thinking', at: 1 }, chiefSays('a', 'All quiet.'), owner('o', 'ok'), { id: 'r2', role: 'reasoning', text: 'more', at: 2 }, chiefSays('b', 'Yes.')];
    const { vis, items: grouped } = analyse(items);
    expect([...vis.hiddenItems.keys()].map(i => (grouped[i] as { message: Message }).message.id).sort()).toEqual(['a', 'r']);
  });
  it('does not touch attention or due notices, nor host report-back messages', () => {
    const attention: Message = { id: 'att', role: 'user', origin: 'host', text: 'Attention notice (not a user message): these threads wait for you.', at: 1 };
    const { hiddenLines } = analyse([attention, chiefSays('a', 'The Lucy thread needs approval.')]);
    expect(hiddenLines).toEqual([]);
  });
});

describe('retries and later outcomes', () => {
  it.each(SHAPES)('not_met, retry, accepted shows only the final Completed card (%s)', shape => {
    const t = THREAD.game;
    const msgs = [
      ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'not_met', shape }], text: 'Sent back.' }),
      ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'not_met', shape }], text: 'Sent back again.' }),
      ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'accepted', shape }], text: 'It works.' }),
    ];
    const { cards, vis } = analyse(msgs);
    expect(cards).toHaveLength(1);
    expect(vis.verdicts[2]).toMatchObject({ kinds: ['final'], keys: ['completed'], shown: true });
    expect(vis.stats.hidden).toMatchObject({ routine: 2, superseded: 0 });
  });
  it('a later needs_user replaces an accepted card, and a later accepted replaces a decision', () => {
    const t = THREAD.game;
    const a = [...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'accepted' }], text: 'Done.' }), ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'needs_user', question: 'Still ok?' }], text: 'Question.' })];
    expect(analyse(a).vis.verdicts.map(v => v?.shown)).toEqual([false, true]);
    const b = [...a, ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'accepted' }], text: 'All good now.' })];
    expect(analyse(b).vis.verdicts.map(v => v?.shown)).toEqual([false, false, true]);
  });
  it('a routine row never supersedes a card', () => {
    const t = THREAD.game;
    const msgs = [...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'needs_user', question: 'q' }], text: 'Question.' }), ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'not_met' }], text: 'Retrying.' }), expiredFallback(t, 'Game')];
    expect(analyse(msgs).vis.verdicts.map(v => v?.shown)).toEqual([true, false, false]);
  });
  it('blockers: STATUS BLOCKED, thread state blocked, and a failed thread', () => {
    const blocked = wakeRow({ targets: [{ thread: THREAD.game }], text: '**STATUS: BLOCKED**\n\nNo certificate.' });
    const state = wakeRow({ targets: [{ thread: THREAD.nav, state: 'blocked' }], text: 'It cannot continue.' });
    const failed = wakeRow({ targets: [{ thread: THREAD.desk, state: 'failed' }], text: 'The run crashed.' });
    expect(analyse([...blocked, ...state, ...failed]).vis.stats.shownBy).toEqual({ final: 0, decision: 0, blocker: 3 });
  });
  it('NEEDS YOUR CHECK without a not_met review is a decision; with not_met it is routine', () => {
    const check = (review: { outcome: 'not_met' }[]) => wakeRow({ targets: [{ thread: THREAD.game }], review, text: '**STATUS: NEEDS YOUR CHECK**\n\n**YOU CHECK:** The splash.' });
    expect(analyse(check([])).cards).toHaveLength(1);
    expect(analyse(check([{ outcome: 'not_met' }])).cards).toHaveLength(0);
  });
  it('overdue timers, interrupted, stopped, waiting, missing, status-mode reports and plain done are routine', () => {
    const msgs = [
      expiredFallback(THREAD.ivey, 'Ivey'),
      ...(['interrupted', 'stopped', 'waiting', 'missing'] as const).flatMap((state, i) => wakeRow({ targets: [{ thread: 'th-' + i, state }], text: 'State ' + state })),
      ...wakeRow({ targets: [{ thread: 'th-done' }], text: '**STATUS: DONE**\n\nAll set.' }),
      { ...expiredFallback('th-status', 'Status'), id: 'report-back-x-status', report_back: { kind: 'report_back', thread: 'th-status', todo: 'x', mode: 'status', state: 'done' } } as Message,
    ];
    const { cards, vis } = analyse(msgs);
    expect(cards).toHaveLength(0);
    expect(vis.stats.hidden.routine).toBe(7);
  });
  it('a report_back.review and the host final message give a Completed card', () => {
    const msgs = [expiredFallback(THREAD.game, 'Game'), finalCompletion(THREAD.game, 'todo-9'), finalCompletion(THREAD.nav, 'todo-8')];
    const { vis, cards } = analyse(msgs);
    expect(cards.map(c => c.threads[0]).sort()).toEqual([THREAD.game, THREAD.nav].sort());
    expect(vis.stats.shownBy.final).toBe(2);
    const noMeta = { ...finalCompletion(THREAD.game, 'todo-7'), report_back: { kind: 'report_back', thread: THREAD.game, todo: 'todo-7', mode: 'result', state: 'done' } } as Message;
    expect(analyse([noMeta]).vis.verdicts[0]).toMatchObject({ kinds: ['final'] });   // id `report-back-<todo>-final…` alone is the host's completion
  });
  it('legacy cards stay only with a decision or blocker status in the reply', () => {
    const wake = (id: string, text: string, status = 'done'): Message[] => [
      owner('q' + id, 'Do the thing'),
      { id: 'w' + id, role: 'user', origin: 'host', at: 1, text: `Delegated notice (not a user message): these threads finished.\n- Thing (thread th-${id}): ${status} — answers the user's request: "Do the thing"` },
      chiefSays('a' + id, text),
    ];
    const msgs = [...wake('1', '**STATUS: DECISION NEEDED**\n\nPick one.'), ...wake('2', 'Finished it.'), ...wake('3', 'Crashed.', 'failed'), ...wake('4', '**STATUS: BLOCKED**\n\nStuck.')];
    const items = groupTranscript(msgs);
    const rows = callbackRows(items, true);
    expect(rows.filter(r => r.legacy)).toHaveLength(4);
    expect(chiefVisibility(items, rows).stats).toMatchObject({ cards: 4, shown: 2 });
  });
});

describe('show routine switch and duplicate ids', () => {
  it('show: true hides and retires nothing', () => {
    const t = THREAD.game;
    const msgs = [...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'not_met' }], text: 'Back.' }), ...wakeRow({ targets: [{ thread: t }], review: [{ outcome: 'accepted' }], text: 'Done.' }), heartbeat('h'), chiefSays('a', 'Quiet.')];
    const { vis } = analyse(msgs, true);
    expect(vis.hiddenRows.size + vis.hiddenItems.size).toBe(0);
    expect(vis.visibleCardIds).toHaveLength(2);
  });
  it('folds rows that repeat a callback id into one', () => {
    const first = wakeRow({ targets: [{ thread: THREAD.game }], review: [{ outcome: 'accepted' }], text: 'Done.', id: 'same' });
    const second = wakeRow({ targets: [{ thread: THREAD.game }], text: 'Also this.', id: 'same' });
    const items = groupTranscript([...first, owner('o', 'x'), ...second]);
    const raw = callbackRows(items, true);
    expect(raw.filter(r => r.callback)).toHaveLength(2);
    const merged = mergeDuplicateRows(raw);
    expect(merged.duplicates).toEqual(['same']);
    expect(merged.rows.filter(r => r.callback)).toHaveLength(1);
    expect(merged.rows.flatMap(r => r.indices).sort()).toEqual(raw.flatMap(r => r.indices).sort());
  });
});

describe('parseReviewCall: the shape the host keeps after compaction', () => {
  it('reads arguments{id,outcome,outcome_line,user_question} without preview_head', () => {
    const compacted = JSON.stringify({ type: 'mcpToolCall', id: 'exec-1', status: 'completed', server: 'freddai', tool: 'freddai_review_result', arguments: { id: 'todo-1', outcome: 'needs_user', outcome_line: 'Line.', user_question: 'Ship it?' } });
    expect(parseReviewCall(compacted)).toMatchObject({ todoId: 'todo-1', selfContained: true, review: { outcome: 'needs_user', outcomeLine: 'Line.', userQuestion: 'Ship it?' } });
    const claude = JSON.stringify({ type: 'tool_use', id: 'toolu_1', name: 'mcp__freddai__freddai_review_result', arguments: { id: 'todo-2', outcome: 'accepted' } });
    expect(parseReviewCall(claude)).toMatchObject({ toolUseId: 'toolu_1', todoId: 'todo-2', review: { outcome: 'accepted' } });
  });
  it('reads a Python-style arguments string (cut off) from a Codex record', () => {
    const repr = JSON.stringify({ type: 'mcpToolCall', id: 'exec-2', tool: 'freddai_review_result', arguments: "{'id': '9485c2c2', 'request_id': 'r', 'outcome': 'accepted', 'outcome_line': 'It\\'s on DiPhone.', 'veri…" });
    expect(parseReviewCall(repr)).toMatchObject({ todoId: '9485c2c2', review: { outcome: 'accepted', outcomeLine: "It's on DiPhone." } });
  });
  it('a record with no arguments at all stays unreadable and is reported', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseReviewCall(reviewCall('t', 'accepted', 'stripped').text, 'unique-msg')).toBeNull();
    expect(warn).toHaveBeenCalledWith('chief.review_call_unparsed', expect.objectContaining({ message: 'unique-msg' }));
    warn.mockRestore();
  });
});

it('launch tool calls are plain tool records for the visibility pass', () => {
  expect(analyse([startTaskCall(THREAD.game, 'Game'), chiefSays('a', 'Underway.')]).cards).toHaveLength(0);
});

describe('a stopped thread whose work moved to another thread (2026-12-22 handoff)', () => {
  const OLD = '3d3156e1-c071-4b95-af96-d9a93f455310', NEW = '65a0e3cc-0094-4875-89d1-87079b0a0f0b';
  const blockedCard = { status: 'BLOCKED', decide: 'None from me; the task is reassigned to Codex LC.', tldr: 'Stopped with nothing changed.' };
  const wake = (review: { outcome: 'accepted' | 'superseded'; ok: boolean }[]) => {
    const callback = { id: `commander-wake-batch-${OLD}:2026-12-22T17:08:50.000Z`, targets: [{ thread: OLD, title: 'Sky Lab and Sky Between Us builds', state: 'done', subject: 'Build Sky Lab', card: blockedCard }] };
    const out: Message[] = [{ id: 'wake-h', role: 'user', origin: 'host', at: 1, text: 'Delegated notice (not a user message): these threads finished.', callback } as Message];
    review.forEach((r, i) => {
      const call = reviewCall('12748332', r.outcome, 'full', { id: `rev-${i}` });
      out.push({ ...call, id: `call-${i}`, callback } as Message);
      out.push({ id: `res-${i}`, role: 'tool', at: 2, callback, text: JSON.stringify({ type: 'tool_result', tool_use_id: `rev-${i}`, content: JSON.stringify(r.ok ? { ok: true, outcome: r.outcome, superseded_by: NEW } : { ok: false, error: 'Cannot accept: the thread\'s final status card says BLOCKED.' }) }) } as Message);
    });
    out.push({ id: 'reply-h', role: 'assistant', text: 'Both threads are now with Codex LC.', at: 3, callback } as Message);
    return out;
  };
  it('refused accepts leave the Blocked card; a superseded review the host took removes it', () => {
    const refused = analyse(wake([{ outcome: 'accepted', ok: false }, { outcome: 'accepted', ok: false }]));
    expect(refused.threadsWithCards).toEqual([OLD]);
    expect(refused.vis.verdicts.find(Boolean)?.keys).toEqual(['blocked']);
    const handed = analyse(wake([{ outcome: 'accepted', ok: false }, { outcome: 'superseded', ok: true }]));
    expect(handed.threadsWithCards).toEqual([]);
    expect(handed.vis.verdicts.find(Boolean)).toMatchObject({ keys: ['handed_over'], kinds: ['routine'], shown: false, reason: 'routine' });
    // A superseded attempt the host refused hides nothing.
    expect(analyse(wake([{ outcome: 'superseded', ok: false }])).threadsWithCards).toEqual([OLD]);
    // Nothing is hidden when the owner asks to see everything.
    expect(analyse(wake([{ outcome: 'superseded', ok: true }]), true).threadsWithCards).toEqual([OLD]);
  });
});
