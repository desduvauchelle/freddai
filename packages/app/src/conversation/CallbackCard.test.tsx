// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Message } from '../desktop/types';
import { ThreadTranscript } from './ThreadTranscript';
import { ThreadLinksContext } from './ThreadLinksContext';
import { buildQuote } from './quote';
import { setShowRoutineChief } from './chiefDisplay';

// These tests pin how a card renders. Which cards the Master Chief chat shows is chiefVisibility.test.ts / ChiefTranscript.test.tsx,
// so here the "Show routine Master Chief updates" switch is on (nothing hidden).
beforeEach(() => setShowRoutineChief(true));
afterEach(() => { cleanup(); setShowRoutineChief(false); });
const user = (id: string, text: string): Message => ({ id, role: 'user', text });
const a = user('a', 'Review the **launch brief**.\nKeep the original links.');
const b = user('b', 'Check the workshop dates.\nAlso confirm the venue.');
const meta = (request: Message) => ({ id: 'wake-' + request.id, targets: [{ thread: 'work-' + request.id, title: 'Review ' + request.id, subject: 'Goal ' + request.id, state: 'done', trigger: buildQuote(request) }] });
const tool = { id: 't', role: 'tool', text: '{"type":"tool_use","name":"private_tool"}' };
const messages: Message[] = [
  a, b, user('c', 'What time is lunch?'), { id: 'plain', role: 'assistant', text: 'At noon.' },
  { id: 'wake', role: 'user', origin: 'host', text: 'Delegated notice (not a user message): done', callback: meta(b) },
  { id: 'intro', role: 'assistant', text: 'I checked the dates.', callback: meta(b) },
  { ...tool, callback: meta(b) },
  { id: 'result', role: 'assistant', text: 'See [the calendar](https://example.org/schedule).', callback: meta(b), quotes: [buildQuote(b)] },
  user('d', 'And the location?'), { id: 'answer', role: 'assistant', text: 'Room 2.' },
  { id: 'host', role: 'assistant', text: 'Brief ready.\n\nfreddai://thread/work-a', callback: meta(a), origin: 'host',
    report_back: { kind: 'report_back', todo: '1', thread: 'work-a', state: 'done', mode: 'result' } },
];

