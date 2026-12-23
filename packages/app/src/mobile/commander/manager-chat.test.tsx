import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient } from '../fixture-client';
import { MobileApp } from '../MobileApp';

vi.mock('../../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => localStorage.clear());
afterEach(cleanup);

async function openProjectManagerTab(client: ReturnType<typeof createFixtureClient>, project: string) {
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: `Open project ${project}` }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Manager' }));
}

it('shows a compact entry card for a project with a manager, with a status line and no approval list, and never lists the manager as a project or thread', async () => {
  const client = createFixtureClient();
  await openProjectManagerTab(client, 'Freddai');
  const card = await screen.findByRole('region', { name: 'Freddai manager' });
  expect(await within(card).findByText('1 running')).toBeTruthy();
  expect(within(card).getByRole('button', { name: 'Open chat' })).toBeTruthy();
  expect(within(card).queryByRole('group', { name: 'Needs you' })).toBeNull();
  expect(card.textContent).not.toMatch(/need you|needs you/i);
  expect(within(card).queryByText('Install the latest build on the paired iPhone')).toBeNull();
  // The manager's project and conversation never show up in the project list of the sheet.
  expect(screen.queryByText('Freddai manager chat')).toBeNull();
});

it('says "Not started yet" for a project without a manager', async () => {
  await openProjectManagerTab(createFixtureClient(), 'Lucy Web');
  const card = await screen.findByRole('region', { name: 'Lucy Web manager' });
  expect(await within(card).findByText('Not started yet')).toBeTruthy();
  expect(within(card).queryByRole('group', { name: 'Needs you' })).toBeNull();
});

it('opens the manager chat with the project identity, then Board and Activity from the avatar sheet', async () => {
  const client = createFixtureClient();
  await openProjectManagerTab(client, 'Freddai');
  fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  const header = await screen.findByRole('banner', { name: 'Freddai manager header' });
  expect(header.textContent).toContain('Freddai');
  expect(within(header).getByText('Manager')).toBeTruthy();
  expect(await screen.findByText(/Two things are moving/)).toBeTruthy();
  fireEvent.click(await within(header).findByRole('button', { name: /Freddai manager: open Board, Activity, Threads and Notes/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Freddai manager' });
  expect(within(dialog).getAllByRole('tab').map(t => t.textContent?.replace(/\d+$/, ''))).toEqual(['Board', 'Activity', 'Threads', 'Notes']);
  // The manager's own approval is asked inline in its chat, not in the sheet, and Master Chief's is not asked here.
  expect(within(dialog).queryByRole('article')).toBeNull();
  const inline = await screen.findByRole('group', { name: 'Needs your answer' });
  expect(within(inline).getByRole('article', { name: /Proposal: Install the latest build/ })).toBeTruthy();
  expect(screen.queryByRole('article', { name: /pricing FAQ/ })).toBeNull();
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Board' }));
  expect(await within(dialog).findByRole('region', { name: 'In progress' })).toBeTruthy();
  expect(within(dialog).getByText('Fix flaky unread badge test')).toBeTruthy();
  expect(within(dialog).getByRole('region', { name: 'Next' })).toBeTruthy();
  expect(within(dialog).getByRole('region', { name: 'Done' })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Activity' }));
  expect((await within(dialog).findAllByText('Started a thread')).length).toBe(2);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Failed' }));
  expect(within(dialog).getByText(/The thread is archived/)).toBeTruthy();
  expect(within(dialog).queryByText('Wrote a note')).toBeNull();
  // Threads: only what this manager delegated, not Master Chief's.
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Threads' }));
  expect(await within(dialog).findByRole('button', { name: 'Fix flaky unread badge test' })).toBeTruthy();
  expect(within(dialog).queryByRole('button', { name: 'Check the pricing page copy' })).toBeNull();
  await act(async () => {});
});

it("Master Chief's Threads tab lists what it delegated, not the managers' work, and gains Board and Activity", async () => {
  render(<MobileApp client={createFixtureClient()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Master Chief' }));
  const header = await screen.findByRole('banner', { name: 'Master Chief header' });
  fireEvent.click(await within(header).findByRole('button', { name: /open Board/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Master Chief' });
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Threads' }));
  expect(await within(dialog).findByRole('button', { name: 'Check the pricing page copy' })).toBeTruthy();
  expect(within(dialog).queryByRole('button', { name: 'Fix flaky unread badge test' })).toBeNull();
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Board' }));
  // Master Chief's board tags rows with their project.
  expect((await within(dialog).findAllByTitle('Dormouse Rive')).length).toBeGreaterThan(0);
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Activity' }));
  expect((await within(dialog).findAllByText('Started a thread')).length).toBe(1);
  await act(async () => {});
});

it('first message of a project without a manager: manager_ensure, then a normal thread in the returned manager project', async () => {
  const client = createFixtureClient();
  const order: string[] = [];
  const ensureOriginal = client.commander!.ensureManager!.bind(client.commander);
  client.commander!.ensureManager = async project => { order.push(`ensure:${project}`); return ensureOriginal(project); };
  const startOriginal = client.start.bind(client);
  client.start = async input => { order.push(`start:${input.project}`); return startOriginal(input); };
  await openProjectManagerTab(client, 'Lucy Web');
  fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  expect(await screen.findByText("What should I be doing for Lucy Web?")).toBeTruthy();
  const starters = within(screen.getByRole('group', { name: 'Suggestions' })).getAllByRole('button');
  expect(starters.map(b => b.textContent)).toEqual(['Give me a status of this project', 'What needs me right now?', 'Set up a weekly dependency and vulnerability check']);
  const startedBefore = (await client.snapshot(new AbortController().signal)).threads.length;
  fireEvent.click(starters[1]);
  await waitFor(() => expect(order).toEqual(['ensure:lucy-web', 'start:lucy-web-manager']));
  const snap = await client.snapshot(new AbortController().signal);
  expect(snap.projects.find(p => p.kind === 'manager' && p.manages === 'lucy-web')?.id).toBe('lucy-web-manager');
  expect(snap.threads.length).toBe(startedBefore + 1);
  expect(snap.threads[0]).toMatchObject({ project: 'lucy-web-manager', title: 'What needs me right now?' });
  // The chat then shows the manager conversation, not the first-run state.
  expect(await screen.findByRole('banner', { name: 'Lucy Web manager header' })).toBeTruthy();
  expect(screen.queryByText(/(Tell it what to keep track of|What should I be doing for)/)).toBeNull();
});

it('a manager_ensure failure is shown loudly, nothing is launched, and the text is not lost', async () => {
  const client = createFixtureClient();
  client.commander!.ensureManager = async () => { throw new Error('Mac is busy'); };
  client.start = vi.fn(client.start);
  await openProjectManagerTab(client, 'Lucy Web');
  fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Give me a status of this project' }));
  expect((await screen.findByText(/Couldn't start the manager: Mac is busy/))).toBeTruthy();
  expect(client.start).not.toHaveBeenCalled();
});
