// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Database, Session } from '@freddai/shared/agent/types';
import { applySnapshotDelta, type SnapshotReply } from '@freddai/shared/agent/applySnapshotDelta';
import type { Message } from '../desktop/types';
import { ThreadTranscript } from './ThreadTranscript';
import { DecisionNotesContext, type DecisionNote } from './decisions';
import { setShowRoutineChief } from './chiefDisplay';
import { addVoiceLogTap } from './voiceLog';
import { chiefSays, expiredFallback, heartbeat, owner, reportCheck, silentWake, startTaskCall, THREAD, wakeRow } from './chiefFixtures';

type Event = [string, Record<string, unknown>];
let events: Event[], off: () => void, errors: ReturnType<typeof vi.spyOn>, warns: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  events = [];
  off = addVoiceLogTap((event, fields) => { events.push([event, fields]); });
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  setShowRoutineChief(false);
});
afterEach(() => { cleanup(); off(); vi.restoreAllMocks(); setShowRoutineChief(false); });

const title = (thread: string) => 'Task ' + thread.slice(0, 4);
const cardsOf = (root: HTMLElement) => [...root.querySelectorAll('section.chief-callback')].map(card => ({
  thread: [...card.querySelectorAll('.chief-callback-heading button[aria-label^="Open thread"], .chief-callback-heading > span')].map(e => e.textContent).join(','),
  status: [...card.querySelectorAll('strong[data-status]')].map(e => e.getAttribute('data-status')).join(','),
  heading: card.querySelector('.chief-callback-heading')?.textContent ?? '',
}));
const keyProblems = () => [...errors.mock.calls, ...warns.mock.calls].filter(c => /same key|unique "key"|chief\.card_duplicate_key/.test(String(c[0]) + String(c[1] ?? '')));
const lastCardsEvent = () => events.filter(e => e[0] === 'chief.cards').at(-1)?.[1] as { visible: string[]; hidden: Record<string, number>; rows: number; at: number } | undefined;
const view = (messages: Message[], extra: Partial<React.ComponentProps<typeof ThreadTranscript>> = {}) =>
  <ThreadTranscript masterChief threadId="chief" messages={messages} {...extra}><button>Approve</button></ThreadTranscript>;

