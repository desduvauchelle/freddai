import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), pinned: {} as Record<string, boolean>, hold: null as Promise<void> | null }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const startTask = [
  { id: 'tu', role: 'tool', text: JSON.stringify({ type: 'tool_use', id: 't1', name: 'mcp__freddai__freddai_start_task', input: { prompt: 'x' } }) },
  { id: 'tr', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: JSON.stringify({ thread: 'linked', project: 'p2', title: 'Linked task' }) }] }) },
];
const session = (id: string, project: string, title: string, messages: { id: string; role: string; text: string }[]) =>
  ({ id, project, account: 'unit-agent', title, status: 'done', updated: 10, provider_id: null, pending: null, error: null, pinned: !!bridge.pinned[id], messages }) as Database['sessions'][number];
const snapshot = (): Database => ({
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p1', name: 'Origin project', path: '/one', color: '#777', policy: 'fixed', account: 'unit-agent', last: null },
    { id: 'p2', name: 'Other project', path: '/two', color: '#777', policy: 'fixed', account: 'unit-agent', last: null },
  ],
  sessions: [
    session('origin', 'p1', 'Origin conversation', [{ id: 'm', role: 'user', text: 'Origin transcript text' }, ...startTask]),
    session('linked', 'p2', 'Linked conversation', [{ id: 'm', role: 'user', text: 'Linked transcript text' }]),
  ],
});
beforeEach(() => {
  localStorage.clear(); resetDrafts(); bridge.pinned = {}; bridge.hold = null;
  window.history.replaceState(null, '', '/?thread=origin');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  bridge.invoke.mockReset().mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === 'snapshot_since') return { ...snapshot(), revision: 1, hostId: 'unit-host', full: true };
    if (command === 'thread_action') { if (bridge.hold) await bridge.hold; bridge.pinned[args.session as string] = args.action === 'pin'; }
    return null;
  });
});
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('the Project task card pin goes through thread_action, shows pinned optimistically and then from the host', async () => {
  let release!: () => void;
  bridge.hold = new Promise<void>(resolve => { release = resolve; });
  render(<DesktopApp />);
  const pin = await screen.findByRole('button', { name: 'Pin task' });
  expect(pin.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(pin);
  // Optimistic overlay while the host call is in flight.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Unpin task' }).getAttribute('aria-pressed')).toBe('true'));
  expect(JSON.parse(localStorage.getItem('freddai.threadPins') ?? '{}')).toEqual({ linked: true });
  expect(bridge.invoke).toHaveBeenCalledWith('thread_action', { session: 'linked', action: 'pin', project: null });
  release();
  // The host flag becomes the source of truth and the overlay clears.
  await waitFor(() => expect(localStorage.getItem('freddai.threadPins')).toBeNull());
  expect(screen.getByRole('button', { name: 'Unpin task' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByText('Linked transcript text')).toBeNull();
});
