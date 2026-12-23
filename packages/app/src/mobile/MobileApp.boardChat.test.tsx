import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient } from './fixture-client';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
import { MobileApp } from './MobileApp';

let wideScreen = false, panelWidth = 600;
beforeAll(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; HTMLElement.prototype.scrollTo ??= () => {}; window.matchMedia = ((query: string) => ({ matches: wideScreen && /min-width:\s*768px/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); wideScreen = false; panelWidth = 600; vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: panelWidth, height: 800, top: 0, left: 0, right: panelWidth, bottom: 800, x: 0, y: 0, toJSON() {} }) as DOMRect); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function openBoardChat(client: ReturnType<typeof createFixtureClient>) {
  render(<MobileApp client={client} onPairAgain={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Boards' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release checklist for the 2\.4 launch/ }));
  const board = await screen.findByRole('region', { name: 'Release checklist for the 2.4 launch' });
  await userEvent.click(within(board).getByRole('button', { name: 'Chat about this board' }));
  await userEvent.type(await screen.findByRole('textbox', { name: 'Message about this board' }), 'is the QA column done?');
  await userEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  return board;
}

it('a board on the Boards screen has Chat, and sending starts a thread in the board project with options.board', async () => {
  const client = createFixtureClient();
  const start = vi.spyOn(client, 'start');
  render(<MobileApp client={client} onPairAgain={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Boards' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release checklist for the 2\.4 launch/ }));
  const board = await screen.findByRole('region', { name: 'Release checklist for the 2.4 launch' });
  await userEvent.click(within(board).getByRole('button', { name: 'Chat about this board' }));
  await userEvent.type(await screen.findByRole('textbox', { name: 'Message about this board' }), 'is the QA column done?');
  await userEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  const input = start.mock.calls[0][0];
  expect(input.project).toBe('freddai');
  expect(input.prompt).toBe('is the QA column done?');
  expect(input.options?.board).toBe('fx-board-project-3');
});

it('the empty board chat shows the app\'s shared composer: attach, access mode, agent picker, no homemade Send', async () => {
  const client = createFixtureClient();
  render(<MobileApp client={client} onPairAgain={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Boards' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release checklist for the 2\.4 launch/ }));
  const board = await screen.findByRole('region', { name: 'Release checklist for the 2.4 launch' });
  await userEvent.click(within(board).getByRole('button', { name: 'Chat about this board' }));
  const chat = await screen.findByTestId('board-chat');
  const input = await within(chat).findByRole('textbox', { name: 'Message about this board' });
  const composer = input.closest('form.companion-composer') as HTMLElement;
  expect(composer).toBeTruthy();
  expect(within(composer).getByRole('button', { name: 'Attach files' })).toBeTruthy();
  expect(within(composer).getByLabelText('Choose attachments')).toBeTruthy();
  expect(composer.querySelector('.companion-composer-tools button[aria-haspopup="dialog"], .companion-composer-tools [role="combobox"], .companion-composer-tools [data-slot]')).toBeTruthy();
  expect(within(composer).getByRole('button', { name: 'Start thread' })).toBeTruthy();
  expect(within(chat).queryByRole('button', { name: 'Send' })).toBeNull();
  // No dictation control exists in the web composer (voice is the native composer's job).
  expect(within(composer).queryByRole('button', { name: /dictat|voice|microphone/i })).toBeNull();
});

it('wide (iPad): the new chat renders next to the board, without leaving the Boards screen', async () => {
  wideScreen = true; panelWidth = 1024;
  const client = createFixtureClient();
  const board = await openBoardChat(client);
  const chat = await screen.findByTestId('board-chat');
  await within(chat).findByLabelText('Assistant message');
  expect(within(chat).getByTestId('thread-conversation')).toBeTruthy();
  expect(screen.getByTestId('board-chat-split').getAttribute('data-layout')).toBe('wide');
  expect(board.isConnected && !board.closest('[hidden]')).toBe(true);
  expect(within(chat).getByRole('button', { name: 'Open full screen' })).toBeTruthy();
  const reply = within(chat).getByRole('textbox', { name: 'Reply' });
  const composer = reply.closest('form.companion-composer') as HTMLElement;
  expect(within(composer).getByRole('button', { name: 'Attach files' })).toBeTruthy();
  expect(within(composer).getByRole('button', { name: /Send reply|Queue message/ })).toBeTruthy();
});

it('phone: the conversation is inside the Chat tab and Board is one tap away', async () => {
  const client = createFixtureClient();
  const board = await openBoardChat(client);
  const chat = await screen.findByTestId('board-chat');
  await within(chat).findByLabelText('Assistant message');
  expect(screen.getByTestId('board-chat-split').getAttribute('data-layout')).toBe('narrow');
  expect(board.closest('[hidden]')).toBeTruthy();
  await userEvent.click(screen.getByRole('tab', { name: 'Board' }));
  expect(board.closest('[hidden]')).toBeNull();
  expect(chat.closest('[hidden]')).toBeTruthy();
  await userEvent.click(screen.getByRole('tab', { name: 'Chat' }));
  expect(chat.closest('[hidden]')).toBeNull();
  expect(within(chat).getByTestId('thread-conversation')).toBeTruthy();
});

it('a reply typed in the embedded conversation is delivered to that thread', async () => {
  wideScreen = true; panelWidth = 1024;
  const client = createFixtureClient();
  const reply = vi.spyOn(client, 'reply');
  await openBoardChat(client);
  const chat = await screen.findByTestId('board-chat');
  await within(chat).findByLabelText('Assistant message');
  await userEvent.type(within(chat).getByRole('textbox', { name: 'Reply' }), 'thanks, also check Review');
  await userEvent.click(within(chat).getByRole('button', { name: /Send reply|Queue message/ }));
  await waitFor(() => expect(reply).toHaveBeenCalled());
  expect(reply.mock.calls[0][0]).toMatchObject({ prompt: 'thanks, also check Review' });
  expect(screen.getByTestId('board-chat-split')).toBeTruthy();
});

it('the empty board chat has a call button: it starts the board thread (options.board) with no typed text and opens it full screen', async () => {
  const client = createFixtureClient();
  const start = vi.spyOn(client, 'start');
  // jsdom has no microphone: the call reaching getUserMedia proves the thread's own call path (CompanionCall.begin) ran.
  const getUserMedia = vi.fn(async () => { throw new Error('mic blocked in test'); });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  render(<MobileApp client={client} onPairAgain={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Boards' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release checklist for the 2\.4 launch/ }));
  const board = await screen.findByRole('region', { name: 'Release checklist for the 2.4 launch' });
  await userEvent.click(within(board).getByRole('button', { name: 'Chat about this board' }));
  const chat = await screen.findByTestId('board-chat');
  await userEvent.click(within(chat).getByRole('button', { name: 'Start a call' }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  expect(start.mock.calls[0][0].project).toBe('freddai');
  expect(start.mock.calls[0][0].options?.board).toBe('fx-board-project-3');
  expect(start.mock.calls[0][0].prompt.length).toBeGreaterThan(0);
  // The full-screen call must announce the failure even while it covers the companion banner.
  const call = await screen.findByRole('region', { name: /^Call with / });
  expect(call.getAttribute('data-variant')).toBe('screen');
  expect((await within(call).findByRole('alert')).textContent).toBe('Could not start the call: mic blocked in test');
});