describe('the Master Chief chat on screen', () => {
  const messages = () => [
    owner('o1', 'Start the iPhone reinstall.'), chiefSays('underway', 'Underway. [Freddai iPhone reinstall](freddai://thread/' + THREAD.nav + ')'),
    startTaskCall(THREAD.nav, 'Freddai iPhone reinstall'),
    ...wakeRow({ targets: [{ thread: THREAD.desk }], review: [{ outcome: 'not_met' }], text: 'Sent the Desk wireframes back for revision.' }),
    expiredFallback(THREAD.nav, 'Master Chief iPhone navigation flash'),
    ...wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', question: 'Deploy?' }], text: 'The Ivey exclusion passed local tests.' }),
    heartbeat('hb'), chiefSays('hb-reply', 'The Ivey audit remains blocked pending production approval.'),
    reportCheck('rc', THREAD.game), chiefSays('rc-reply', 'The game update is testing. Estimated 10–15 minutes.'),
    ...wakeRow({ targets: [{ thread: THREAD.nav }], review: [{ outcome: 'needs_user', question: 'Still flashing?' }], text: 'The iPhone is reinstalled and running.' }),
    owner('o2', 'Thanks'), chiefSays('direct', 'You are welcome.'),
  ];
  it('shows two decision cards, the owner messages and direct answers; no routine card, no launch card, no routine line', () => {
    const { container } = render(view(messages()));
    expect(cardsOf(container).map(c => c.status)).toEqual(['decision', 'decision']);
    const text = container.textContent!;
    for (const shown of ['Start the iPhone reinstall.', 'Underway.', 'Thanks', 'You are welcome.', 'The Ivey exclusion passed local tests.', 'The iPhone is reinstalled and running.', 'Approve']) expect(text, shown).toContain(shown);
    for (const gone of ['Desk wireframes back', 'remains blocked pending', '10–15 minutes', 'still no result after 70 minutes', 'PROJECT TASK', 'Project task']) expect(text, gone).not.toContain(gone);
    expect(keyProblems()).toEqual([]);
  });
  it('the switch shows today\'s transcript again: every card, every routine line and the launch card', () => {
    setShowRoutineChief(true);
    const { container } = render(view(messages()));
    expect(cardsOf(container)).toHaveLength(4);   // desk, expired fallback, ivey, nav
    const text = container.textContent!;
    for (const shown of ['Desk wireframes back', 'remains blocked pending', '10–15 minutes', 'still no result after 70 minutes', 'Freddai iPhone reinstall']) expect(text, shown).toContain(shown);
    expect(lastCardsEvent()?.hidden).toEqual({ routine: 0, superseded: 0, routine_notice: 0 });
  });
  it('keeps the launch card for other threads, and one that failed to start in the chief chat', () => {
    const { container, rerender } = render(<ThreadTranscript messages={[startTaskCall(THREAD.nav, 'Freddai iPhone reinstall')]} />);
    expect(container.textContent).toContain('Freddai iPhone reinstall');
    const failed: Message = { id: 'bad', role: 'tool', text: JSON.stringify({ type: 'mcpToolCall', tool: 'freddai_start_task', result: { structuredContent: { ok: false, error: 'No access' } } }) };
    rerender(view([startTaskCall(THREAD.nav, 'Freddai iPhone reinstall'), failed]));
    expect(container.textContent).toContain('No access');
    expect(container.textContent).not.toContain('Freddai iPhone reinstall');
  });
  it('an answered approval note and a pending approval stay, even when the row they sit before is hidden', () => {
    const msgs = messages();
    const hiddenAt = msgs.find(m => m.id === 'hb-reply')!.at!;
    const note: DecisionNote = { id: 'decision:p1', at: hiddenAt - 1, status: 'approved', summary: 'Read-only search of the codebase' };
    const lateNote: DecisionNote = { id: 'decision:p2', at: msgs.find(m => m.role === 'assistant' && m.text.startsWith('Sent the Desk'))!.at! - 1, status: 'declined', summary: 'Push to production' };
    const { container } = render(<DecisionNotesContext.Provider value={[note, lateNote]}>{view(msgs)}</DecisionNotesContext.Provider>);
    expect([...container.querySelectorAll('.decision-note')].map(n => n.getAttribute('aria-label'))).toEqual(['Declined: Push to production', 'Approved: Read-only search of the codebase']);
    expect(screen.getByText('Approve')).toBeTruthy();
    expect(container.textContent).not.toContain('Desk wireframes back');
  });
  it('renders a callback id that repeats once and warns', () => {
    const a = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', question: 'q' }], text: 'First part.', id: 'dup' });
    const b = wakeRow({ targets: [{ thread: THREAD.ivey }], text: 'Second part.', id: 'dup' });
    const { container } = render(view([...a, owner('x', 'In between'), ...b]));
    expect(container.querySelectorAll('section.chief-callback')).toHaveLength(1);
    expect(container.textContent).toContain('Second part.');
    expect(warns).toHaveBeenCalledWith('chief.card_duplicate_key', expect.objectContaining({ id: 'dup' }));
    expect(errors.mock.calls.filter((c: unknown[]) => /same key/.test(String(c[0])))).toEqual([]);
  });
});

