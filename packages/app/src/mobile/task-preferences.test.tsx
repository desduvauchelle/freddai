import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionSnapshot } from './companion';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never; });
afterEach(() => { cleanup(); localStorage.clear(); });
const data: CompanionSnapshot = {
  projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: false }],
  threads: [],
  accounts: [{ id: 'a1', name: 'Work', provider: 'claude' }, { id: 'a2', name: 'Home', provider: 'codex' }],
  taskRouting: { coding: { accounts: ['a1'], level: 'smart' } },
  hostCapabilities: { task_routing: 2 },
};
async function openTaskPreferences(client: Record<string, unknown>) {
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn().mockResolvedValue(data), saveModelConfiguration: vi.fn(), ...client }}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
  return screen.findByRole('group', { name: 'Task preferences' });
}
it('renders task preferences from the snapshot taskRouting and accounts', async () => {
  await openTaskPreferences({ saveTaskRouting: vi.fn() });
  expect(screen.getByLabelText('Remove Claude · Work from Coding tasks')).toBeTruthy();
  expect(screen.queryByText('Update Freddai on your Mac to choose several agents per task.')).toBeNull();
  expect((screen.getByLabelText('Coding difficulty') as HTMLSelectElement).value).toBe('smart');
  expect(screen.getAllByRole('option', { name: /Home/ }).length).toBeGreaterThan(0);
});
it('hides task preferences when the client cannot save them', async () => {
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn().mockResolvedValue(data), saveModelConfiguration: vi.fn() }}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
  await screen.findByRole('region', { name: 'Model configuration' });
  expect(screen.queryByRole('group', { name: 'Task preferences' })).toBeNull();
});
it('saves task routing through the client and refreshes the snapshot', async () => {
  const saveTaskRouting = vi.fn().mockResolvedValue(undefined);
  const snapshot = vi.fn().mockResolvedValue(data);
  await openTaskPreferences({ saveTaskRouting, snapshot });
  fireEvent.change(screen.getByLabelText('Add an agent for Coding tasks'), { target: { value: 'a2' } });
  const calls = snapshot.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Save task preferences' }));
  await waitFor(() => expect(saveTaskRouting).toHaveBeenCalledWith({ coding: { accounts: ['a1', 'a2'], level: 'smart' } }));
  await waitFor(() => expect(snapshot.mock.calls.length).toBeGreaterThan(calls));
});
it('shows the error when saving task routing is rejected', async () => {
  await openTaskPreferences({ saveTaskRouting: vi.fn().mockRejectedValue(new Error('The Mac background engine needs its update')) });
  fireEvent.change(screen.getByLabelText('Add an agent for Coding tasks'), { target: { value: 'a2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save task preferences' }));
  expect((await screen.findByText(/Could not save task preferences: The Mac background engine needs its update/)).getAttribute('role')).toBe('alert');
  expect(screen.queryByLabelText('Remove Codex · Home from Coding tasks')).toBeNull();
});
it('with an older Mac host (capability 1) keeps one agent per row, sends the legacy shape and shows the update line', async () => {
  const saveTaskRouting = vi.fn().mockResolvedValue(undefined);
  const old = { ...data, taskRouting: { coding: { account: 'a1', level: 'smart' as const } }, hostCapabilities: { task_routing: 1 } };
  await openTaskPreferences({ saveTaskRouting, snapshot: vi.fn().mockResolvedValue(old) });
  expect(screen.getByText('Update Freddai on your Mac to choose several agents per task.')).toBeTruthy();
  expect(screen.queryByLabelText('Add an agent for Master Chief and project managers tasks')).toBeNull();
  expect((screen.getByLabelText('Coding agent') as HTMLSelectElement).value).toBe('a1');
  fireEvent.change(screen.getByLabelText('Coding agent'), { target: { value: 'a2' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save task preferences' }));
  await waitFor(() => expect(saveTaskRouting).toHaveBeenCalledWith({ coding: { account: 'a2', level: 'smart' } }));
});
it('shows the needs attention badge for a disabled-only category and none for a healthy one', async () => {
  const snap = { ...data, accounts: [{ id: 'a1', name: 'Work', provider: 'claude' }, { id: 'a2', name: 'Home', provider: 'codex', disabled: true }], taskRouting: { coding: { accounts: ['a1'], level: 'auto' as const }, research: { accounts: ['a2'], level: 'auto' as const } } };
  await openTaskPreferences({ saveTaskRouting: vi.fn(), snapshot: vi.fn().mockResolvedValue(snap) });
  expect(screen.getByTestId('task-route-warning-research').textContent).toBe('Needs attention');
  expect(screen.queryByTestId('task-route-warning-coding')).toBeNull();
});
