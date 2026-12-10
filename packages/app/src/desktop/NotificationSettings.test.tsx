import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { NotificationSettings } from './NotificationSettings';
import { DEFAULT_NOTIFICATION_SETTINGS, NOTIFICATION_KINDS, setLastPushFailure } from './notifications/notifications';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.mocked(invoke).mockImplementation(async (command: string, args?: any) =>
    command === 'notifications_settings' ? (({ phoneNeedsApproval: _a, phoneThreadDone: _b, phoneThreadFailed: _c, ...legacy }) => ({ ...legacy, threadDone: false }))(DEFAULT_NOTIFICATION_SETTINGS)
    : command === 'notifications_set_settings' ? args.settings : undefined);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('renders a switch per kind with stored state', async () => {
  render(<NotificationSettings />);
  for (const k of NOTIFICATION_KINDS) expect(await screen.findByRole('switch', { name: k.label })).toBeTruthy();
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Thread finished' }).getAttribute('aria-checked')).toBe('false'));
  expect(screen.getByRole('switch', { name: 'Thread failed' }).getAttribute('aria-checked')).toBe('true');
});

it('saves a toggled kind', async () => {
  render(<NotificationSettings />);
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Thread failed' }).getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(screen.getByRole('switch', { name: 'Thread failed' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('notifications_set_settings', { settings: expect.objectContaining({ threadFailed: false }) }));
});

it('renders and saves the phone push switch', async () => {
  render(<NotificationSettings />);
  const sw = await screen.findByLabelText('Also notify my iPhone');
  await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(sw);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('notifications_set_settings', { settings: expect.objectContaining({ phonePush: false }) }));
});

it('saves the duration', async () => {
  render(<NotificationSettings />);
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Thread failed' }).getAttribute('aria-checked')).toBe('true'));
  const trigger = screen.getByRole('combobox', { name: 'How long notifications stay' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: 'Until dismissed' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('notifications_set_settings', { settings: expect.objectContaining({ duration: 'sticky' }) }));
});

it('saves the presentation', async () => {
  render(<NotificationSettings />);
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Thread failed' }).getAttribute('aria-checked')).toBe('true'));
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Show notifications as' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: 'In-app toasts' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('notifications_set_settings', { settings: expect.objectContaining({ presentation: 'toast' }) }));
});

it('shows the last push failure and that push is paused', async () => {
  setLastPushFailure({ error: 'Unknown route', at: Date.now(), disabled: true });
  render(<NotificationSettings />);
  expect((await screen.findByText(/Last push failed/)).textContent).toMatch(/Last push failed .*Unknown route.*paused/);
  setLastPushFailure(null);
});

it('emits a test notification', async () => {
  const seen = vi.fn();
  window.addEventListener('freddai:notify', seen);
  render(<NotificationSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'Send a test notification' }));
  const detail = (seen.mock.calls[0][0] as CustomEvent).detail;
  expect(detail.kind).toBe('test');
  expect(typeof detail.onResult).toBe('function');
  window.removeEventListener('freddai:notify', seen);
  await screen.findByRole('button', { name: 'Sending…' });
});

it('shows a loading state, then the result reported by the engine', async () => {
  const reply = (e: Event) => setTimeout(() => (e as CustomEvent).detail.onResult({ via: 'native' }), 0);
  let resolve!: () => void;
  const gate = new Promise<void>(r => { resolve = r; });
  const listener = (e: Event) => { void gate.then(() => reply(e)); };
  window.addEventListener('freddai:notify', listener);
  render(<NotificationSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'Send a test notification' }));
  const busy = await screen.findByRole('button', { name: 'Sending…' });
  expect((busy as HTMLButtonElement).disabled).toBe(true);
  resolve();
  expect((await screen.findByText(/Sent as a macOS notification/)).getAttribute('aria-label')).toBe('Test notification result');
  expect((screen.getByRole('button', { name: 'Send a test notification' }) as HTMLButtonElement).disabled).toBe(false);
  window.removeEventListener('freddai:notify', listener);
});

it('says so when the native notification failed and a toast was shown instead', async () => {
  const listener = (e: Event) => (e as CustomEvent).detail.onResult({ via: 'toast', error: 'denied' });
  window.addEventListener('freddai:notify', listener);
  render(<NotificationSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'Send a test notification' }));
  expect((await screen.findByText(/macOS notification failed: denied/)).textContent).toMatch(/in-app toast instead/);
  window.removeEventListener('freddai:notify', listener);
});

it('reports an error when no engine answers in time', async () => {
  vi.useFakeTimers();
  try {
    render(<NotificationSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Send a test notification' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
    expect(screen.getByText('No notification engine is running in this window')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it('shows load failures', async () => {
  vi.mocked(invoke).mockRejectedValue('boom');
  render(<NotificationSettings />);
  expect((await screen.findByRole('alert')).textContent).toContain('boom');
});

it('renders both sections and writes phone kinds to their own keys', async () => {
  render(<NotificationSettings />);
  expect(await screen.findByRole('heading', { name: 'On this Mac' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'On my phone' })).toBeTruthy();
  const phoneFinished = await screen.findByRole('switch', { name: 'Thread finished (phone)' });
  // Stored settings had no phone keys: threadDone is off on the Mac, so the phone toggle migrates to off.
  await waitFor(() => expect(phoneFinished.getAttribute('aria-checked')).toBe('false'));
  expect(screen.getByRole('switch', { name: 'Thread finished' }).getAttribute('aria-checked')).toBe('false');
  fireEvent.click(phoneFinished);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('notifications_set_settings', { settings: expect.objectContaining({ phoneThreadDone: true, threadDone: false }) }));
  fireEvent.click(screen.getByRole('switch', { name: 'Thread failed' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('notifications_set_settings', { settings: expect.objectContaining({ threadFailed: false, phoneThreadFailed: true }) }));
});

it('hides the phone kinds when the phone master is off', async () => {
  render(<NotificationSettings />);
  const master = await screen.findByLabelText('Also notify my iPhone');
  await waitFor(() => expect(master.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(master);
  await waitFor(() => expect(screen.queryByRole('switch', { name: 'Thread finished (phone)' })).toBeNull());
});
