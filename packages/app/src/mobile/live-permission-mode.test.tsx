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
it('shows the host error when the live switch fails', async () => {
  const select = await openThread({ setPermissionMode: vi.fn().mockRejectedValue(new Error('Thread unavailable')) }, 'waiting');
  fireEvent.change(select, { target: { value: 'bypass' } });
  expect(await screen.findByText(/Could not switch access mode on the running thread: Thread unavailable/)).toBeTruthy();
});
it('does not call the host for an idle thread (applies with the next message)', async () => {
  const setPermissionMode = vi.fn();
  const select = await openThread({ setPermissionMode }, 'done');
  fireEvent.change(select, { target: { value: 'bypass' } });
  expect((select as HTMLSelectElement).value).toBe('bypass');
  expect(setPermissionMode).not.toHaveBeenCalled();
});
