// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SourcesTab } from './SourcesTab';
import { scoutTestClient } from './test-helpers';
import { loadSources } from '../scout-client';

afterEach(cleanup);
const setup = async (intercepts: Parameters<typeof scoutTestClient>[0] = {}) => {
  const t = scoutTestClient(intercepts);
  render(<SourcesTab client={t.client} snapshot={await t.snapshot()} />);
  await screen.findByText('Add a mail account in Freddai on your Mac');
  return t;
};
const row = (name: RegExp) => screen.getByRole('button', { name });
const sheet = () => within(screen.getByRole('dialog'));

describe('SourcesTab', () => {
  it('groups accounts by workspace with an Unassigned group, status, error text and the project', async () => {
    await setup();
    const work = screen.getByRole('region', { name: 'Workspace Work' });
    expect(within(work).getByRole('heading', { name: /Work/ })).toBeTruthy();
    expect(within(work).getByText(/Lucy Web/)).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Workspace Home' })).getByText('Paused')).toBeTruthy();
    const unassigned = screen.getByRole('region', { name: 'Workspace Unassigned' });
    expect(within(unassigned).getByText('Gmail · Personal')).toBeTruthy();
    expect(within(unassigned).getByText('Error')).toBeTruthy();
    expect(within(unassigned).getByRole('alert').textContent).toContain('the token expired');
  });
  it('shows adding an account as plain text, not a button', async () => {
    await setup();
    expect(screen.queryByRole('button', { name: /add/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /remove|disconnect/i })).toBeNull();
  });
  it('assigns a source to a workspace and project, persists it and regroups the list', async () => {
    const t = await setup();
    fireEvent.click(row(/Gmail · Personal/));
    fireEvent.change(sheet().getByLabelText('Workspace'), { target: { value: 'ws-work' } });
    // The project list is filtered to the chosen workspace.
    expect([...(sheet().getByLabelText('Project') as HTMLSelectElement).options].map(o => o.textContent).sort()).toEqual(['Freddai', 'Lucy Web', 'No project']);
    fireEvent.change(sheet().getByLabelText('Project'), { target: { value: 'freddai' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(screen.getByRole('region', { name: 'Workspace Work' })).getByText('Gmail · Personal')).toBeTruthy();
    const saved = (await loadSources(t.client)).find(s => s.id === 'src-personal');
    expect(saved).toMatchObject({ workspaceId: 'ws-work', projectId: 'freddai' });
    expect(t.calls.filter(c => c.op === 'scout_file_write').map(c => c.input.name)).toEqual(['scout-source-prefs.json']);
  });
  it('drops a project that does not belong to the newly chosen workspace', async () => {
    const t = await setup();
    fireEvent.click(row(/Work.*denis@lucyweb/s));
    expect((sheet().getByLabelText('Project') as HTMLSelectElement).value).toBe('lucy-web');
    fireEvent.change(sheet().getByLabelText('Workspace'), { target: { value: 'ws-home' } });
    expect((sheet().getByLabelText('Project') as HTMLSelectElement).value).toBe('');
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await loadSources(t.client)).find(s => s.id === 'src-work')).toMatchObject({ workspaceId: 'ws-home' });
    expect((await loadSources(t.client)).find(s => s.id === 'src-work')?.projectId).toBeUndefined();
  });
  it('keeps the project when the new workspace lists it', async () => {
    await setup();
    fireEvent.click(row(/Work.*denis@lucyweb/s));
    fireEvent.change(sheet().getByLabelText('Workspace'), { target: { value: 'ws-work' } });
    expect((sheet().getByLabelText('Project') as HTMLSelectElement).value).toBe('lucy-web');
  });
  it('rolls back and shows the Mac\'s error when the save fails', async () => {
    await setup({ scout_file_write: async () => { throw new Error('API keys and account sign-ins stay on your Mac. Set this up in Freddai on your Mac.'); } });
    fireEvent.click(row(/Gmail · Personal/));
    fireEvent.change(sheet().getByLabelText('Workspace'), { target: { value: 'ws-work' } });
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    expect((await sheet().findByRole('alert')).textContent).toContain('stay on your Mac');
    // Still open with the draft, and the list behind is back to Unassigned.
    expect((sheet().getByLabelText('Workspace') as HTMLSelectElement).value).toBe('ws-work');
    expect(within(screen.getByRole('region', { name: 'Workspace Unassigned', hidden: true })).getByText('Gmail · Personal')).toBeTruthy();
    expect((sheet().getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('edits the nickname and pause', async () => {
    const t = await setup();
    fireEvent.click(row(/Gmail · Personal/));
    fireEvent.change(sheet().getByLabelText('Nickname'), { target: { value: ' Home mail ' } });
    fireEvent.click(sheet().getByRole('switch', { name: 'Paused' }));
    fireEvent.click(sheet().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await loadSources(t.client)).find(s => s.id === 'src-personal')).toMatchObject({ nickname: 'Home mail', paused: true });
  });
  it('shows the real error when loading fails', async () => {
    const t = scoutTestClient({ scout_inbox_read: async () => { throw new Error('Freddai host is unavailable'); } });
    render(<SourcesTab client={t.client} snapshot={await t.snapshot()} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Freddai host is unavailable');
  });
});
