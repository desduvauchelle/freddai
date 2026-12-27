import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), events: {} as Record<string, (event: { payload: unknown }) => void> }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { bridge.events[name] = handler; return () => { delete bridge.events[name]; }; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

// In-memory bridge only: never invokes a host, signs in or starts a provider turn.
const base: Database = {
  ...empty,
  accounts: [{ id: 'cx', name: 'Codex', provider: 'codex', color: '#777' }, { id: 'cl', name: 'Claude', provider: 'claude', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'inherit', account: null, last: 'cx' }],
  sessions: [],
};
const reason = 'picked Claude (80% left, resets in 2d) over Codex (100% left, resets in 7d)';
type Recommendation = (project: string) => Promise<unknown>;
function setup(recommend: Recommendation) {
  localStorage.clear(); resetDrafts();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string, args: { project?: string }) => {
    if (command === 'snapshot_since') return { ...base, preferences: { ...base.preferences, last: 'cx', new_thread_policy: 'project' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'recommended_agent') return recommend(args.project!);
    if (command === 'launch') return new Promise<string>(() => {});
    return null;
  });
}
const recommendClaude = async () => ({ account: 'cl', default_account: 'cx', reason, auto: true });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function openComposer() {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  fireEvent.click(screen.getByRole('button', { name: 'New thread in Unit project' }));
  return await screen.findByRole('textbox', { name: 'Task prompt' });
}
async function send() {
  fireEvent.change(await screen.findByRole('textbox', { name: 'Task prompt' }), { target: { value: 'Hello' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start thread' }));
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('launch', expect.anything()));
  return bridge.invoke.mock.calls.find(c => c[0] === 'launch')![1] as { account: string; options: Record<string, unknown> };
}
// The Home dashboard behind the composer has its own picker: take the one next to the new-thread prompt.
const trigger = () => {
  for (let node: HTMLElement | null = screen.getByRole('textbox', { name: 'Task prompt' }); node; node = node.parentElement) {
    const found = node.querySelector<HTMLElement>('.composer-agent-trigger');
    if (found) return found;
  }
  throw new Error('no agent picker next to the new-thread prompt');
};
const savedPreferences = () => bridge.invoke.mock.calls.filter(c => c[0] === 'save_preferences').map(c => c[1]);

it('untouched picker shows the recommended agent with the Auto marker and launches with auto_agent', async () => {
  setup(recommendClaude);
  await openComposer();
  await waitFor(() => expect(within(trigger()).queryByTestId('composer-agent-auto')).not.toBeNull());
  expect(within(trigger()).getByTestId('composer-agent-auto').textContent).toBe('Auto');
  expect(trigger().textContent).toContain('Claude');
  expect(trigger().getAttribute('title')).toBe(`Auto: ${reason}`);
  const launch = await send();
  expect(launch.account).toBe('cl');
  expect(launch.options).toMatchObject({ auto_agent: true });
  expect(launch.options).not.toHaveProperty('agent_manual');
  expect(savedPreferences()).toEqual([]);
});

it('picking an agent by hand removes the marker, sticks, saves last_selected and launches with agent_manual', async () => {
  setup(recommendClaude);
  await openComposer();
  await waitFor(() => expect(within(trigger()).queryByTestId('composer-agent-auto')).not.toBeNull());
  fireEvent.click(trigger());
  const picker = await screen.findByRole('dialog');
  fireEvent.click(within(picker).getByRole('button', { name: /Codex/ }));
  await waitFor(() => expect(screen.queryByTestId('composer-agent-auto')).toBeNull());
  fireEvent.click(within(picker).getByRole('button', { name: 'Normal' }));
  fireEvent.click(within(picker).getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(picker.isConnected).toBe(false));
  expect(within(trigger()).queryByTestId('composer-agent-auto')).toBeNull();
  expect(trigger().getAttribute('title')).toBeNull();
  const launch = await send();
  expect(launch.account).toBe('cx');
  expect(launch.options).toMatchObject({ agent_manual: true });
  expect(launch.options).not.toHaveProperty('auto_agent');
  await waitFor(() => expect(savedPreferences()).toContainEqual({ patch: { last_selected: 'cx' } }));
});

it('no recommendation: the default agent without the marker, sent as automatic so the host still checks its usage', async () => {
  setup(async () => null);
  await openComposer();
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('recommended_agent', { project: 'p' }));
  expect(within(trigger()).queryByTestId('composer-agent-auto')).toBeNull();
  const launch = await send();
  expect(launch.account).toBe('cx');
  expect(launch.options).toMatchObject({ auto_agent: true });
  expect(launch.options).not.toHaveProperty('agent_manual');
});

it('a failed recommendation is logged and falls back to the default agent without the marker', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  setup(async () => { throw new Error('host down'); });
  await openComposer();
  await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('desktop.recommended_agent_failed')));
  expect(within(trigger()).queryByTestId('composer-agent-auto')).toBeNull();
  const launch = await send();
  expect(launch.account).toBe('cx');
  expect(launch.options).toMatchObject({ auto_agent: true });
  expect(launch.options).not.toHaveProperty('agent_manual');
});