describe('burst and reconnect across concurrent threads', () => {
  // Rows of three threads arrive interleaved: A not_met then needs_user; B accepted; C not_met, not_met, expired fallback, accepted.
  const rows = () => {
    const A = [wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'not_met', shape: 'head' }], text: 'A sent back.' }), wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', shape: 'compacted', question: 'A?' }], text: 'A asks.' })];
    const B = [wakeRow({ targets: [{ thread: THREAD.desk }], review: [{ outcome: 'accepted', shape: 'full' }], text: 'B done.' })];
    const C = [wakeRow({ targets: [{ thread: THREAD.nav }], review: [{ outcome: 'not_met' }], text: 'C back 1.' }), [expiredFallback(THREAD.nav, 'C')], wakeRow({ targets: [{ thread: THREAD.nav }], review: [{ outcome: 'not_met' }], text: 'C back 2.' }), wakeRow({ targets: [{ thread: THREAD.nav }], review: [{ outcome: 'accepted' }], text: 'C done.' })];
    return [C[0], A[0], B[0], C[1], A[1], C[2], heartbeat('hb') && [heartbeat('hb'), chiefSays('hb-reply', 'Quiet.')], C[3]].flat();
  };
  const session = (messages: Message[]) => ({ id: 'chief', messages } as unknown as Session);
  const arrive = (all: Message[], chunk: number) => {
    let db = { sessions: [session([])] } as unknown as Database;
    for (let end = chunk, rev = 1; ; end += chunk, rev++) {
      const upTo = all.slice(0, Math.min(end, all.length));
      const reply: SnapshotReply = { revision: rev, hostId: 'h', full: false, sessionIds: ['chief'], messageIds: { chief: upTo.map(m => m.id) }, sessions: [session(upTo.slice(-chunk))] };
      db = applySnapshotDelta(db, reply)!;
      expect(db).not.toBeNull();
      db = applySnapshotDelta(db, reply)!;   // the same reply delivered again (reconnect)
      if (end >= all.length) return db.sessions[0].messages as unknown as Message[];
    }
  };
  it('the same messages by delta, by full snapshot and after a remount show the same cards: one per thread, no routine card, no duplicate key', () => {
    const all = rows();
    const viaDelta = arrive(all, 3);
    expect(viaDelta.map(m => m.id)).toEqual(all.map(m => m.id));
    const first = render(view(viaDelta));
    const shape = cardsOf(first.container).map(c => c.status + ':' + c.heading);
    expect(cardsOf(first.container).map(c => c.status).sort()).toEqual(['completed', 'completed', 'decision']);
    expect(first.container.textContent).not.toMatch(/A sent back|C back|Quiet\./);
    const ids = lastCardsEvent()!.visible;
    expect(ids).toHaveLength(3);
    first.unmount();
    const remount = render(view(JSON.parse(JSON.stringify(all))));
    expect(cardsOf(remount.container).map(c => c.status + ':' + c.heading)).toEqual(shape);
    expect(lastCardsEvent()!.visible).toEqual(ids);
    remount.rerender(view(arrive(all, 2)));
    expect(cardsOf(remount.container).map(c => c.status + ':' + c.heading)).toEqual(shape);
    expect(keyProblems()).toEqual([]);
  });
  it('rows arriving one at a time never show a routine card, and each thread has at most one card at every step', () => {
    const all = rows();
    const { container, rerender } = render(view([]));
    for (let n = 1; n <= all.length; n++) {
      rerender(view(all.slice(0, n)));
      const cards = cardsOf(container);
      expect(cards.every(c => ['decision', 'completed'].includes(c.status)), 'step ' + n).toBe(true);
      const names = cards.map(c => c.heading.replace(/^[^A-Za-z]*(Completed|Decision needed)/, ''));
      expect(new Set(names).size, 'step ' + n).toBe(names.length);
    }
    expect(keyProblems()).toEqual([]);
  });
  it('logs chief.cards once per change of the visible set, never per render', () => {
    const all = rows();
    const { rerender } = render(view(all));
    const count = () => events.filter(e => e[0] === 'chief.cards').length;
    expect(count()).toBe(1);
    expect(lastCardsEvent()).toMatchObject({ rows: 7, hidden: { routine: 4, superseded: 0, routine_notice: 1 }, at: expect.any(Number) });
    rerender(view([...all]));
    rerender(view(JSON.parse(JSON.stringify(all))));
    expect(count()).toBe(1);
    rerender(view([...all, ...wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'accepted' }], text: 'A finally done.' })]));
    expect(count()).toBe(2);
    expect(lastCardsEvent()!.visible).toHaveLength(3);
    expect(lastCardsEvent()!.hidden.superseded).toBe(1);
  });
});

