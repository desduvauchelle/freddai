import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), events: {} as Record<string, (event: { payload: unknown }) => void> }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { bridge.events[name] = handler; return () => { delete bridge.events[name]; }; } }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const snapshot: Database = {
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777', }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'fixed', account: 'unit-agent', last: null }],
  sessions: [{ id: 'old', project: 'p', account: 'unit-agent', title: 'Existing conversation', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Original conversation message' }] }],
};
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => command === 'snapshot_since' ? { ...snapshot, revision: 1, hostId: 'unit-host', full: true } : null);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('Window > Show Dashboard from a thread page lands on the dashboard home and acks with the nonce', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  fireEvent.click(screen.getAllByText('Existing conversation')[0]);
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  expect(screen.queryByRole('region', { name: 'Home' })).toBeNull();
  await waitFor(() => expect(bridge.events['show-dashboard']).toBeTruthy());
  await act(async () => { bridge.events['show-dashboard']({ payload: { nonce: 42 } }); });
  expect(await screen.findByRole('region', { name: 'Home' })).toBeTruthy();
  expect(bridge.invoke).toHaveBeenCalledWith('dashboard_home_ack', { nonce: 42 });
});

it('Show Dashboard also closes an open thread sheet over the dashboard', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  fireEvent.click(screen.getAllByText('Existing conversation')[0]);
  expect(await screen.findByRole('button', { name: 'Thread actions' })).toBeTruthy();
  await waitFor(() => expect(bridge.events['show-dashboard']).toBeTruthy());
  await act(async () => { bridge.events['show-dashboard']({ payload: { nonce: 1 } }); });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Thread actions' })).toBeNull());
  expect(screen.getByRole('region', { name: 'Home' })).toBeTruthy();
});
