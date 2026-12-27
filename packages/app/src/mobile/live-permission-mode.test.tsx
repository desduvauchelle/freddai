import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MobileApp } from './MobileApp';
import { disconnectedClient, type CompanionSnapshot } from './companion';

beforeAll(() => { window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never; });
afterEach(() => { cleanup(); localStorage.clear(); });
const data = (status: string): CompanionSnapshot => ({
  projects: [{ id: 'a', name: 'Alpha', color: '#112233', canStart: false }],
  threads: [{ id: 't1', project: 'a', title: 'Live task', status, provider: 'claude', updated: 100, messages: [], canReply: true, queued: 0, error: null, options: { permission_mode: 'ask' } }],
} as CompanionSnapshot);
async function openThread(client: Record<string, unknown>, status: string) {
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn().mockResolvedValue(data(status)), ...client }}/>);
  await screen.findByRole('combobox', { name: 'Thread view' });
  fireEvent.click((await screen.findAllByRole('button', { name: /Live task/ }))[0]);
  return screen.findByLabelText('Permissions');
}
it('applies an access change to a running thread immediately', async () => {
  const setPermissionMode = vi.fn().mockResolvedValue(undefined);
  const select = await openThread({ setPermissionMode }, 'running');
  fireEvent.change(select, { target: { value: 'bypass' } });
  await waitFor(() => expect(setPermissionMode).toHaveBeenCalledWith({ thread: 't1', mode: 'bypass' }));
});
it('shows the host error when the switch fails', async () => {
  const select = await openThread({ setPermissionMode: vi.fn().mockRejectedValue(new Error('Thread unavailable')) }, 'waiting');
  fireEvent.change(select, { target: { value: 'bypass' } });
  expect(await screen.findByText(/Could not switch access mode: Thread unavailable/)).toBeTruthy();
});
it('stores a pick on an idle thread on the Mac at once, so a relaunch or another device cannot lose it', async () => {
  const setPermissionMode = vi.fn().mockResolvedValue(undefined);
  const select = await openThread({ setPermissionMode }, 'done');
  fireEvent.change(select, { target: { value: 'bypass' } });
  expect((select as HTMLSelectElement).value).toBe('bypass');
  await waitFor(() => expect(setPermissionMode).toHaveBeenCalledWith({ thread: 't1', mode: 'bypass' }));
});
it('shows Full access the Mac is holding as the choice, marked on hold', async () => {
  const snapshot = data('done');
  snapshot.threads[0].options = { permission_mode: 'ask', full_access_held: true };
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn().mockResolvedValue(snapshot) }}/>);
  await screen.findByRole('combobox', { name: 'Thread view' });
  fireEvent.click((await screen.findAllByRole('button', { name: /Live task/ }))[0]);
  const select = await screen.findByLabelText('Permissions: Full access (on hold)') as HTMLSelectElement;
  expect(select.value).toBe('bypass');
  expect(select.selectedOptions[0].textContent).toBe('Full access (on hold)');
});
