import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const shell = vi.hoisted(() => ({
  showAndTellRecordingAvailable: vi.fn(async () => true), startShowAndTellRecording: vi.fn(async () => {}), stopShowAndTellRecording: vi.fn(),
  cancelShowAndTellRecording: vi.fn(async () => {}), pickShowAndTellVideo: vi.fn(), onShowAndTellRecordingState: vi.fn(() => () => {}),
}));
vi.mock('./native-shell', () => shell);
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
import { ShowAndTellScreen } from './ShowAndTellScreen';
import type { CompanionClient } from './companion';
import type { ShowAndTellStatus } from './showAndTell';
import { resetWalkQueueForTests, walkQueue } from './pendingWalks';

beforeEach(() => { localStorage.clear(); resetWalkQueueForTests(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
const video = { path: '/tmp/freddai-showandtell/a.mp4', name: 'a.mp4', mime: 'video/mp4', bytes: 1000, durationS: 65 };
const projects = [{ id: 'p1', name: 'Alpha' }, { id: 'p2', name: 'Beta' }];
function setup(client: Partial<CompanionClient>) {
  shell.pickShowAndTellVideo.mockResolvedValue(video);
  const onOpenThread = vi.fn(), onBack = vi.fn();
  render(<ShowAndTellScreen client={client as CompanionClient} projects={projects} onOpenThread={onOpenThread} onBack={onBack} />);
  return { onOpenThread, onBack };
}
const toSend = async () => { await userEvent.click(await screen.findByRole('button', { name: 'Choose a screen recording' })); await userEvent.click(await screen.findByRole('button', { name: 'Send to Mac' })); };

it('shows the record step with the in-app-only note and hides Record when unavailable', async () => {
  setup({});
  expect(await screen.findByRole('button', { name: 'Record Freddai' })).toBeTruthy();
  expect(screen.getByText(/only this app/)).toBeTruthy();
  cleanup();
  shell.showAndTellRecordingAvailable.mockResolvedValueOnce(false);
  setup({});
  await screen.findByRole('button', { name: 'Choose a screen recording' });
  expect(screen.queryByRole('button', { name: 'Record Freddai' })).toBeNull();
});

it('hides the choose button and shows a status while a picked video is processing', async () => {
  let push: (s: { state: 'idle' | 'recording' | 'processing'; elapsedS: number }) => void = () => {};
  shell.onShowAndTellRecordingState.mockImplementationOnce(((cb: typeof push) => { push = cb; return () => {}; }) as never);
  shell.showAndTellRecordingAvailable.mockResolvedValueOnce(false);
  setup({});
  await screen.findByRole('button', { name: 'Choose a screen recording' });
  act(() => push({ state: 'processing', elapsedS: 0 }));
  expect((await screen.findByRole('status')).textContent).toBe('Preparing video…');
  expect(screen.queryByRole('button', { name: 'Choose a screen recording' })).toBeNull();
  act(() => push({ state: 'idle', elapsedS: 0 }));
  expect(await screen.findByRole('button', { name: 'Choose a screen recording' })).toBeTruthy();
});

it('records, shows the timer, and moves to the send step after stop', async () => {
  shell.stopShowAndTellRecording.mockResolvedValue(video);
  setup({});
  await userEvent.click(await screen.findByRole('button', { name: 'Record Freddai' }));
  expect(shell.startShowAndTellRecording).toHaveBeenCalledWith({ microphone: true });
  await userEvent.click(await screen.findByRole('button', { name: 'Stop recording' }));
  expect(await screen.findByRole('button', { name: 'Send to Mac' })).toBeTruthy();
});

it('sends with chosen options, reports progress, walks the phases and opens the thread', async () => {
  const statuses: ShowAndTellStatus[] = [{ id: 'w', phase: 'transcribing' }, { id: 'w', phase: 'done', sessions: ['t9'] }];
  let i = 0;
  const showAndTellSend = vi.fn(async (_v, _d, _o, onProgress) => { onProgress?.(500, 1000); return { id: 'w' }; });
  const showAndTellStatus = vi.fn(async () => statuses[Math.min(i++, 1)]);
  const { onOpenThread } = setup({ showAndTellSend, showAndTellStatus });
  await userEvent.click(await screen.findByRole('button', { name: 'Choose a screen recording' }));
  await userEvent.selectOptions(screen.getByLabelText('Project'), 'p2');
  await userEvent.click(screen.getByRole('button', { name: 'Bypass' }));
  await userEvent.click(screen.getByRole('button', { name: 'One per issue' }));
  await userEvent.click(screen.getByRole('button', { name: 'Send to Mac' }));
  expect(showAndTellSend).toHaveBeenCalledWith(video, expect.stringMatching(/iPhone|iPad/), { project: 'p2', permission_mode: 'bypass', split: 'per_item' }, expect.any(Function));
  expect(await screen.findByText('Transcribing…')).toBeTruthy();
  const open = await screen.findByRole('button', { name: 'Open thread' }, { timeout: 4000 });
  await userEvent.click(open);
  expect(onOpenThread).toHaveBeenCalledWith('t9');
}, 10000);

it('shows an upload error inline and retries', async () => {
  const showAndTellSend = vi.fn().mockRejectedValueOnce(new Error('Screen recording is too large (max 400 MB)')).mockResolvedValueOnce({ id: 'w' });
  setup({ showAndTellSend, showAndTellStatus: vi.fn(async () => ({ id: 'w', phase: 'error' as const, reason: 'boom' })) });
  await toSend();
  expect((await screen.findByRole('alert')).textContent).toContain('too large');
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Failed: boom')).toBeTruthy();
  expect(showAndTellSend).toHaveBeenCalledTimes(2);
});

it('keeps polling and explains when the Mac has not picked the recording up', async () => {
  const showAndTellStatus = vi.fn(async () => ({ id: 'w', phase: 'missing' as const }));
  setup({ showAndTellSend: vi.fn(async () => ({ id: 'w' })), showAndTellStatus });
  await toSend();
  expect(await screen.findByText(/Is Freddai open on your Mac/)).toBeTruthy();
  await waitFor(() => expect(showAndTellStatus.mock.calls.length).toBeGreaterThan(1), { timeout: 5000 });
}, 10000);

it('saves the walk when the Mac is unreachable, explains it in plain words, and shows it again when the screen reopens', async () => {
  const showAndTellSend = vi.fn().mockRejectedValue(new Error('Mac did not respond'));
  const client = { showAndTellSend, showAndTellStatus: vi.fn() };
  setup(client);
  await toSend();
  expect(await screen.findByText("Your Mac can't be reached. This recording is saved and will send automatically when it's back.")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try now' })).toBeTruthy();
  cleanup();
  setup(client);
  expect(await screen.findByText(/This recording is saved and will send automatically/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Choose a screen recording' })).toBeNull();
});

it('asks before discarding a saved walk, then deletes the video', async () => {
  const showAndTellDelete = vi.fn(async () => {});
  setup({ showAndTellSend: vi.fn().mockRejectedValue(new Error('timed out')), showAndTellDelete });
  await toSend();
  await userEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(showAndTellDelete).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
  await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await userEvent.click(screen.getByRole('button', { name: 'Yes, discard' }));
  await waitFor(() => expect(showAndTellDelete).toHaveBeenCalledWith(video.path));
  expect(await screen.findByRole('button', { name: 'Choose a screen recording' })).toBeTruthy();
});

it('shows the Mac\'s own message for a real error, with Retry and Discard', async () => {
  setup({ showAndTellSend: vi.fn().mockRejectedValue(new Error('Project not found')) });
  await toSend();
  expect((await screen.findByRole('alert')).textContent).toBe('Project not found');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy();
});
