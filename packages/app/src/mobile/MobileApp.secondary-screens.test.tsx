import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient } from './fixture-client';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
import { MobileApp } from './MobileApp';

beforeAll(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); });
afterEach(cleanup);

async function openFromThreads(name: string) {
  render(<MobileApp client={createFixtureClient()} onPairAgain={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name }));
}

// Regression: on the Show and tell screen the thread-list chrome (Dashboard / Master Chief, search, filters, "Threads" header) rendered above the screen.
it('Show and tell shows only its own header, not the thread-list chrome', async () => {
  await openFromThreads('Show and tell');
  await screen.findByRole('heading', { name: 'Show and tell' });
  expect(screen.queryByPlaceholderText(/Search projects and threads/)).toBeNull();
  expect(screen.queryByRole('button', { name: /^Dashboard$/ })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Threads' })).toBeNull();
});

it('Schedules is reachable in fixture mode and lists schedules grouped by status', async () => {
  await openFromThreads('Schedules');
  const active = await screen.findByRole('region', { name: 'Active' });
  expect(within(active).getByRole('region', { name: 'Morning inbox triage' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Paused' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Ended' })).toBeTruthy();
});

it('fixture schedules can be paused and created in memory', async () => {
  await openFromThreads('Schedules');
  await userEvent.click(await screen.findByRole('switch', { name: 'Pause Nightly test run' }));
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Paused' })).getByRole('region', { name: 'Nightly test run' })).toBeTruthy());
  await userEvent.click(screen.getByRole('button', { name: /^New/ }));
  await userEvent.type(screen.getByLabelText('Name'), 'Brand new routine');
  await userEvent.type(document.querySelector('textarea')!, 'Do the thing');
  await userEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Active' })).getByRole('region', { name: 'Brand new routine' })).toBeTruthy());
  await act(async () => {});
});
