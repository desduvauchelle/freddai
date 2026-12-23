import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionClient, type CompanionSnapshot } from './companion';

beforeAll(() => {
  window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  Element.prototype.scrollIntoView = vi.fn(); HTMLElement.prototype.scrollTo ??= () => {};
});
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const file = { id: 'att-1', name: 'brief.png', bytes: 10, mime: 'image/png', sha256: '' };
const assistants = [{ id: 'codex-work', name: 'Work', provider: 'codex' }, { id: 'claude-personal', name: 'Personal', provider: 'claude' }];
const snapshot = (retryFailed: boolean): CompanionSnapshot => ({
  hostCapabilities: retryFailed ? { retry_failed: true } : {},
  projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true, resolvedAssistant: 'codex-work', assistants }],
  threads: [{ id: 'fail1', project: 'p', title: 'Deep research: failed first turn', status: 'failed', updated: 5, canReply: false, queued: 0, error: 'No available model in family astra', agent: 'codex-work', provider: 'codex',
    options: { model: 'freddai-level:smart', permission_mode: 'bypass' }, messages: [{ id: 'm1', role: 'user', text: 'Deep research: identify likely buyers', attachments: [file] }] }],
});
const clientFor = (data: CompanionSnapshot) => {
  const reply = vi.fn(async () => {}), start = vi.fn(async () => 'new-thread');
  const client: CompanionClient = { ...disconnectedClient, snapshot: async () => structuredClone(data), models: async () => [], reply, start };
  return { client, reply, start };
};
const open = async () => { fireEvent.click((await screen.findAllByText('Deep research: failed first turn'))[0]); await screen.findByLabelText('Failed message recovery'); };

it('retries a failed first turn in place: one reply with retry_failed, no new thread, draft kept', async () => {
  const { client, reply, start } = clientFor(snapshot(true));
  render(<MobileApp client={client} />);
  await open();
  expect(screen.getByText('Failed on Codex · Work · Smart.')).toBeTruthy();
  await userEvent.type(screen.getByRole('textbox', { name: 'Reply' }), 'my half-typed draft');
  const retry = screen.getByRole('button', { name: 'Retry in this thread' });
  fireEvent.click(retry); fireEvent.click(retry);
  await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
  expect(reply).toHaveBeenCalledWith(expect.objectContaining({ thread: 'fail1', prompt: 'Deep research: identify likely buyers', requestId: expect.any(String),
    options: expect.objectContaining({ retry_failed: true, agent: 'codex-work', model: 'freddai-level:smart', attachments: ['att-1'], update_agent_controls: true }) }));
  expect(start).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox', { name: 'Reply' }) as HTMLTextAreaElement).value).toBe('my half-typed draft');
});

it('offers only a new thread, with the reason, when the Mac cannot retry in place', async () => {
  const { client } = clientFor(snapshot(false));
  render(<MobileApp client={client} />);
  await open();
  expect(screen.queryByRole('button', { name: 'Retry in this thread' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Resend in new thread' })).toBeTruthy();
  expect(screen.getByText('Update Freddai on your Mac to retry in this thread.')).toBeTruthy();
});
