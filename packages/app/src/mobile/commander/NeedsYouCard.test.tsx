import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Todo } from '../../desktop/commander/api';
import { disconnectedClient, type CommanderClient, type CompanionClient, type CompanionThread } from '../companion';
import { CommanderPanel, waitingCount } from './CommanderChrome';
import type { CommanderData } from './useCommanderData';

afterEach(cleanup);

const todo = (id: string, extra: Partial<Todo> = {}): Todo => ({
  id, title: `Todo ${id}`, description: null, project: 'lucy', owner: 'thread', thread: 'th-1', status: 'needs_review', due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: '2026-11-07T10:00:00Z', updated_at: '2026-11-07T10:00:00Z', history: [], ...extra,
});
const projects = [{ id: 'lucy', name: 'Lucy Web', color: '#2fa37a', canStart: true }];
const thread = (status: string, text: string): CompanionThread => ({
  id: 'th-1', project: 'lucy', title: 'Scout merge', status, updated: Date.now() - 3_600_000, messages: [{ id: 'm1', role: 'user', text: 'merge it' }, { id: 'm2', role: 'assistant', text }],
  canReply: true, queued: 0, error: null,
  // The host's row summary; the digest is parsed once, in Rust.
  summary: { message_count: 2, user_message_count: 1, first_user_text: 'merge it', last_assistant_text: text, last_message_at: null,
    last_assistant_digest: text === DECIDE ? { status: null, tldr: 'Two ways to land it.', decide: '- Commit baselines\n- Skip them', you_check: null } : null },
});
const DECIDE = '**TLDR**\nTwo ways to land it.\n\n**DECIDE**\n- Commit baselines\n- Skip them\n';
const data = (todos: Todo[]): CommanderData => ({ state: null, proposals: [], todos, notes: [], activity: [], activityError: '', exists: true, loaded: true, error: '', loading: false, refresh: vi.fn(async () => {}), ensure: vi.fn() });
function setup(t: Todo, th: CompanionThread, { saveTodo = vi.fn(async (x: Partial<Todo>) => todo(x.id!, x)), reply = vi.fn(async () => {}), onOpenThread = vi.fn() } = {}) {
  const client = { ...disconnectedClient, reply, commander: { saveTodo } as unknown as CommanderClient } as CompanionClient;
  const d = data([t]);
  render(<CommanderPanel tab="waiting" client={client} data={d} projects={projects} allThreads={[th]} onOpenThread={onOpenThread} />);
  return { saveTodo, reply, onOpenThread, d };
}

it('a decision to-do shows the thread, pill, stripped headline, decide text and options; an option replies into the thread then saves in_progress', async () => {
  const { saveTodo, reply, onOpenThread, d } = setup(todo('d', { title: 'Decide: Commit the baselines?' }), thread('running', DECIDE));
  fireEvent.click(screen.getByRole('button', { name: 'Scout merge' }));
  expect(onOpenThread).toHaveBeenCalledWith('th-1');
  expect(screen.getByText('Decision needed')).toBeTruthy();
  expect(screen.getByText('Still running')).toBeTruthy();
  expect(screen.getByText('Commit the baselines?')).toBeTruthy();
  expect(screen.queryByText(/Commit baselines - Skip them/)).toBeNull(); // options live only on the buttons
  expect(screen.getByRole('button', { name: 'Commit baselines' })).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'Answer the thread' })).toBeTruthy();
  expect(screen.queryByText(/If you say/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Skip them' }));
  await waitFor(() => expect(saveTodo).toHaveBeenCalledWith({ id: 'd', status: 'in_progress' }));
  expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'th-1', prompt: 'Decision on “Commit the baselines?”: Skip them' }));
  expect(d.refresh).toHaveBeenCalled();
});

it('a rejected send shows the error, keeps the typed text and saves nothing', async () => {
  const reply = vi.fn().mockRejectedValue(new Error('Mac offline')), saveTodo = vi.fn();
  setup(todo('d', { title: 'Decide: Commit the baselines?' }), thread('done', DECIDE), { reply, saveTodo });
  const box = screen.getByRole('textbox', { name: 'Answer the thread' }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'Neither' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Mac offline');
  expect(box.value).toBe('Neither');
  expect(saveTodo).not.toHaveBeenCalled();
});

it('says so when the answer was sent but the to-do save failed', async () => {
  const saveTodo = vi.fn().mockRejectedValue(new Error('disk full'));
  setup(todo('d', { title: 'Decide: Commit the baselines?' }), thread('done', DECIDE), { saveTodo });
  fireEvent.click(screen.getByRole('button', { name: 'Skip them' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Your answer was sent to the thread, but updating the to-do failed: disk full');
});

it('a review to-do shows Result to review with no reply input and the three actions save the right status', async () => {
  const { saveTodo } = setup(todo('r', { title: 'Review: pricing page' }), thread('done', 'All done.'));
  expect(screen.getByText('Result to review')).toBeTruthy();
  expect(screen.queryByText('Idle, finished')).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Answer the thread' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: "Yes, it's done" }));
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ id: 'r', status: 'done', completion_basis: 'user_confirmed' }));
  fireEvent.click(screen.getByRole('button', { name: 'Drop it' }));
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ id: 'r', status: 'dropped' }));
  expect(screen.getByRole('button', { name: "Yes, it's done" }).getAttribute('title')).toContain('marked done');
  const card = screen.getByRole('listitem', { name: /To-do to review/ });
  const actionNames = Array.from(card.querySelectorAll('.cm-needs-action')).map((b) => b.getAttribute('aria-label'));
  expect(actionNames).toEqual(["Yes, it's done", 'Drop it', 'Open thread']);
  expect(within(card).queryByRole('button', { name: 'No, needs more work' })).toBeNull();
});

