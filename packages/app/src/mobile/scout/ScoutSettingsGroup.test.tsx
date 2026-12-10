// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ScoutSettingsGroup } from './ScoutSettingsGroup';
import { scoutTestClient } from './tabs/test-helpers';
import { readBuckets } from './scout-client';

afterEach(cleanup);
const setup = async (intercepts: Parameters<typeof scoutTestClient>[0] = {}, onOpenScout = () => {}) => {
  const t = scoutTestClient(intercepts);
  render(<ScoutSettingsGroup client={t.client} snapshot={await t.snapshot()} onOpenScout={onOpenScout} />);
  return t;
};

describe('ScoutSettingsGroup', () => {
  it('opens Scout from the first row', async () => {
    const open = vi.fn();
    await setup({}, open);
    fireEvent.click(screen.getByRole('button', { name: 'Sources and workspaces' }));
    expect(open).toHaveBeenCalledOnce();
  });
  it('says the key is missing, points to the Mac and does not let the models be edited', async () => {
    await setup({ openrouter_status: async () => ({ configured: false, verified: null, error: null }) });
    expect((await screen.findByTestId('openrouter-key')).textContent).toBe('No key set');
    expect(screen.getByText('Set the key in Freddai on your Mac')).toBeTruthy();
    await screen.findByDisplayValue('anthropic/claude-sonnet-4.5');
    expect((screen.getByLabelText('Agent model') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('Classifier model') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /set.*key|save key/i })).toBeNull();
  });
  it('shows a set key read-only and the mail connection with the Mac pointer', async () => {
    await setup();
    expect((await screen.findByTestId('openrouter-key')).textContent).toBe('Key set and verified');
    expect((await screen.findByTestId('mail-provider')).textContent).toBe('IMAP · Connected');
    expect(screen.getByText('Change this in Freddai on your Mac.')).toBeTruthy();
    expect(screen.queryByPlaceholderText(/sk-or|api key/i)).toBeNull();
  });
  it('checks the agent model with the Mac and saves only the settings', async () => {
    const t = await setup();
    const input = await screen.findByDisplayValue('anthropic/claude-sonnet-4.5');
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'openai/gpt-5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save agent model' }));
    await screen.findByText('Model found');
    expect(t.calls.find(c => c.op === 'openrouter_check_model')?.input).toEqual({ model: 'openai/gpt-5' });
    const file = await readBuckets(t.client);
    expect(file.settings).toMatchObject({ openrouterModel: 'openai/gpt-5', classifierModel: 'typesafe/jev-1.14' });
    expect(file.buckets).toHaveLength(5);
  });
  it('does not save a model the Mac cannot find', async () => {
    const t = await setup({ openrouter_check_model: async () => ({ ok: false, error: 'No such model on OpenRouter.' }) });
    const input = await screen.findByDisplayValue('anthropic/claude-sonnet-4.5');
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'nope/nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save agent model' }));
    expect((await screen.findByRole('alert')).textContent).toBe('No such model on OpenRouter.');
    expect(t.calls.some(c => c.op === 'scout_file_write')).toBe(false);
  });
  it('picks the classifier from the decision models, checking it as a decision model', async () => {
    const t = await setup();
    const select = await screen.findByLabelText('Classifier model');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save classifier model' }));
    await screen.findByText('Turned off');
    expect((await readBuckets(t.client)).settings?.classifierModel).toBe('');
    fireEvent.change(select, { target: { value: 'typesafe/jev-1.14' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save classifier model' }));
    await waitFor(() => expect(t.calls.find(c => c.op === 'openrouter_check_model' && c.input.kind === 'decisions')?.input).toEqual({ model: 'typesafe/jev-1.14', kind: 'decisions' }));
    await waitFor(async () => expect((await readBuckets(t.client)).settings?.classifierModel).toBe('typesafe/jev-1.14'));
  });
  it('offers no Scout notification switches', async () => {
    await setup();
    await screen.findByTestId('openrouter-key');
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });
});