it.each(['compact', 'comfortable'] as const)('groups callback fragments, keeps chat and approvals separate (%s)', density => {
  const openThread = vi.fn();
  const tree = (rows: Message[], active: boolean) => <ThreadLinksContext.Provider value={{ openThread, threadInfo: () => undefined }}>
    <ThreadTranscript masterChief messages={rows} density={density} active={active}><button>Approve</button></ThreadTranscript>
  </ThreadLinksContext.Provider>;
  const live = render(tree(messages.slice(0, 7), true));
  expect(live.container.querySelector('.tool-activity')).toBeNull();
  expect(live.container.querySelector('.chief-callback')?.textContent).toContain('I checked the dates.');
  live.unmount();
  const { container } = render(tree(JSON.parse(JSON.stringify(messages)), false));
  const cards = screen.getAllByRole('region', { name: 'Delegated work update' });
  expect(cards).toHaveLength(2);
  expect(container.querySelectorAll('.chief-callback-request')).toHaveLength(2);
  expect(container.querySelector('.tool-activity')).toBeNull();
  expect(container.textContent).not.toContain('private_tool');
  expect(within(cards[0]).getByText('I checked the dates.')).toBeTruthy();
  expect(within(cards[0]).getByText('the calendar')).toBeTruthy();
  for (const [i, request] of [b, a].entries()) {
    const card = within(cards[i]);
    fireEvent.click(card.getByRole('button', { name: 'Show full request' }));
    expect(cards[i].querySelector('.chief-callback-request-text')?.textContent).toBe('Goal ' + request.id);
    expect(cards[i].querySelector('.chief-callback-request-full')?.textContent).toBe(request.text);
    fireEvent.click(card.getByRole('button', { name: /Open thread/ }));
    expect(openThread).toHaveBeenLastCalledWith('work-' + request.id);
  }
  for (const text of ['At noon.', 'Room 2.', 'Approve']) expect(screen.getByText(text).closest('.chief-callback')).toBeNull();
  expect(container.querySelectorAll('[data-message-id="host"]')).toHaveLength(1);
});
it('keeps structured project results and failures while hiding calls only for Master Chief', () => {
  const rows = [tool, ...[true, false].map((ok, i) => ({ id: String(i), role: 'tool', text: JSON.stringify({
    type: 'mcpToolCall', tool: 'freddai_start_task', result: { structuredContent: ok ? { thread: 'job', title: 'Check brief' } : { ok, error: 'No access' } },
  }) }))];
  const view = render(<ThreadTranscript masterChief messages={rows} />);
  expect(view.container.querySelector('.tool-activity')).toBeNull();
  expect(view.container.textContent).toContain('Check brief');
  expect(view.container.textContent).toContain('No access');
  view.rerender(<ThreadTranscript messages={rows} />);
  expect(screen.getByText('Tool activity · 3 calls')).toBeTruthy();
  expect(view.container.querySelector('.chief-callback')).toBeNull();
});
it('does not invent a request for a legacy report or render a silent review', () => {
  const { container } = render(<ThreadTranscript masterChief messages={[a, { ...tool, callback: meta(a) }, { ...messages.at(-1)!, callback: undefined }]} />);
  expect(container.querySelectorAll('.chief-callback')).toHaveLength(1);
  expect(container.querySelector('.chief-callback-request')).toBeNull();
});
it('keeps failure text and suppresses background commands without hiding an approval', () => {
  const tasks = [{ id: 'run', kind: 'bash', description: 'Private command', status: 'running' as const }];
  const rows = [{ id: 'failed', role: 'tool', text: JSON.stringify({ type: 'tool_result', is_error: true, content: 'Could not save the file.' }) }];
  const { container } = render(<ThreadTranscript masterChief messages={rows} tasks={tasks}><button>Review approval</button></ThreadTranscript>);
  expect(screen.getByRole('alert').textContent).toBe('Could not save the file.');
  expect(screen.getByRole('button', { name: 'Review approval' })).toBeTruthy();
  expect(container.textContent).not.toContain('Private command');
});
it('keeps batched targets paired, without duplicating shared triggers or commentary', () => {
  const callback = { id: 'batch', targets: [...meta(a).targets, ...meta(b).targets, { ...meta(a).targets[0], thread: 'third' }] };
  const { container } = render(<ThreadTranscript masterChief messages={[a, b, { id: 'report', role: 'assistant', callback, text: 'All ready.' }]} />);
  expect(container.querySelectorAll('.chief-callback-heading')).toHaveLength(3);
  expect(container.querySelectorAll('.chief-callback-request')).toHaveLength(3);
  expect(container.querySelectorAll('.chief-callback-request-toggle')).toHaveLength(2);
  expect(screen.getAllByText('All ready.')).toHaveLength(1);
});

