import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { resetCommanderStore } from './commander/useCommander';
afterEach(() => resetCommanderStore()); // the Master Chief store is module-level: keep tests independent
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), segment: undefined as undefined | ((event: {payload: {text: string; turnComplete: number}}) => void) }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, listener: typeof bridge.segment) => { if (name === 'voice-call://segment') bridge.segment = listener; return () => {}; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const thread = { id: 'chief-thread', project: 'mc', account: 'cx', title: 'Chief chat', status: 'done', updated: 10, provider_id: 'p1', pending: null, error: null, messages: [{ id: 'm', role: 'assistant', text: 'Streaming reply text' }] };
const otherThread = { id: 'other-thread', project: 'p', account: 'cx', title: 'Other chat', status: 'done', updated: 9, provider_id: 'p2', pending: null, error: null, messages: [{ id: 'o', role: 'assistant', text: 'Other thread text' }] };
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }],
  projects: [
    { id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' },
    { id: 'mc', name: 'Master Chief', path: '/mc', color: '#777', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [thread, otherThread] as unknown as Database['sessions'],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('a dashboard call opens the Master Chief thread and swaps only its composer for the call controls; End call restores it', async () => {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
  // Studio keeps a Master Chief side chat on the Dashboard (also on its Scout tab), so a call there stays in it; from another page (the new-thread page) the call opens the Master Chief thread page.
  fireEvent.click(await screen.findByRole('button', { name: 'New thread' }));
  await screen.findByRole('textbox', { name: 'Task prompt' });
  const call = await screen.findByRole('button', { name: 'Call Master Chief' });
  expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull();
  fireEvent.click(call);

  const chief = await screen.findByRole('region', { name: 'Master Chief' });
  // Composer replaced by the call controls, inside the thread.
  const controls = await within(chief).findByRole('region', { name: 'Call with Master Chief' });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: 'Mute' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeTruthy();
  expect(within(chief).queryByRole('textbox', { name: 'Message agent' })).toBeNull();
  // The thread itself stays: transcript, and the sidebar / header around it.
  expect(within(chief).getByText('Streaming reply text')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Dashboard' }).length).toBeGreaterThan(0);

  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(within(chief).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull());
  expect(await within(chief).findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
  expect(within(chief).getByText('Streaming reply text')).toBeTruthy();
});

function setup(status = "done", over: { accounts?: Database['accounts']; preferences?: Partial<Database['preferences']> } = {}) {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView ??= () => {};
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'account_models') return [{ model: 'gpt-6.2-sol', displayName: 'GPT 6.2 Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
    if (command === 'snapshot_since') return { ...base, ...(over.accounts && { accounts: over.accounts }), sessions: [{ ...thread, status }, otherThread], preferences: { ...base.preferences, last: 'cx', ...over.preferences }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: 'cx', model: null }, thread_id: 'chief-thread', status: 'idle' };
    if (command === 'commander_proposals') return [];
    return null;
  });
  render(<DesktopApp />);
}
const sideChat = () => document.querySelector('[data-studio-chief-thread]') as HTMLElement;
async function expectCallInSideChat() {
  const controls = await within(sideChat()).findByRole('region', { name: 'Call with Master Chief' });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  expect(within(controls).getByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeTruthy();
  expect(within(sideChat()).queryByRole('textbox', { name: 'Message agent' })).toBeNull();
  // Still on the dashboard: the side chat is mounted and no full Master Chief page took over.
  expect(screen.queryByRole('region', { name: 'Master Chief' })).toBeNull();
  return controls;
}

it('the side chat phone button starts the call inside the side chat without leaving the dashboard', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  const controls = await expectCallInSideChat();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  expect(await within(sideChat()).findByRole('textbox', { name: 'Message agent' })).toBeTruthy();
});

it('the top-right call button with the new dashboard showing starts the call in the side chat', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  // Two call buttons exist on the dashboard (the Master Chief cluster's phone and the top-right one); this is the top-right one.
  fireEvent.click((await screen.findAllByRole('button', { name: 'Call Master Chief' })).find(b => b.classList.contains('dashboard-call-start'))!);
  const controls = await expectCallInSideChat();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(within(sideChat()).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull());
});

it('the top-right call button from another page opens the Master Chief thread and starts the call there', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  // Leave the dashboard for another thread page.
  fireEvent.click((await screen.findAllByText('Other chat'))[0]);
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread' })).toBeNull());
  expect(screen.getByText('Other thread text')).toBeTruthy();
  expect(document.querySelector('[data-studio-chief-thread]')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Call Master Chief' }));
  const chief = await screen.findByRole('region', { name: 'Master Chief' });
  const controls = await within(chief).findByRole('region', { name: 'Call with Master Chief' });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
  fireEvent.click(within(controls).getByRole('button', { name: 'End call' }));
  await waitFor(() => expect(within(chief).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull());
});

it('submits a call utterance to the selected concrete Codex model and effort', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  const controls = await expectCallInSideChat();
  fireEvent.click(within(controls).getByRole('button', { name: 'Assistant and difficulty' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Custom/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'GPT 6.2 Sol' }));
  fireEvent.click(await screen.findByRole('button', { name: 'High' }));
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(controls.textContent).toContain('GPT 6.2 Sol'));
  await act(async () => { bridge.segment!({ payload: { text: 'Use this next thought.', turnComplete: 1 } }); });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('queue_message', expect.objectContaining({
    session: 'chief-thread', options: expect.objectContaining({ model: 'gpt-6.2-sol', effort: 'high', call_model_override: true }),
  })), { timeout: 7000 });
  expect(within(controls).getByRole('button', { name: 'End call' })).toBeTruthy();
});

