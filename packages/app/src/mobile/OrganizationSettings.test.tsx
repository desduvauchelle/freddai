import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { OrganizationSettings } from './OrganizationSettings';
import type { CompanionSnapshot } from './companion';
import { createMockGoogleHost, mockAccounts } from '../desktop/google-mocks';

afterEach(cleanup);
const snapshot: CompanionSnapshot = {
  projects: [
    { id: 'a', name: 'Alpha', color: '#112233', canStart: false, email_accounts: [] },
    { id: 'cmd', name: 'Master Chief', color: '#445566', canStart: true, kind: 'commander' },
  ],
  workspaces: [{ id: 'w', name: 'Work', color: '#112233', projects: ['a'], email_accounts: ['inherited@example.com'] }],
  threads: [],
};
const gmail = (email: string) => ({ ...mockAccounts[0], email, name: email });
const host = () => createMockGoogleHost({ accounts: [gmail('alex@example.com'), gmail('inherited@example.com')] }).command;

const addAccount = async (email: RegExp) => {
  await userEvent.click(await screen.findByRole('button', { name: 'Add email account' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: email }));
};

it('lists only linked accounts: the inherited one is shown without a remove button, unlinked ones are not', async () => {
  render(<OrganizationSettings snapshot={snapshot} disabled={false} googleCommand={host()} onSaveEmailAccounts={vi.fn()}/>);
  expect(await screen.findByText('inherited@example.com')).toBeTruthy();
  expect(screen.getByText(/from workspace Work/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Remove inherited@example.com/ })).toBeNull();
  expect(screen.queryByText('alex@example.com')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('offers only unlinked accounts in the add menu', async () => {
  render(<OrganizationSettings snapshot={snapshot} disabled={false} googleCommand={host()} onSaveEmailAccounts={vi.fn()}/>);
  await userEvent.click(await screen.findByRole('button', { name: 'Add email account' }));
  expect(await screen.findByRole('menuitem', { name: /alex@example.com/ })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: /inherited@example.com/ })).toBeNull();
});

it('does not show the picker for chief projects', async () => {
  render(<OrganizationSettings snapshot={snapshot} disabled={false} googleCommand={host()} onSaveEmailAccounts={vi.fn()}/>);
  await screen.findByRole('button', { name: 'Add email account' });
  expect(screen.getAllByRole('group', { name: /Email accounts/ })).toHaveLength(1);
  expect(screen.queryByRole('group', { name: 'Email accounts for Master Chief' })).toBeNull();
});

it('saves an added account through the operation, and a removed one', async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<OrganizationSettings snapshot={snapshot} disabled={false} googleCommand={host()} onSaveEmailAccounts={onSave}/>);
  await addAccount(/alex@example.com/);
  expect(screen.getByRole('button', { name: 'Remove alex@example.com' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save email accounts' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith('a', ['alex@example.com']));
  fireEvent.click(screen.getByRole('button', { name: 'Remove alex@example.com' }));
  expect(screen.queryByText('alex@example.com')).toBeNull();
});

it('shows a failed save in place and keeps the selection', async () => {
  const onSave = vi.fn().mockRejectedValue(new Error('Project unavailable'));
  render(<OrganizationSettings snapshot={snapshot} disabled={false} googleCommand={host()} onSaveEmailAccounts={onSave}/>);
  await addAccount(/alex@example.com/);
  fireEvent.click(screen.getByRole('button', { name: 'Save email accounts' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Project unavailable');
  expect(screen.getByRole('button', { name: 'Remove alex@example.com' })).toBeTruthy();
});
