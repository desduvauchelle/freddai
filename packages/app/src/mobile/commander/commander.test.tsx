import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Proposal, Todo } from '../../desktop/commander/api';
import { CompanionDashboard } from '../CompanionDashboard';
import { disconnectedClient, type CompanionClient, type CommanderClient } from '../companion';
import { createFixtureClient } from '../fixture-client';
import { MobileApp } from '../MobileApp';
import { ApprovalCard, CommanderPanel, CommanderSheet } from './CommanderChrome';
import type { CommanderData } from './useCommanderData';

vi.mock('../../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
// These tests drive the Master Chief cluster, which lives in the dashboard's Master Chief segment.
beforeEach(() => { localStorage.clear(); localStorage.setItem('freddai.dashboard.mobileView', 'chief'); });
afterEach(cleanup);

const proposal = (extra: Partial<Proposal> = {}): Proposal => ({
  id: 'p1', tool: 'freddai_start_task', summary: 'Start a task in Lucy Web', project: 'lucy', arguments: { prompt: 'Add a pricing FAQ.' },
  status: 'pending', result: null, error: null, thread: null, created_at: '2026-11-07T10:00:00Z', decided_at: null, ...extra,
});
const todo = (id: string, project: string | null, extra: Partial<Todo> = {}): Todo => ({
  id, title: `Todo ${id}`, description: null, project, owner: 'me', thread: null, status: 'open', due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: '2026-11-07T10:00:00Z', updated_at: '2026-11-07T10:00:00Z', history: [], ...extra,
});
const projects = [{ id: 'lucy', name: 'Lucy Web', color: '#2fa37a', canStart: true }, { id: 'freddai', name: 'Freddai', color: '#7c6cf0', canStart: true }];

it('renders the Commander cluster above the projects and opens the screen from the avatar and the pill', async () => {
  const onOpen = vi.fn();
  const client = createFixtureClient();
  const snapshot = await client.snapshot(new AbortController().signal);
  render(<CompanionDashboard client={client} snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} onOpenCommander={onOpen} onSendCommander={vi.fn()} />);
  const cluster = await screen.findByRole('region', { name: 'Master Chief cluster' });
  expect(within(cluster).getByRole('button', { name: 'Open Master Chief' })).toBeTruthy();
  expect(within(cluster).getByRole('button', { name: 'Message Master Chief' })).toBeTruthy();
  expect(within(cluster).getByRole('button', { name: /Dictate task in Master Chief/ })).toBeTruthy();
  const pill = await within(cluster).findByRole('button', { name: /status: 1 running · 2 done/ });
  expect(pill.textContent).toBe('1 running2 done');
  expect(cluster.textContent).not.toMatch(/needs? you/i);
  expect(cluster.querySelector('[data-needs]')).toBeNull();
  // The commander project is the cluster, not a card in the project list.
  expect(screen.queryByRole('article', { name: 'Project Master Chief' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  expect(screen.getByRole('article', { name: 'Project Freddai' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Master Chief' }));
  const again = await screen.findByRole('region', { name: 'Master Chief cluster' });
  fireEvent.click(within(again).getByRole('button', { name: 'Open Master Chief' }));
  fireEvent.click(await within(again).findByRole('button', { name: /status: 1 running/ }));
  expect(onOpen).toHaveBeenCalledTimes(2);
});

it('opens the established Commander thread from plus without a separate composer', async () => {
  const client = createFixtureClient(), snapshot = await client.snapshot(new AbortController().signal), onOpen = vi.fn(), onSend = vi.fn();
  render(<CompanionDashboard client={client} snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} onOpenCommander={onOpen} onSendCommander={onSend} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Message Master Chief' }));
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onSend).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox', { name: 'Message to Master Chief' })).toBeNull();
});

it('hides the cluster without a commander project or client support', async () => {
  const snapshot = { projects: [{ id: 'x', name: 'X', color: '#000', canStart: true }], threads: [] };
  render(<CompanionDashboard client={createFixtureClient()} snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} onOpenCommander={vi.fn()} onSendCommander={vi.fn()} />);
  expect(screen.queryByRole('region', { name: /cluster/ })).toBeNull();
});

it('approves with an edited prompt, then shows the result and a link to the started thread', async () => {
  const respond = vi.fn<CommanderClient['respond']>().mockResolvedValue(proposal({ status: 'approved', result: 'Started a task.', thread: 'th-9', decided_at: 'now' }));
  const onOpenThread = vi.fn();
  render(<ApprovalCard proposal={proposal()} projectName="Lucy Web" respond={respond} onOpenThread={onOpenThread} />);
  fireEvent.click(screen.getByRole('button', { name: /Edit/ }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Add a pricing FAQ and a refund policy.' } });
  fireEvent.click(screen.getByRole('button', { name: /Yes/ }));
  expect((await screen.findByRole('status')).textContent).toContain('Started a task.');
  expect(respond).toHaveBeenCalledWith({ id: 'p1', approve: true, prompt: 'Add a pricing FAQ and a refund policy.' });
  fireEvent.click(screen.getByRole('button', { name: /Open thread/ }));
  expect(onOpenThread).toHaveBeenCalledWith('th-9');
});

it('declines without a prompt and keeps the card actionable with the error when responding fails', async () => {
  const respond = vi.fn<CommanderClient['respond']>().mockRejectedValueOnce(new Error('Mac host unavailable')).mockResolvedValueOnce(proposal({ status: 'declined' }));
  render(<ApprovalCard proposal={proposal()} respond={respond} />);
  fireEvent.click(screen.getByRole('button', { name: /No/ }));
  expect((await screen.findByRole('alert')).textContent).toContain('Mac host unavailable');
  // Still pending, so the user can retry.
  fireEvent.click(screen.getByRole('button', { name: /No/ }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Declined'));
  expect(respond).toHaveBeenLastCalledWith({ id: 'p1', approve: false });
});

it('shows a failed approval loudly instead of as success', () => {
  render(<ApprovalCard proposal={proposal({ status: 'failed', error: 'Project folder is missing' })} respond={vi.fn()} />);
  expect(screen.getByRole('alert').textContent).toContain('Project folder is missing');
});

const data = (over: Partial<CommanderData> = {}): CommanderData => ({ state: null, proposals: [], todos: [], notes: [], activity: [], activityError: '', exists: true, loaded: true, error: '', loading: false, refresh: vi.fn(async () => {}), ensure: vi.fn(), ...over });
const clientWith = (commander: Partial<CommanderClient>): CompanionClient => ({ ...disconnectedClient, commander: commander as CommanderClient });

it('lists a review to-do at the end of the Board tab under no heading and in no count, as a "Not reviewed" row with Mark done, Dismiss and Open thread', async () => {
  const saveTodo = vi.fn(async (t: Partial<Todo>) => todo(t.id!, null, t)), onOpenThread = vi.fn(), refresh = vi.fn(async () => {});
  const older = todo('r1', 'lucy', { status: 'needs_review', owner: 'thread', thread: 'th-1', updated_at: '2026-11-07T12:00:00Z' });
  const newer = todo('r2', 'lucy', { status: 'needs_review', updated_at: '2026-11-07T14:00:00Z' });
  const { container } = render(<CommanderPanel tab="board" client={clientWith({ saveTodo })} data={data({ todos: [older, newer], refresh })} projects={projects} board={{ ...emptyBoard, next: [boardItem('a', 'next')] }} onOpenThread={onOpenThread} />);
  expect(screen.queryByRole('list', { name: 'To-dos to review' })).toBeNull();
  const nextHeading = screen.getByText('Next').closest('div,h3,header')!;
  expect(nextHeading.textContent).toMatch(/1$/);
  const rows = container.querySelectorAll('.chief-review-rows li');
  expect([...rows].map(r => r.querySelector('.chief-row-title')!.textContent)).toEqual(['Todo r2', 'Todo r1']);
  expect(container.querySelector('section')!.lastElementChild!.className).toContain('chief-review-rows');
  const row = rows[1] as HTMLElement;
  expect(within(row).getByText('Not reviewed')).toBeTruthy();
  expect(container.textContent).not.toMatch(/needs? you/i);
  fireEvent.click(within(row).getByRole('button', { name: 'Open thread: Todo r1' }));
  expect(onOpenThread).toHaveBeenCalledWith('th-1');
  fireEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ id: 'r1', status: 'dropped' }));
  fireEvent.click(within(row).getByRole('button', { name: 'Mark done' }));
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ id: 'r1', status: 'done', completion_basis: 'user_confirmed' }));
});

const emptyBoard = { in_progress: [], next: [], done: [], recurring: [] };
const boardItem = (id: string, section: 'in_progress' | 'next') => ({ id: `todo:${id}`, title: `Todo ${id}`, section, kind: 'task' as const, updated: 'now' });

it('Board marks a to-do done, dismisses it and adds one, saving through the commander client and refreshing', async () => {
  const saveTodo = vi.fn(async (t: Partial<Todo>) => todo(t.id ?? 'new', null, t)), refresh = vi.fn(async () => {});
  render(<CommanderPanel tab="board" client={clientWith({ saveTodo })} data={data({ refresh })} projects={projects} commanderId="freddai" board={{ ...emptyBoard, next: [boardItem('a', 'next'), boardItem('b', 'next')] }} onOpenThread={vi.fn()} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'Mark done' })[0]);
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ id: 'a', status: 'done', completion_basis: 'user_confirmed' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[1]);
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ id: 'b', status: 'dropped' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'New to-do' }), { target: { value: 'Call the accountant' } });
  fireEvent.submit(screen.getByRole('textbox', { name: 'New to-do' }).closest('form')!);
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith({ title: 'Call the accountant', project: 'freddai', owner: 'me', status: 'open' }));
  expect(refresh).toHaveBeenCalledTimes(3);
});