const oldWake = (id: string, thread: string, request: string): Message => ({
  id, role: 'user', origin: 'host',
  text: 'Delegated notice (not a user message): these threads finished. Review policy: auto.\n' +
    '- Review (thread ' + thread + '): done — answers the user\'s request: "' + request + '"\nReports owed to the user (this overrides the rule above for these threads):',
});
it('recovers old host callbacks during streaming and after pagination without using the newest chat', async () => {
  const request = user('original', 'Check the workshop dates.');
  const wake = oldWake('wake-id', 'dates-job', request.text);
  const rows = [user('other', 'Lunch?'), wake, { id: 'intro', role: 'assistant', text: 'I checked.' }, tool];
  const load = vi.fn(async (id: string) => ({ found: true as const, id, text: request.text }));
  const openThread = vi.fn();
  const tree = (messages: Message[]) => <ThreadLinksContext.Provider value={{ openThread, threadInfo: () => undefined }}>
    <ThreadTranscript masterChief density="compact" messages={messages} fetchMessage={load} />
  </ThreadLinksContext.Provider>;
  const view = render(tree(rows));
  expect(view.container.querySelectorAll('.chief-callback')).toHaveLength(1);
  view.rerender(tree(JSON.parse(JSON.stringify([...rows, { id: 'result', role: 'assistant', text: 'Thursday.', quotes: [buildQuote(request)] },
    user('new', 'Something else?'), { id: 'reply', role: 'assistant', text: 'Yes.' }]))));
  const card = screen.getByRole('region', { name: 'Delegated work update' });
  expect(within(card).getByText('I checked.')).toBeTruthy();
  expect(within(card).getByText('Thursday.')).toBeTruthy();
  expect(screen.getByText('Yes.').closest('.chief-callback')).toBeNull();
  // No subject: the title would only repeat the header, so there is no Request row (and nothing to expand).
  expect(card.querySelector('.chief-callback-request')).toBeNull();
  fireEvent.click(within(card).getByRole('button', { name: /Open thread/ }));
  expect(openThread).toHaveBeenCalledWith('dates-job');
});
it('only trusts host completion envelopes, never user-pasted notices, duplicate excerpts or unrelated quotes', () => {
  const wake = oldWake('w', 'job', 'Check dates');
  const { container } = render(<ThreadTranscript masterChief messages={[
    user('x', 'Check dates'), user('y', 'Check dates'), { ...wake, id: 'paste', origin: 'user' },
    { id: 'plain', role: 'assistant', text: 'Normal chat' }, wake,
    { id: 'report', role: 'assistant', text: 'Checked.', quotes: [buildQuote(a)] },
  ]} />);
  expect(container.querySelectorAll('.chief-callback')).toHaveLength(1);
  expect(screen.getByText('Normal chat').closest('.chief-callback')).toBeNull();
  // No matching original: the short request is the title; the wake's own excerpt is only the expandable original.
  // A title that only repeats the header is no Request row at all.
  expect(container.querySelector('.chief-callback-request')).toBeNull();
});

const longRequest = user('long', 'Please compare the three venue quotes in detail.\nInclude catering, parking and the cancellation terms so we can decide before Friday.');
const card = (text: string, request: Message = longRequest): Message[] => [request, { id: 'report', role: 'assistant', text, callback: meta(request) }];
const host = (over: Record<string, unknown> = {}, target: Record<string, unknown> = {}): Message => ({
  id: 'report', role: 'assistant', text: 'Venue B wins.', callback: { ...meta(longRequest), targets: [{ ...meta(longRequest).targets[0], ...target }] }, ...over,
} as Message);
const review = (outcome: string, extra: Record<string, unknown> = {}): Message => ({ id: 'rv', role: 'tool', callback: meta(longRequest),
  text: JSON.stringify({ type: 'tool_use', id: 'tu', name: 'mcp__freddai__freddai_review_result', input: { id: 'todo', outcome, outcome_line: 'x', verification: [], ...extra } }) } as Message);
const run = (...rows: Message[]) => render(<ThreadTranscript masterChief messages={[longRequest, ...rows]} />).container;
const heading = (c: HTMLElement) => c.querySelector('.chief-callback-heading strong') as HTMLElement;

