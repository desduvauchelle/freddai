import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { CompanionDashboard, DASHBOARD_VIEW_KEY } from './CompanionDashboard';
import { createFixtureClient } from './fixture-client';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => localStorage.clear());
afterEach(cleanup);

async function setup(extra: { withCommander?: boolean } = {}) {
  const client = createFixtureClient();
  const full = await client.snapshot(new AbortController().signal);
  const snapshot = extra.withCommander === false ? { ...full, projects: full.projects.filter(p => p.kind !== 'commander') } : full;
  const onOpenCommander = vi.fn();
  const ui = <CompanionDashboard client={client} snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} onOpenCommander={onOpenCommander} onSendCommander={vi.fn()} />;
  return { ui, onOpenCommander };
}
const tab = (name: string) => screen.getByRole('tab', { name });

it('defaults to Overview: no Master Chief cluster, projects visible', async () => {
  const { ui } = await setup();
  render(ui);
  expect(tab('Overview').getAttribute('aria-selected')).toBe('true');
  expect(tab('Master Chief').getAttribute('aria-selected')).toBe('false');
  expect(screen.queryByRole('region', { name: 'Master Chief cluster' })).toBeNull();
  expect(screen.getByRole('article', { name: 'Project Freddai' })).toBeTruthy();
});

it('puts the filter bar under the switch and above the Office and cards, with no "Your projects" heading', async () => {
  const { ui } = await setup();
  render(ui);
  const bar = screen.getByRole('toolbar', { name: 'Dashboard filters' });
  expect(screen.queryByRole('heading', { name: 'Your projects' })).toBeNull();
  expect(screen.getByRole('tablist', { name: 'Dashboard view' }).compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(bar.compareDocumentPosition(screen.getByRole('article', { name: 'Project Freddai' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(tab('Master Chief'));
  expect(screen.queryByRole('toolbar', { name: 'Dashboard filters' })).toBeNull();
});

it('switching shows the Master Chief cluster and hides the overview, and back again', async () => {
  const { ui, onOpenCommander } = await setup();
  render(ui);
  fireEvent.click(tab('Master Chief'));
  expect(await screen.findByRole('region', { name: 'Master Chief cluster' })).toBeTruthy();
  expect(screen.queryByRole('article', { name: 'Project Freddai' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Your projects' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Chat with Master Chief' }));
  expect(onOpenCommander).toHaveBeenCalled();
  fireEvent.click(tab('Overview'));
  expect(screen.queryByRole('region', { name: 'Master Chief cluster' })).toBeNull();
  expect(screen.getByRole('article', { name: 'Project Freddai' })).toBeTruthy();
});

it('persists the choice in localStorage and restores it on the next mount', async () => {
  const { ui } = await setup();
  const first = render(ui);
  fireEvent.click(tab('Master Chief'));
  expect(localStorage.getItem(DASHBOARD_VIEW_KEY)).toBe('chief');
  expect(DASHBOARD_VIEW_KEY).toBe('freddai.dashboard.mobileView');
  first.unmount();
  render(ui);
  expect(tab('Master Chief').getAttribute('aria-selected')).toBe('true');
  expect(await screen.findByRole('region', { name: 'Master Chief cluster' })).toBeTruthy();
  fireEvent.click(tab('Overview'));
  expect(localStorage.getItem(DASHBOARD_VIEW_KEY)).toBe('overview');
});

it('shows no switch (plain dashboard) when there is no Master Chief', async () => {
  localStorage.setItem(DASHBOARD_VIEW_KEY, 'chief');
  const { ui } = await setup({ withCommander: false });
  render(ui);
  expect(screen.queryByRole('tablist', { name: 'Dashboard view' })).toBeNull();
  expect(screen.getByRole('article', { name: 'Project Freddai' })).toBeTruthy();
});