it('Board shows a failed to-do save loudly and a manager adds to its own project', async () => {
  const saveTodo = vi.fn().mockRejectedValue(new Error('disk full'));
  render(<CommanderPanel tab="board" scope={{ kind: 'manager', projectId: 'lucy', projectName: 'Lucy Web' }} client={clientWith({ saveTodo })} data={data()} projects={projects} board={{ ...emptyBoard, in_progress: [boardItem('a', 'in_progress')] }} onOpenThread={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));
  expect((await screen.findByRole('alert')).textContent).toContain('disk full');
  expect(screen.queryByRole('combobox', { name: 'To-do project' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'New to-do' }), { target: { value: 'Ship it' } });
  fireEvent.submit(screen.getByRole('textbox', { name: 'New to-do' }).closest('form')!);
  await waitFor(() => expect(saveTodo).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Ship it', project: 'lucy' }), 'lucy'));
});

it("a manager's Threads tab lists every thread of its project merged with delegated ones, newest first, without archived ones", () => {
  const t = (id: string, project: string, updated: number, extra = {}) => ({ id, title: `Thread ${id}`, project, status: 'done', updated, ...extra });
  render(<CommanderPanel tab="threads" scope={{ kind: 'manager', projectId: 'lucy', projectName: 'Lucy Web' }} client={clientWith({})} data={data()} projects={projects}
    threads={[t('deleg', 'freddai', 5)]} allThreads={[t('old', 'lucy', 1), t('new', 'lucy', 9), t('gone', 'lucy', 7, { archived: true }), t('other', 'freddai', 8)]} onOpenThread={vi.fn()} />);
  const list = screen.getByRole('list', { name: 'Threads in Lucy Web' });
  expect(within(list).getAllByRole('button').map(b => b.textContent)).toEqual(['Thread new', 'Thread deleg', 'Thread old']);
});

it('reports a failed review to-do save loudly in the Board tab', async () => {
  const saveTodo = vi.fn().mockRejectedValue(new Error('disk full'));
  const review = todo('r', 'lucy', { status: 'needs_review' });
  render(<CommanderPanel tab="board" client={clientWith({ saveTodo, respond: vi.fn() })} data={data({ proposals: [proposal()], todos: [review] })} projects={projects} onOpenThread={vi.fn()} />);
  expect(screen.queryByRole('article', { name: /Proposal:/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect((await screen.findByRole('alert')).textContent).toContain('disk full');
});

it('shows the sheet tabs without a Needs you tab, reports tab changes and closes from the backdrop', () => {
  const onTab = vi.fn(), onClose = vi.fn();
  render(<CommanderSheet open onClose={onClose} tab="board" onTab={onTab}><p>body</p></CommanderSheet>);
  expect(screen.getByRole('dialog', { name: 'Master Chief' }).getAttribute('data-detent')).toBe('medium');
  expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Board', 'Activity', 'Threads', 'Notes', 'Settings']);
  fireEvent.click(screen.getByRole('tab', { name: /Notes/ }));
  expect(onTab).toHaveBeenCalledWith('notes');
  fireEvent.click(screen.getByRole('button', { name: 'Expand sheet' }));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Expand sheet' }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('button', { name: 'Close Master Chief sheet' }));
  expect(onClose).toHaveBeenCalled();
});

it('nested sheet renders the tabs and body in place with no backdrop, grabber or modal semantics, and Escape closes it', () => {
  const onTab = vi.fn(), onClose = vi.fn();
  const { container } = render(<CommanderSheet nested open onClose={onClose} tab="board" onTab={onTab}><p>body</p></CommanderSheet>);
  expect(container.querySelector('.companion-sheet-root')?.hasAttribute('data-nested')).toBe(true);
  const region = screen.getByRole('region', { name: 'Master Chief' });
  expect(region.getAttribute('aria-modal')).toBeNull();
  expect(region.hasAttribute('data-detent')).toBe(false);
  expect(screen.getByRole('tablist', { name: 'Master Chief sections' })).toBeTruthy();
  expect(screen.getByText('body')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Close Master Chief sheet' })).toBeNull();
  expect(container.querySelector('.companion-sheet-backdrop, .companion-sheet-grabber')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: /Notes/ }));
  expect(onTab).toHaveBeenCalledWith('notes');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).toHaveBeenCalled();
});

it('opens the Commander chat with a compact header, a clean avatar, no Needs you tab and the held action asked inline at the end of the transcript', async () => {
  const client = createFixtureClient();
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
  const header = await screen.findByRole('banner', { name: 'Master Chief header' });
  expect(within(header).queryByText(/needs you ·/)).toBeNull();
  expect(await screen.findByText(/Two things need you/)).toBeTruthy();
  expect(screen.queryByRole('tab')).toBeNull();
  // The fixture's pending proposal has no originating conversation, so it is asked here, in the main conversation.
  const group = await screen.findByRole('group', { name: 'Needs your answer' });
  expect(within(group).getAllByRole('article')).toHaveLength(1);
  expect(document.querySelector('.companion-compose-area [aria-label*="approval" i], .companion-compose-area .proposal-questions, .companion-compose-area .commander-card')).toBeNull();
  const avatar = await within(header).findByRole('button', { name: /open Board, Activity, Threads and Notes/ });
  expect(within(header).queryByRole('status')).toBeNull();
  expect(header.querySelector('[data-needs], .companion-fh-badge')).toBeNull();
  fireEvent.click(avatar);
  expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Board', 'Activity', 'Threads', 'Notes', 'Settings']);
  expect(screen.getByRole('tab', { name: 'Board' }).getAttribute('aria-selected')).toBe('true');
  expect(await screen.findByRole('textbox', { name: 'New to-do' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: /Notes/ }));
  expect(await screen.findByText('Weekly focus')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close Master Chief sheet' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => {});
});

it('fixture client exposes the commander project and proxies the operations', async () => {
  const client = createFixtureClient();
  const snapshot = await client.snapshot(new AbortController().signal);
  expect(snapshot.projects[0]).toMatchObject({ id: 'commander', kind: 'commander' });
  expect(snapshot.projects[0].objective).toBeTruthy();
  const state = await client.commander!.state();
  expect(state.thread_id).toBe('cmd1');
  expect('path' in state.project).toBe(false);
  expect((await client.commander!.proposals()).filter(p => p.status === 'pending')).toHaveLength(1);
  const declined = await client.commander!.respond({ id: 'fx-prop-1', approve: false });
  expect(declined.status).toBe('declined');
  const saved = await client.commander!.saveTodo({ title: 'Call the accountant', project: 'freddai' });
  expect((await client.commander!.todos()).some(t => t.id === saved.id)).toBe(true);
  expect((await client.commander!.readNote('weekly-focus')).body).toContain('Ship companion Commander');
});

it('lists hidden background work in the avatar sheet and opens it from there', async () => {
  const client = createFixtureClient(), snapshot = await client.snapshot(new AbortController().signal);
  const bg = { ...snapshot.threads[0], id: 'background', project: 'commander', title: 'Background research', status: 'running', origin: { kind: 'commander' } };
  const readSnapshot = client.snapshot;
  client.snapshot = async (...args) => { const data = await readSnapshot(...args); return { ...data, threads: [...data.threads, bg] }; };
  render(<MobileApp client={client} />);
  await screen.findByRole('button', { name: 'Master Chief' });
  expect(screen.queryByText('Background research')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Master Chief' }));
  const header = await screen.findByRole('banner', { name: 'Master Chief header' });
  fireEvent.click(within(header).getByRole('button', { name: /open Board/ }));
  fireEvent.click(screen.getByRole('tab', { name: 'Threads' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Background research' }));
  expect(screen.queryByRole('dialog', { name: 'Master Chief' })).toBeNull();
});

it('continues the main conversation when a new composer targets Commander', async () => {
  const client = createFixtureClient();
  client.start = vi.fn(client.start); client.reply = vi.fn(client.reply);
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'New thread' }));
  fireEvent.change(screen.getByRole('combobox', { name: 'New thread project' }), { target: { value: 'commander' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'New thread prompt' }), { target: { value: 'Review my priorities' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'cmd1', prompt: 'Review my priorities' })));
  expect(client.start).not.toHaveBeenCalled();
});

it('shows the email provenance of a suggestion as plain text', () => {
  const { container } = render(<ApprovalCard proposal={proposal({ source: { kind: 'email', account: 'me@example.com', from: 'Sam <sam@acme.test>', subject: '<i>Quote</i>', date: '2026-11-07T09:00:00Z', message_id: 'm', thread_id: 't', reason: 'Sam wants a quote.' } })} respond={vi.fn()} />);
  expect(screen.getByText('From an email')).toBeTruthy();
  expect(container.querySelector('.commander-card-source')?.textContent).toContain('Sam <sam@acme.test>');
  expect(container.querySelector('.commander-card-source')?.textContent).toContain('<i>Quote</i>');
  expect(container.querySelector('.commander-card-source i')).toBeNull();
  expect(screen.getByText('Sam wants a quote.')).toBeTruthy();
});
it('shows no email rows for a proposal without a source', () => {
  render(<ApprovalCard proposal={proposal()} respond={vi.fn()} />);
  expect(screen.queryByText('From an email')).toBeNull();
});