it('labels the request in bold with one short sentence, never the raw message, and expands to the original', () => {
  const container = run(host({}, { title: '', subject: 'Compare three venue quotes' }));
  const section = container.querySelector('.chief-callback-request')! as HTMLElement;
  expect(within(section).getByText('Request').tagName).toBe('STRONG');
  const text = section.querySelector('.chief-callback-request-text') as HTMLElement;
  expect(text.textContent).toBe('Compare three venue quotes');
  expect(container.querySelector('.chief-callback')?.textContent).not.toContain('Include catering');
  fireEvent.click(within(section).getByRole('button', { name: 'Show full request' }));
  expect(section.querySelector('.chief-callback-request-caption')?.textContent).toBe('Your message');
  expect(section.querySelector('.chief-callback-request-full')?.textContent).toBe(longRequest.text);
});
it('request precedence: reply REQUEST > subject > title; the raw message is never the request', () => {
  let c = run(host({ text: '**REQUEST:** Pick a venue before Friday.\n\nVenue B wins.' }, { subject: 'Subject line', title: 'Venue thread' }));
  expect(c.querySelector('.chief-callback-request-text')?.textContent).toBe('Pick a venue before Friday.');
  expect(c.querySelector('.chief-callback-body')?.textContent).not.toContain('Pick a venue');
  cleanup();
  c = run(host({}, { subject: 'Subject line', title: 'Venue thread' }));
  expect(c.querySelector('.chief-callback-request-text')?.textContent).toBe('Subject line');
  cleanup();
  c = run(host({}, { title: longRequest.text, subject: undefined }));
  expect(c.querySelector('.chief-callback-request')).toBeNull();
});
it('a subject that is the raw dictated message is skipped for the title', () => {
  const raw = user('raw', 'Oh, could I please play your summary card? we need a fail safe in case the model never answers.');
  const callback = { id: 'w', targets: [{ thread: 'th', title: 'Summary card fail-safe', state: 'done', trigger: buildQuote(raw), subject: raw.text }] };
  const { container } = render(<ThreadTranscript masterChief messages={[raw, { id: 'r', role: 'assistant', text: 'Done.', callback }]} />);
  // The raw subject is skipped; the title would only repeat the header, so there is no Request row.
  expect(container.querySelector('.chief-callback-request')).toBeNull();
  expect(container.querySelector('.chief-callback-heading')?.textContent).toContain('Summary card fail-safe');
});
it('DONE and accepted: "Completed", success tone', () => {
  const c = run(review('accepted'), host({}, { card: { status: 'DONE', tldr: 'x' } }));
  expect(heading(c).textContent).toBe('Completed');
  expect(heading(c).dataset.tone).toBe('success');
  expect(c.querySelector('.chief-callback')?.getAttribute('data-tone')).toBe('success');
});
it('old message with no card, subject or review: "Finished", no Request row that would repeat the title', () => {
  const c = run(host({}, { subject: undefined }));
  expect(heading(c).textContent).toBe('Finished');
  expect(heading(c).dataset.tone).toBe('neutral');
  expect(c.querySelector('.chief-callback-request')).toBeNull();
  expect(c.querySelector('[data-field]')).toBeNull();
});
it('DONE without a review says so', () => {
  expect(heading(run(host({ text: '**STATUS: DONE**\n\nVenue B wins.' }))).textContent).toBe('Done, not reviewed');
});
it('DECISION NEEDED shows a Decide row with the question', () => {
  const c = run(host({ text: 'Venue B wins.\n\n**DECIDE:** Book venue B?' }, { card: { status: 'DECISION NEEDED' } }));
  expect(heading(c).textContent).toBe('Decision needed');
  expect(heading(c).dataset.tone).toBe('decision');
  const row = c.querySelector('[data-field="decide"]') as HTMLElement;
  expect(row.textContent).toBe('Decide Book venue B?');
  expect(c.querySelector('.chief-callback-body')?.textContent).toContain('Venue B wins.');
  expect(c.querySelector('.chief-callback-body > .native-message, .chief-callback-body')?.textContent?.match(/Book venue B/g)).toHaveLength(1);
});
it('a needs_user review: "Decision needed" with its question; a not_met review: "Sent back"', () => {
  let c = run(review('needs_user', { user_question: 'Does the phone show it?' }), host());
  expect(heading(c).textContent).toBe('Decision needed');
  expect(heading(c).dataset.tone).toBe('decision');
  expect((c.querySelector('[data-field="decide"]') as HTMLElement).textContent).toBe('Decide Does the phone show it?');
  cleanup();
  c = run(review('not_met'), host());
  expect(heading(c).textContent).toBe('Sent back');
});
it('YOU CHECK from the host card snapshot; BLOCKED and failed states', () => {
  let c = run(host({}, { card: { status: 'NEEDS YOUR CHECK', you_check: 'Open it on your phone.' } }));
  expect(heading(c).textContent).toBe('Needs your check');
  expect((c.querySelector('[data-field="decide"]') as HTMLElement).textContent).toBe('You check Open it on your phone.');
  cleanup();
  c = run(host({}, { card: { status: 'BLOCKED' } }));
  expect(heading(c).textContent).toBe('Blocked');
  expect(heading(c).dataset.tone).toBe('danger');
  cleanup();
  c = run(host({}, { state: 'failed' }));
  expect(heading(c).textContent).toBe('Failed');
  expect(heading(c).dataset.tone).toBe('danger');
});
it('debrief falls back to the card result; proof phrase and image sit in a Proof row', () => {
  let c = run(host({ text: '**PROOF:** Checked on phone' }, { card: { status: 'DONE', tldr: 'Venue B is cheapest.' } }));
  expect(c.querySelector('.chief-callback-tldr')?.textContent).toBe('Venue B is cheapest.');
  expect((c.querySelector('[data-field="proof"]') as HTMLElement).textContent).toBe('Proof Checked on phone');
  cleanup();
  c = run(host({ text: 'Venue B wins.\n\n**PROOF:** Quote table\n![Quote table](https://example.org/table.png)' }));
  const proof = c.querySelector('.chief-callback-proof')!;
  expect(proof.querySelector('img')).not.toBeNull();
  expect(c.querySelector('.chief-callback-tldr')).toBeNull();
  expect(c.querySelector('.chief-callback-body')!.firstElementChild).toBe(proof);
  expect(c.querySelectorAll('img')).toHaveLength(1);
  cleanup();
  c = run(host({ text: 'Venue B wins.' }, { card: { proof: 'Ran the suite' } }));
  expect((c.querySelector('[data-field="proof"]') as HTMLElement).textContent).toBe('Proof Ran the suite');
});
it('Proof and Decide rows render inline markdown: links keep their href', () => {
  const c = run(host({ text: 'Done.\n\n**PROOF:** Tested, see [preview](https://example.com/x) and `npm test`\n\n**DECIDE:** Ship **now**?' }));
  const proof = c.querySelector('[data-field="proof"]') as HTMLElement;
  expect(proof.querySelector('a')?.getAttribute('href')).toBe('https://example.com/x');
  expect(proof.querySelector('code')?.textContent).toBe('npm test');
  expect(proof.firstElementChild?.tagName).toBe('STRONG');
  expect((c.querySelector('[data-field="decide"]') as HTMLElement).querySelector('strong + span strong')?.textContent).toBe('now');
});
it('legacy thread card: ASK moves to Request once, STATUS drives the label, the debrief keeps the rest', () => {
  const reply = ['**STATUS: DONE**', '', '**ASK**', '- Compare three venue quotes → pick one before Friday', '', '**PROOF**', 'Venue B is cheapest.', '![Quote table](https://example.org/table.png)', '', '**RESULT:** Venue B wins.'].join('\n');
  const c = run(host({ text: reply }));
  expect(c.querySelector('.chief-callback-request-text')?.textContent).toBe('Compare three venue quotes → pick one before Friday');
  expect(c.textContent?.match(/pick one before Friday/g)).toHaveLength(1);
  expect(heading(c).textContent).toBe('Done, not reviewed');
  expect(c.querySelector('.chief-callback-body')?.textContent).toContain('Venue B wins.');
  expect((c.querySelector('[data-field="proof"]') as HTMLElement).textContent).toBe('Proof Venue B is cheapest.');
});
it('several targets: each has its own header and request, the body keeps its fields as written', () => {
  const t = meta(longRequest).targets[0];
  const callback = { id: 'multi', targets: [{ ...t, thread: 'a', title: 'First job', subject: 'First goal', card: { status: 'DONE' } }, { ...t, thread: 'b', title: 'Second job', state: 'failed', trigger: undefined, subject: undefined }] };
  const { container } = render(<ThreadTranscript masterChief messages={[longRequest, { id: 'r', role: 'assistant', text: 'Both.\n\n**PROOF:** Ran both\n\n**DECIDE:** Retry b?', callback }]} />);
  expect(Array.from(container.querySelectorAll('.chief-callback-request-text')).map(e => e.textContent)).toEqual(['First goal']);
  expect(Array.from(container.querySelectorAll('.chief-callback-heading strong')).map(e => e.textContent)).toEqual(['Done, not reviewed', 'Failed']);
  expect(container.querySelector('[data-field]')).toBeNull();
  expect(container.querySelector('.chief-callback-body')?.textContent).toContain('Retry b?');
});

