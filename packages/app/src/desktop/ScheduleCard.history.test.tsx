import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ScheduleCard } from './ScheduleCard';
import type { Schedule } from './types';

afterEach(cleanup);
const base = { id: 's', name: 'Triage', project: 'p', account: 'a', routing: 'fixed', cron: '0 8 * * 1-5', timezone: 'UTC', prompt: 'x', enabled: true, options: {}, next_due: Date.now() + 3600_000 } as unknown as Schedule;
const runs = [
  { id: 'old', due: Date.UTC(2026, 11, 6, 13), state: 'failed', session: 't1', reason: 'Agent exited with code 1', note: 'Rate limit' },
  { id: 'new', due: Date.UTC(2026, 11, 8, 13), state: 'done', session: 't2', reason: null },
];
const noop = () => {};
const show = (richHistory: boolean) => render(<ScheduleCard schedule={{ ...base, runs }} accountName="Personal" richHistory={richHistory} onToggle={noop} onRun={noop} onEdit={noop} onDelete={noop} onOpenThread={vi.fn()} />);

it('rich history lists the newest run first with a status badge, the error under failed runs and an Open thread button', async () => {
  show(true);
  await userEvent.click(screen.getByRole('button', { name: /Run history/ }));
  const rows = document.querySelectorAll('.sched-run-rich');
  expect(rows).toHaveLength(2);
  expect(within(rows[0] as HTMLElement).getByText('Done')).toBeTruthy();
  const failed = rows[1] as HTMLElement;
  expect(within(failed).getByText('Failed')).toBeTruthy();
  expect(within(failed).getByText('Agent exited with code 1 · Rate limit')).toBeTruthy();
  expect(within(failed).getByRole('button', { name: 'Open thread' })).toBeTruthy();
});
it('the default history keeps the plain Mac list', async () => {
  show(false);
  await userEvent.click(screen.getByRole('button', { name: /Run history/ }));
  expect(document.querySelector('.sched-run-rich')).toBeNull();
  expect(screen.getAllByText(/ · (failed|done) · Thread/)).toHaveLength(2);
});