it('a thread waiting inside itself shows Answer in thread and no reply input', () => {
  const { onOpenThread } = setup(todo('d', { title: 'Decide: Commit the baselines?' }), thread('waiting', DECIDE));
  expect(screen.getByText('This thread is waiting on a question or permission inside the thread.')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Answer the thread' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Answer in thread' }));
  expect(onOpenThread).toHaveBeenCalledWith('th-1');
});

it('an older host sends no summary: the card falls back to the plain last assistant text, with no options', () => {
  const th = { ...thread('done', DECIDE), summary: undefined };
  setup(todo('d', { title: 'Decide: Commit the baselines?' }), th);
  expect(screen.queryByRole('button', { name: 'Skip them' })).toBeNull();
  expect(screen.getByText(/TLDR/)).toBeTruthy();
});

it('the card shows a one-line plain ask and the result as rendered markdown, without raw asterisks or status lines', () => {
  setup(todo('m', { title: '## Evidence', description: '## Evidence\n- `x` details' }), thread('done', '**Done:** mailbox checked.\n\n**STATUS: DONE**\n\n**PROOF**\n- **Done:** sent'));
  const card = screen.getByRole('listitem', { name: /To-do to review/ });
  expect(card.querySelector('.cm-needs-ask')?.textContent).toContain('Evidence');
  expect(card.querySelector('.cm-needs-ask')?.textContent).not.toContain('##');
  expect(card.querySelector('.cm-needs-result strong')?.textContent).toBe('Done:');
  expect(card.querySelector('.cm-needs-result')?.textContent).not.toContain('*');
  expect(card.textContent).toContain('DONE');
  expect(card.textContent).not.toContain('Idle, finished');
  expect(card.textContent).not.toContain('Thread status');
});

it('shows user_question bold above "You asked" with the Decision needed badge', () => {
  setup(todo('q', { title: 'Review the pricing page', user_question: 'Ship it today?' }), thread('done', 'All done.'));
  const q = screen.getByText('Ship it today?');
  expect(q.tagName).toBe('STRONG');
  expect(screen.getByText('Decision needed')).toBeTruthy();
  expect(q.compareDocumentPosition(screen.getByText('You asked')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

// Regression: two needs_review to-dos for one thread (auto-created + Commander-added) showed as two identical cards.
function setupPair(saveTodo = vi.fn(async (x: Partial<Todo>) => todo(x.id!, x))) {
  const client = { ...disconnectedClient, commander: { saveTodo } as unknown as CommanderClient } as CompanionClient;
  const d = data([todo('auto', { title: 'Raw prompt: fix the loop', owner: 'thread' }), todo('cur', { title: 'Review the loop fix', owner: 'commander', updated_at: '2026-11-07T10:00:09Z' }), todo('solo', { title: 'Pick a hero', thread: null, owner: 'me' })]);
  render(<CommanderPanel tab="waiting" client={client} data={d} projects={projects} allThreads={[thread('done', 'Fixed.')]} onOpenThread={vi.fn()} />);
  return saveTodo;
}
it('one card for a same-thread pair, with an Also line and a grouped count', () => {
  setupPair();
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  const c = screen.getByRole('listitem', { name: 'To-do to review: Review the loop fix' });
  expect(within(c).getByText('Also: Raw prompt: fix the loop')).toBeTruthy();
  expect(waitingCount(data([todo('auto'), todo('cur', { owner: 'commander' })]))).toBe(1);
});
it('dropping the merged card drops every to-do in it', async () => {
  const saveTodo = setupPair();
  fireEvent.click(within(screen.getByRole('listitem', { name: 'To-do to review: Review the loop fix' })).getByRole('button', { name: 'Drop it' }));
  await waitFor(() => expect(saveTodo).toHaveBeenCalledTimes(2));
  expect(saveTodo.mock.calls.map(c => c[0].id).sort()).toEqual(['auto', 'cur']);
});