it.each(['compact', 'comfortable'] as const)('dismisses only one report, saved on the host, preserving the task and future reports (%s)', async density => {
  const openThread = vi.fn(), stop = vi.fn(), approve = vi.fn();
  const saved = vi.fn(async (_ids: string[]) => {});
  const task = { id: 'watch', kind: 'monitor', description: 'Monitor', status: 'running' as const };
  const overdue = { ...messages.at(-1)!, id: 'overdue', callback: undefined,
    report_back: { ...messages.at(-1)!.report_back!, state: 'expired' }, text: 'Still waiting.' };
  const rows = [...messages.slice(0, -1), overdue];
  const before = JSON.stringify({ rows, task });
  const tree = (history: Message[], dismissed: string[] = []) => <ThreadLinksContext.Provider value={{ openThread, threadInfo: () => undefined }}>
    <ThreadTranscript masterChief threadId="chief" messages={history} density={density} tasks={[task]} onStopTask={stop} dismissedCallbacks={dismissed} onDismissCallbacks={saved}>
      <button onClick={approve}>Approve</button>
    </ThreadTranscript>
  </ThreadLinksContext.Provider>;
  const view = render(tree(rows));
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss update: Review b' }));
  expect(saved).toHaveBeenCalledWith(['wake-b']);
  expect(screen.queryByText('I checked the dates.')).toBeNull();
  expect(screen.getByText('Overdue')).toBeTruthy();
  expect(localStorage.getItem('freddai.chief.dismissed.wake-b')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Dismiss update/ }));
  expect(saved).toHaveBeenLastCalledWith(['overdue']);
  expect(screen.queryByText('Still waiting.')).toBeNull();
  view.rerender(tree([...rows, messages.at(-1)!], ['wake-b', 'overdue']));
  expect(screen.getAllByRole('region', { name: 'Delegated work update' })).toHaveLength(1);
  expect(screen.getByText('Brief ready.')).toBeTruthy();
  expect(screen.getByText('Room 2.')).toBeTruthy();
  expect(JSON.stringify({ rows, task })).toBe(before);
  expect(stop).not.toHaveBeenCalled();
  expect(openThread).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Approve'));
  expect(approve).toHaveBeenCalledOnce();
});
const dismissTree = (props: { dismissed?: string[]; save?: (ids: string[]) => Promise<void> }) =>
  <ThreadTranscript masterChief threadId="chief" messages={messages.slice(0, 6)} dismissedCallbacks={props.dismissed} onDismissCallbacks={props.save} />;
