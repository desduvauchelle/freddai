import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
afterEach(cleanup);
import { FailedTurnRecovery, failedTurnMessage } from './FailedTurnRecovery';
vi.mock('../desktop/ComposerAgentPicker', () => ({ ComposerAgentPicker: ({ onAgentChange }: { onAgentChange: (agent: string, model: string) => void }) => <button onClick={() => onAgentChange('other', 'other-model')}>Change model</button> }));
const file = { id: 'attachment', name: 'image.png', bytes: 10, mime: 'image/png', sha256: '' };
const messages = [{ id: 'first', role: 'user', text: 'old' }, { id: 'last', role: 'user', text: 'failed message', attachments: [file] }, { id: 'tool', role: 'tool', text: 'output' }];
describe('failed turn recovery', () => {
  it('dismisses the failure, shows an error when persisting fails, and hides the button without a handler', async () => {
    const dismiss = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<FailedTurnRecovery messages={messages} options={[{ id: 'old', label: 'Old' }]} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native onResend={vi.fn()} onRetry={vi.fn()} onDismiss={dismiss}/>);
    fireEvent.click(screen.getByLabelText('Dismiss this error and mark the thread as done'));
    await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1));
    const failing = vi.fn().mockRejectedValue(new Error('Disk full'));
    rerender(<FailedTurnRecovery messages={messages} options={[{ id: 'old', label: 'Old' }]} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native onResend={vi.fn()} onRetry={vi.fn()} onDismiss={failing}/>);
    fireEvent.click(screen.getByText('Dismiss'));
    expect((await screen.findByRole('alert')).textContent).toBe('Disk full');
    rerender(<FailedTurnRecovery messages={messages} options={[{ id: 'old', label: 'Old' }]} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native onResend={vi.fn()}/>);
    expect(screen.queryByText('Dismiss')).toBeNull();
  });
  it('does not blame the model for a connected-services outage, and still does for a genuine model failure', () => {
    const outage = 'Service connectors (composio) unavailable: composio: GET /connected_accounts -> HTTP 500: {"error":{"message":"x","request_id":"93480f4d-07a6-45f5-ba0d-62be20ae6f5a"}}';
    const card = (error: string) => <FailedTurnRecovery messages={messages} options={[{ id: 'old', label: 'Old' }]} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native failedOn="Codex · LC · Fast" error={error} onResend={vi.fn()} onRetry={vi.fn()}/>;
    const { rerender } = render(card(outage));
    expect(screen.getByText(/Your connection and model are fine\. Retry here/)).toBeTruthy();
    expect(screen.queryByText(/Pick a connection and model/)).toBeNull();
    expect(screen.queryByText(/Failed on Codex/)).toBeNull();
    expect(screen.getAllByText('Retry in this thread')).toHaveLength(1);
    rerender(card('Agent exited with code 1'));
    expect(screen.getByText(/Pick a connection and model, then retry here/)).toBeTruthy();
    expect(screen.getByText('Failed on Codex · LC · Fast.')).toBeTruthy();
  });
  it('selects the last user message with its attachments', () => {
    expect(failedTurnMessage(messages)).toBe(messages[1]);
    expect(failedTurnMessage([])).toBeUndefined();
  });
  it('resends with a changed agent and retains a request id after a delivery error', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValue(undefined);
    render(<FailedTurnRecovery messages={messages} options={[{ id: 'old', label: 'Old' }, { id: 'other', label: 'Other' }]} initialAgent="old" initialSelection={{ model: 'old-model', effort: 'high' }} native={false} onResend={send}/>);
    fireEvent.click(screen.getByText('Change model'));
    fireEvent.click(screen.getByText('Resend in new thread'));
    await screen.findByText('Disconnected');
    expect(send.mock.calls[0][0]).toEqual(messages[1]);
    expect(send.mock.calls[0][1]).toEqual({ agent: 'other', model: 'other-model', effort: 'default' });
    fireEvent.click(screen.getByText('Resend in new thread'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][2]).toBe(send.mock.calls[0][2]);
  });
  const options = [{ id: 'old', label: 'Old' }, { id: 'other', label: 'Other' }];
  it('renders both buttons and retries the last user message in this thread', async () => {
    const retry = vi.fn().mockResolvedValue(undefined);
    render(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native onResend={vi.fn()} onRetry={retry}/>);
    expect(screen.getByText('Resend in new thread')).toBeTruthy();
    fireEvent.click(screen.getByText('Retry in this thread'));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(retry.mock.calls[0][0]).toBe(messages[1]);
    expect(retry.mock.calls[0][1]).toEqual({ model: 'm', effort: 'high', agent: 'old' });
    expect(typeof retry.mock.calls[0][2]).toBe('string');
  });
  it('retries with the account/model picked in the recovery picker', async () => {
    const retry = vi.fn().mockResolvedValue(undefined);
    render(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'old-model', effort: 'high' }} native onResend={vi.fn()} onRetry={retry}/>);
    fireEvent.click(screen.getByText('Change model'));
    fireEvent.click(screen.getByText('Retry in this thread'));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(retry.mock.calls[0][1]).toEqual({ agent: 'other', model: 'other-model', effort: 'default' });
  });
  it('disables retry and resend with a reason when no connection is selected', () => {
    render(<FailedTurnRecovery messages={messages} options={options} initialAgent="gone" initialSelection={{ model: 'm', effort: 'high' }} native onResend={vi.fn()} onRetry={vi.fn()}/>);
    expect((screen.getByText('Retry in this thread') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('Resend in new thread') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Pick a connection to retry.')).toBeTruthy();
  });
  it('states what failed and calls retry once on a double tap', async () => {
    let finish = () => {};
    const retry = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    render(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native failedOn="Codex · RS · Smart" onResend={vi.fn()} onRetry={retry}/>);
    expect(screen.getByText('Failed on Codex · RS · Smart.')).toBeTruthy();
    expect(screen.getByText(/then retry here\. Nothing is lost/)).toBeTruthy();
    const button = screen.getByText('Retry in this thread');
    fireEvent.click(button); fireEvent.click(button);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry.mock.calls[0]).toEqual([messages[1], { model: 'm', effort: 'high', agent: 'old' }, expect.any(String)]);
    finish();
    await waitFor(() => expect(screen.getByText('Retry in this thread')).toBeTruthy());
  });
  it('without a retry handler shows why only a new thread is offered', () => {
    render(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native retryUnavailableReason="Update Freddai on your Mac to retry in this thread." onResend={vi.fn()}/>);
    expect(screen.getByText('Update Freddai on your Mac to retry in this thread.').getAttribute('role')).toBe('status');
    expect(screen.queryByText('Retry in this thread')).toBeNull();
    expect(screen.getByText('Change model and resend in a new thread. Attachments are included.')).toBeTruthy();
    expect(screen.getByText('Resend in new thread')).toBeTruthy();
  });
  it('shows a thrown retry error inline', async () => {
    render(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native onResend={vi.fn()} onRetry={vi.fn().mockRejectedValue(new Error('Host exploded'))}/>);
    fireEvent.click(screen.getByText('Retry in this thread'));
    expect((await screen.findByRole('alert')).textContent).toBe('Host exploded');
  });
  it('explains why the buttons are disabled', () => {
    const { rerender } = render(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native disabled onResend={vi.fn()} onRetry={vi.fn()}/>);
    expect((screen.getByText('Retry in this thread') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Another action is still running.')).toBeTruthy();
    rerender(<FailedTurnRecovery messages={messages} options={options} initialAgent="old" initialSelection={{ model: 'm', effort: 'high' }} native={false} disabled onResend={vi.fn()} onRetry={vi.fn()}/>);
    expect(screen.getByText('Only available in the desktop app.')).toBeTruthy();
  });
});
