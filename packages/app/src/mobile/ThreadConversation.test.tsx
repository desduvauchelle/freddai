import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ThreadConversation, type EmbeddedComposer, type ThreadConversationServices } from './ThreadConversation';
import type { CompanionClient, CompanionSnapshot, CompanionThread } from './companion';
import type { Outgoing } from './outbox';

beforeAll(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; HTMLElement.prototype.scrollTo ??= () => {}; });
afterEach(cleanup);

const thread = (over: Partial<CompanionThread> = {}): CompanionThread => ({
  id: 't1', project: 'p1', title: 'Check the board', status: 'done', updated: 1, canReply: true, queued: 0, error: null, provider: 'claude',
  messages: [{ id: 'm1', role: 'user', text: 'is the QA column done?' }, { id: 'm2', role: 'assistant', text: 'Two cards are left in QA.' }], ...over,
});
/** What MobileApp's composer(...) supplies, reduced to spies. */
const composerStub = (over: Partial<EmbeddedComposer> = {}): ThreadConversationServices['composer'] => (_id, task) => ({
  provider: task?.provider, permission: 'ask', selection: { model: task?.options?.model || '', effort: task?.options?.effort || 'default' }, agent: 'a1',
  agentOptions: [{ id: 'a1', label: 'Claude', provider: 'claude' }], nativeModels: false, onPermissionChange: () => {}, onAgentChange: () => {}, onSelectionChange: () => {},
  files: [], onRemoveFile: () => {}, onAttach: () => {}, onPasteFiles: () => {}, attachDisabled: false, staging: false, controlsDisabled: false, clearFiles: () => {}, canReply: !!task?.canReply, ...over,
});
const snapshot = (...threads: CompanionThread[]): CompanionSnapshot => ({ projects: [{ id: 'p1', name: 'Project One', canStart: true } as never], threads });
function setup(t: CompanionThread, over: Partial<CompanionClient> = {}, composerOver: Partial<EmbeddedComposer> = {}) {
  const client = { respond: vi.fn(async () => {}), queue: vi.fn(async () => {}), ...over } as unknown as CompanionClient & { respond: ReturnType<typeof vi.fn> };
  const enqueued: Outgoing[] = [];
  const services: ThreadConversationServices = { outgoing: enqueued, enqueue: m => { enqueued.push(m); }, classify: () => true, refresh: vi.fn(), composer: composerStub(composerOver) };
  const ui = <ThreadConversation threadId={t.id} client={client} data={snapshot(t)} connected services={services} />;
  return { client, services, enqueued, ui };
}

it('renders the thread history', () => {
  const { ui } = setup(thread());
  render(ui);
  expect(screen.getByText('is the QA column done?')).toBeTruthy();
  expect(screen.getByText('Two cards are left in QA.')).toBeTruthy();
});

it('sends a reply into the outbox for that thread, with the thread options', async () => {
  const { ui, enqueued } = setup(thread({ options: { model: 'opus', effort: 'high', permission_mode: 'ask' } }));
  render(ui);
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply' }), 'and the review column?');
  await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({ thread: 't1', project: 'p1', prompt: 'and the review column?', startsTurn: true, acknowledged: false, options: { model: 'opus', effort: 'high' } });
  // The mode the composer displays is never re-sent: an echo of a stale value is what used to undo the owner's choice.
  expect(enqueued[0].options?.permission_mode).toBeUndefined();
  expect((screen.getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe('');
});

it('carries an access pick the Mac has not received with the reply, once', async () => {
  const onPermissionSent = vi.fn();
  const { ui, enqueued } = setup(thread({ options: { permission_mode: 'ask' } }), {}, { permission: 'bypass', sendPermission: 'bypass', onPermissionSent });
  render(ui);
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply' }), 'go');
  await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));
  expect(enqueued[0].options?.permission_mode).toBe('bypass');
  expect(onPermissionSent).toHaveBeenCalledTimes(1);
});

it('does not send while the Mac is disconnected', async () => {
  const { client, services } = setup(thread());
  render(<ThreadConversation threadId="t1" client={client} data={snapshot(thread())} connected={false} services={services} />);
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply' }), 'hello');
  expect((screen.getByRole('button', { name: 'Send reply' }) as HTMLButtonElement).disabled).toBe(true);
});

it('shows a pending approval and resolves it through the client', async () => {
  const pending = { request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pnpm build' } } } as never;
  const { ui, client, services } = setup(thread({ status: 'waiting', pending }));
  render(ui);
  await userEvent.click(await screen.findByRole('button', { name: 'Allow once' }));
  await waitFor(() => expect(client.respond).toHaveBeenCalledTimes(1));
  expect(client.respond.mock.calls[0][0]).toMatchObject({ thread: 't1', requestId: JSON.stringify('req-1'), allow: true });
  await waitFor(() => expect(services.refresh).toHaveBeenCalled());
});

it('declines a pending approval', async () => {
  const pending = { request_id: 'req-2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf x' } } } as never;
  const { ui, client } = setup(thread({ status: 'waiting', pending }));
  render(ui);
  await userEvent.click(await screen.findByRole('button', { name: 'Decline' }));
  await waitFor(() => expect(client.respond.mock.calls[0]?.[0]).toMatchObject({ allow: false }));
});

it('says the chat is starting until the thread reaches the snapshot', () => {
  const client = {} as CompanionClient;
  render(<ThreadConversation threadId="gone" client={client} data={snapshot()} connected services={{ outgoing: [], enqueue: () => {}, classify: () => true, refresh: () => {}, composer: composerStub() }} />);
  expect(screen.getByText('Starting the chat…')).toBeTruthy();
});

it('reports which thread is on screen and clears it on unmount', () => {
  const { client, services } = setup(thread());
  const seen: (string | null)[] = [];
  const { unmount } = render(<ThreadConversation threadId="t1" client={client} data={snapshot(thread())} connected services={services} onVisible={id => { seen.push(id); }} />);
  unmount();
  expect(seen).toEqual(['t1', null]);
});

it('renders the shared composer: attach, access mode, agent picker, send', () => {
  const { ui } = setup(thread());
  render(ui);
  const composer = screen.getByRole('textbox', { name: 'Reply' }).closest('form.companion-composer') as HTMLElement;
  expect(composer).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Attach files' })).toBeTruthy();
  expect(screen.getByLabelText('Choose attachments')).toBeTruthy();
  expect(composer.querySelector('.companion-composer-tools')!.querySelectorAll('button, [role="combobox"], select').length).toBeGreaterThanOrEqual(4);
  expect(screen.getByRole('button', { name: 'Send reply' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Stop current turn/ })).toBeNull();
});

it('while a turn runs: Queue message and a Stop button that calls the stop handler', async () => {
  const onStop = vi.fn();
  const { ui } = setup(thread({ status: 'running' }), {}, { stop: { pending: false, disabled: false, onStop } });
  render(ui);
  expect(screen.getByRole('button', { name: 'Queue message' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Stop current turn and pause queue' }));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it('attached files travel with the reply and are cleared afterwards', async () => {
  const clearFiles = vi.fn();
  const file = { id: 'f1', name: 'notes.pdf', bytes: 10, mime: 'application/pdf', sha256: 'x' };
  const { ui, enqueued } = setup(thread(), {}, { files: [file], clearFiles });
  render(ui);
  expect(screen.getByText('notes.pdf')).toBeTruthy();
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply' }), 'see attached');
  await userEvent.click(screen.getByRole('button', { name: 'Send reply' }));
  expect(enqueued[0].attachments).toEqual([file]);
  expect(clearFiles).toHaveBeenCalledTimes(1);
});