it('a card the host lists as dismissed is not rendered, and a snapshot that adds the id hides a visible card (another device dismissed it)', () => {
  const first = render(dismissTree({ dismissed: ['wake-b'] }));
  expect(screen.queryByRole('region', { name: 'Delegated work update' })).toBeNull();
  first.unmount();
  const view = render(dismissTree({ dismissed: [] }));
  expect(screen.getAllByRole('region', { name: 'Delegated work update' })).toHaveLength(1);
  view.rerender(dismissTree({ dismissed: ['wake-b'] }));
  expect(screen.queryByRole('region', { name: 'Delegated work update' })).toBeNull();
});
it('without a host save the click still hides the card in memory only', () => {
  render(dismissTree({}));
  fireEvent.click(screen.getByRole('button', { name: /Dismiss update/ }));
  expect(screen.queryByRole('region', { name: 'Delegated work update' })).toBeNull();
  expect(localStorage.getItem('freddai.chief.dismissed.wake-b')).toBeNull();
});
it('the dismiss X has a tooltip and label, is reachable by Tab, and Enter or Space dismisses', async () => {
  const keys = userEvent.setup();
  for (const key of ['{Enter}', ' ']) {
    const save = vi.fn(() => Promise.resolve());
    const view = render(dismissTree({ save }));
    const x = screen.getByRole('button', { name: /Dismiss update/ });
    expect(x.getAttribute('title')).toBe('Dismiss this update');
    expect(x.getAttribute('aria-label')).toBe('Dismiss update: Review b');
    for (let i = 0; i < 6 && document.activeElement !== x; i++) await keys.tab();
    expect(document.activeElement).toBe(x);
    await keys.keyboard(key);
    expect(screen.queryByRole('region', { name: 'Delegated work update' })).toBeNull();
    expect(save).toHaveBeenCalledOnce();
    view.unmount();
  }
});
it('a failed save brings the card back with the error and a structured warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    render(dismissTree({ save: () => Promise.reject(new Error('host down')) }));
    fireEvent.click(screen.getByRole('button', { name: /Dismiss update/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Couldn’t save dismissal. Try again.');
    expect(screen.getAllByRole('region', { name: 'Delegated work update' })).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith('chief.dismissal_save_failed', { id: 'wake-b', error: 'Error: host down' });
  } finally { warn.mockRestore(); }
});
describe('legacy device-local dismissals', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { localStorage.clear(); });
  it('still hide the card on this device before the host has them', () => {
    localStorage.setItem('freddai.chief.dismissed.wake-b', '1');
    render(dismissTree({}));
    expect(screen.queryByRole('region', { name: 'Delegated work update' })).toBeNull();
  });
  it('are sent to the host once, marked, not resent on a second mount, and retried after a failure', async () => {
    localStorage.setItem('freddai.chief.dismissed.wake-b', '1');
    localStorage.setItem('freddai.chief.dismissed.old', '1');
    localStorage.setItem('freddai.chief.dismissed.nope', '0');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {}), warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const save = vi.fn<(ids: string[]) => Promise<void>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
      const first = render(dismissTree({ save }));
      await waitFor(() => expect(warn).toHaveBeenCalledWith('chief.dismissal_migration_failed', expect.objectContaining({ thread: 'chief' })));
      expect(localStorage.getItem('freddai.chief.dismissedMigrated.chief')).toBeNull();
      expect(localStorage.getItem('freddai.chief.dismissed.old')).toBe('1');
      first.unmount();
      const second = render(dismissTree({ save }));
      await waitFor(() => expect(localStorage.getItem('freddai.chief.dismissedMigrated.chief')).toBe('1'));
      expect(save).toHaveBeenCalledTimes(2);
      expect([...save.mock.calls[1][0]].sort()).toEqual(['old', 'wake-b']);
      expect(info).toHaveBeenCalledWith('chief.dismissal_migrated', { thread: 'chief', count: 2 });
      expect(localStorage.getItem('freddai.chief.dismissed.old')).toBe('1');
      second.unmount();
      render(dismissTree({ save }));
      await Promise.resolve();
      expect(save).toHaveBeenCalledTimes(2);
    } finally { info.mockRestore(); warn.mockRestore(); }
  });
  it('skips ids the host already has and does nothing when no host save exists', async () => {
    localStorage.setItem('freddai.chief.dismissed.old', '1');
    const save = vi.fn(async (_ids: string[]) => {});
    render(dismissTree({ dismissed: ['old'], save }));
    await waitFor(() => expect(localStorage.getItem('freddai.chief.dismissedMigrated.chief')).toBe('1'));
    expect(save).not.toHaveBeenCalled();
    cleanup();
    localStorage.clear(); localStorage.setItem('freddai.chief.dismissed.old', '1');
    render(dismissTree({}));
    expect(localStorage.getItem('freddai.chief.dismissedMigrated.chief')).toBeNull();
  });
});