it('steers a spoken correction into the busy Chief without queueing or launching again', async () => {
  setup('running');
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  await expectCallInSideChat();
  await act(async () => { bridge.segment!({ payload: { text: 'Use the London meeting.', turnComplete: 1 } }); });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('steer_message', expect.objectContaining({
    session: 'chief-thread', prompt: expect.stringContaining('Use the London meeting.'),
  })), { timeout: 7000 });
  expect(bridge.invoke.mock.calls.filter(([cmd]) => ['launch', 'queue_message'].includes(cmd))).toHaveLength(0);
});

it('the Master Chief conversation header carries the history button left of its phone button, and the titlebar does not', async () => {
  setup();
  await waitFor(() => expect(sideChat()).toBeTruthy());
  const history = await within(sideChat()).findByRole('button', { name: 'Master Chief history' });
  const phone = within(sideChat()).getByRole('button', { name: 'Start voice call' });
  expect(history.compareDocumentPosition(phone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(history.closest('.native-titlebar')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Master Chief history' })).toHaveLength(1);
});

const claude = [{ id: 'cx', name: 'Claude', provider: 'claude', color: '#777' }] as Database['accounts'];
const fixedChief = { task_routing: { chief: { accounts: [], level: 'fast' } } } as unknown as Partial<Database['preferences']>;
const sent = (options: Record<string, unknown>) => waitFor(() => expect(bridge.invoke.mock.calls.some(([command, args]) => ['queue_message', 'launch'].includes(command) && args.session === 'chief-thread'
  && Object.entries(options).every(([key, value]) => args.options[key] === value))).toBe(true), { timeout: 7000 });

it.each(['Fable', 'Opus', 'Sonnet', 'Haiku'])('call picker: one click on %s is what the next spoken message runs on', async label => {
  setup('done', { accounts: claude, preferences: fixedChief });
  await waitFor(() => expect(sideChat()).toBeTruthy());
  fireEvent.click(await within(sideChat()).findByRole('button', { name: 'Start voice call' }));
  const controls = await expectCallInSideChat();
  fireEvent.click(within(controls).getByRole('button', { name: 'Assistant and difficulty' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Custom/ }));
  fireEvent.click(await screen.findByRole('button', { name: label }));
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(controls.textContent).toContain(label));
  await act(async () => { bridge.segment!({ payload: { text: 'Next thought.', turnComplete: 1 } }); });
  await sent({ model: label.toLowerCase(), call_model_override: true });
});

it.each([['Smart', 'smart'], ['Normal', 'normal'], ['Fast', 'fast']])('composer picker: the %s preset is what the next typed message runs on, over a fixed Chief level', async (label, level) => {
  setup('done', { accounts: claude, preferences: fixedChief });
  await waitFor(() => expect(sideChat()).toBeTruthy());
  const trigger = await within(sideChat()).findByRole('button', { name: 'Assistant and difficulty' });
  expect(trigger.textContent).toContain('Fast');
  fireEvent.click(trigger);
  fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: label }));
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(trigger.textContent).toContain(label));
  const box = within(sideChat()).getByRole('textbox', { name: 'Message agent' });
  fireEvent.change(box, { target: { value: `Typed on ${level}` } });
  fireEvent.submit(box.closest('form')!);
  await sent({ model: `freddai-level:${level}`, call_model_override: true });
});