describe('dismissal', () => {
  const rows = (outcomeText = 'The Ivey exclusion passed local tests.') => wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', question: 'Deploy?' }], text: outcomeText, id: 'wake-1' });
  it('dismissing a card calls the host, survives a remount through the host list, and a newer outcome for the thread shows again', async () => {
    const dismiss = vi.fn().mockResolvedValue(undefined);
    const msgs = rows();
    const first = render(view(msgs, { onDismissCallbacks: dismiss, dismissedCallbacks: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss update: ' + title(THREAD.ivey) }));
    expect(dismiss).toHaveBeenCalledWith(['wake-1']);
    expect(first.container.querySelector('section.chief-callback')).toBeNull();
    first.rerender(view(msgs, { onDismissCallbacks: dismiss, dismissedCallbacks: ['wake-1'] }));
    first.unmount();
    const again = render(view(msgs, { onDismissCallbacks: dismiss, dismissedCallbacks: ['wake-1'] }));
    expect(again.container.querySelector('section.chief-callback')).toBeNull();
    expect(again.container.textContent).not.toContain('passed local tests');
    // The chief wakes again for the same thread: a new callback id is a new card, and the dismissed one stays gone.
    const newer = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', question: 'Now?' }], text: 'The exclusion now blocks Ivey.', id: 'wake-2' });
    again.rerender(view([...msgs, ...newer], { onDismissCallbacks: dismiss, dismissedCallbacks: ['wake-1'] }));
    expect(again.container.querySelectorAll('section.chief-callback')).toHaveLength(1);
    expect(again.container.textContent).toContain('now blocks Ivey');
    expect(lastCardsEvent()!.visible).toEqual(['wake-2']);
  });
  it('a dismissal the host could not save brings the card back with an error', async () => {
    const dismiss = vi.fn().mockRejectedValue(new Error('offline'));
    render(view(rows(), { onDismissCallbacks: dismiss }));
    fireEvent.click(screen.getByRole('button', { name: /Dismiss update/ }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(warns).toHaveBeenCalledWith('chief.dismissal_save_failed', expect.objectContaining({ id: 'wake-1' }));
  });
  it.each([true, false])('a failed-compaction notice inside a card row (carrying the callback: %s) stays out of the card and keeps it one card', carries => {
    const failed = 'Codex did not confirm automatic context compaction.';
    const row = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', question: 'Deploy?' }], text: 'The Ivey exclusion passed local tests.' });
    const callback = row[0].callback;
    const notice: Message = { id: 'compact-1', role: 'notice', text: failed, at: 1, ...(carries ? { callback } : {}) };
    const { container } = render(view([...row.slice(0, -1), notice, row.at(-1)!]));
    const cards = [...container.querySelectorAll('section.chief-callback')];
    expect(cards).toHaveLength(1);
    expect(cards[0].textContent).not.toContain(failed);
    expect(cards[0].textContent).not.toContain('Freddai notice');
    expect(cards[0].querySelector('strong')?.textContent).not.toBe('Freddai');
    expect(container.textContent!.split(failed)).toHaveLength(2);
    expect(cards[0].textContent).toContain('The Ivey exclusion passed local tests.');
    expect(keyProblems()).toEqual([]);
  });
  it.each([true, false])('routine compaction notices from older hosts are never shown (inside a card row: %s); a failed compaction still is', inCard => {
    const routine = (id: string): Message => ({ id, role: 'notice', text: 'Conversation compacted automatically.', at: 1 });
    const failed: Message = { id: 'compact-failed', role: 'notice', text: 'Claude Code did not confirm context compaction.', at: 2 };
    const row = wakeRow({ targets: [{ thread: THREAD.ivey }], review: [{ outcome: 'needs_user', question: 'Deploy?' }], text: 'The Ivey exclusion passed local tests.' });
    const messages = inCard ? [routine('c0'), ...row.slice(0, -1), routine('c1'), row.at(-1)!, failed] : [routine('c0'), ...row, routine('c1'), failed, routine('c2')];
    const { container } = render(view(messages));
    expect(container.textContent).not.toContain('Conversation compacted automatically.');
    expect(container.textContent).toContain('Claude Code did not confirm context compaction.');
    expect(container.querySelectorAll('section.chief-callback')).toHaveLength(1);
    expect(container.textContent).toContain('The Ivey exclusion passed local tests.');
    expect(keyProblems()).toEqual([]);
  });
});

// 2026-12-21 21:23, iPhone: Master Chief opened blank over "Load older messages". The newest 248 stored messages were three silent wake turns; the phone
// holds the newest 40. This pins why that window is blank (the paging that fills the screen is pinned in use-thread-history.test.tsx).
describe('a window of silent wake turns', () => {
  it('draws no text, card or tool row, and the internal notice stays out of the chat once older pages are in', () => {
    const stored = [owner('o1', 'How is the reinstall going?'), chiefSays('a1', 'Two threads are on it.'), ...silentWake(THREAD.nav), ...silentWake(THREAD.desk)];
    const { container, rerender } = render(view(stored.slice(-40)));
    // All that is in the DOM is the empty reply of the one wake turn the window holds whole: an article with no text.
    expect(container.querySelectorAll('section.chief-callback, .tool-activity')).toHaveLength(0);
    expect([...container.querySelectorAll('article')].map(a => a.textContent)).toEqual(['']);
    expect(container.querySelector('.thread-transcript')!.textContent).toBe('Approve');
    // The same transcript once the older pages are in: the conversation shows, the wake turns still do not.
    rerender(view(stored));
    expect([...container.querySelectorAll('article')].map(a => a.textContent)).toEqual(['How is the reinstall going?', 'Two threads are on it.', '', '']);
    expect(container.textContent).not.toContain('Delegated notice');
  });
});

describe('a status card in a reply', () => {
  const reply = 'Sent to the split-screen thread.\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** The rail update is queued.';
  it('Master Chief shows and copies plain chat; an ordinary thread keeps its card', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const chief = render(view([owner('o', 'Send it'), chiefSays('c', reply)], { onQuote: () => {} }));
    expect(chief.container.textContent).toContain('Sent to the split-screen thread.');
    expect(chief.container.textContent).not.toMatch(/STATUS|RESULT|rail update is queued/);
    expect(chief.container.querySelector('hr')).toBeNull();
    fireEvent.contextMenu(chief.container.querySelector('[data-role="assistant"]')!);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy' }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('Sent to the split-screen thread.'));
    cleanup();
    const thread = render(<ThreadTranscript threadId="t" messages={[owner('o', 'Send it'), chiefSays('c', reply)]} />);
    expect(thread.container.textContent).toMatch(/STATUS: DONE[\s\S]*RESULT:[\s\S]*rail update is queued/);
  });
});