it.each(['compact', 'comfortable'] as const)('stacks a wrapping thread link, status, request, proof and one action-led closing section (%s)', density => {
  const title = 'Workshop venues for January ' + 'international'.repeat(12);
  const openThread = vi.fn();
  const reply = host({ text: [
    'The hold expires at noon.', '**STATUS: DECISION NEEDED**', '**RESULT:** The hold expires at noon.',
    '**PROOF:** [Quote](https://example.org/quote)', '**DECIDE:** Book it?', '**NEXT:** Send a deposit.',
  ].join('\n') }, { title });
  const { container } = render(<ThreadLinksContext.Provider value={{ openThread, threadInfo: () => undefined }}>
    <ThreadTranscript masterChief messages={[longRequest, reply]} density={density} />
  </ThreadLinksContext.Provider>);
  const region = screen.getByRole('region');
  const link = within(region).getByRole('button', { name: 'Open thread: ' + title });
  const parts = [link, within(region).getByRole('button', { name: /Dismiss update/ }), heading(container),
    within(region).getByText('Request'), within(region).getByRole('link'), within(region).getByText('Decide'), within(region).getByText('The hold expires at noon.')];
  parts.slice(1).forEach((node, i) => expect(parts[i].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy());
  expect(region.querySelectorAll('.chief-callback-closing')).toHaveLength(1);
  expect(region.textContent?.match(/hold expires/g)).toHaveLength(1);
  expect(region.textContent).not.toContain('Send a deposit');
  fireEvent.click(link);
  expect(openThread).toHaveBeenCalledWith('work-long');
  const toggle = within(region).getByRole('button', { name: 'Show full request' });
  const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  for (const expanded of [true, false]) {
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe(String(expanded));
    expect(panel.hidden).toBe(!expanded);
  }
});

it('leaves only title, status and dismiss when the update has no other fields', () => {
  const c = run(host({ text: '**STATUS: DONE**' }, { trigger: undefined, subject: undefined }));
  const region = c.querySelector('.chief-callback')!;
  expect(region.querySelector('.chief-callback-request, .chief-callback-proof, .chief-callback-closing > *')).toBeNull();
  expect(region.textContent).toBe('Review longDone, not reviewed');
});
it('promotes NEXT, suppresses identical fallback text and shows no chevron for an empty trigger', () => {
  const c = run(host({ text: '**NEXT:** Send the deposit.' }, { card: { tldr: 'Send the deposit.' }, trigger: { id: 'absent', excerpt: '' } }));
  expect(c.querySelector('.chief-callback-closing')?.textContent).toBe('Next Send the deposit.');
  expect(c.querySelector('.chief-callback-request-toggle')).toBeNull();
});
it('keeps proof attachments with their originating message and renders each thumbnail only once', () => {
  const file = { id: 'shot', name: 'shot.png', bytes: 50, mime: 'image/png', sha256: 'hash' };
  const reply = host({ text: '**PROOF:**\n![Screen](attachment:shot.png)\n![Screen](attachment:shot.png)', attachments: [file] });
  const { container } = render(<ThreadTranscript masterChief messages={[reply]} renderAttachmentImage={(image, alt) => <span>{alt} {image.name}</span>} />);
  expect(screen.getByText('Screen shot.png').closest('.chief-callback-proof')).toBeTruthy();
  expect(container.querySelector('.attachment-chip, .attachment-missing, .chief-callback-closing > *')).toBeNull();
});
