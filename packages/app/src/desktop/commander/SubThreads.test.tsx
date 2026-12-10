import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubThreads } from './SubThreads';
import { isCommanderThread } from '../../commanderThreads';
afterEach(cleanup);
it('identifies only the Commander project own threads, leaving delegated and user project threads visible', () => {
  expect(isCommanderThread({ project: 'cmd' }, 'cmd')).toBe(true);
  expect(isCommanderThread({ project: 'project', origin: { kind: 'commander' } }, 'cmd')).toBe(false);
  expect(isCommanderThread({ project: 'project' }, 'cmd')).toBe(false);
});
it('opens a background thread from the tools list with its project and current status', () => {
  const open = vi.fn();
  render(<SubThreads threads={[{ id: 'bg', title: 'Check the invoices', project: 'p', status: 'running', updated: 3 }]} projects={[{ id: 'p', name: 'Finance' }]} onOpenThread={open} />);
  expect(screen.getByText('Finance')).toBeTruthy(); expect(screen.getByText('Running')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Check the invoices' }));
  expect(open).toHaveBeenCalledWith('bg');
});
const mk = (id: string, status: string, updated = 1) => ({ id, title: `T-${id}`, project: 'p', status, updated });
const projs = [{ id: 'p', name: 'Finance' }];
it('compact mode shows a running count chip, stays collapsed and labels the delegation summary', () => {
  const { container } = render(<SubThreads variant="compact" threads={[mk('a', 'running', 3), mk('b', 'done', 2), mk('c', 'done', 1)]} projects={projs} onOpenThread={vi.fn()} />);
  const details = container.querySelector('details') as HTMLDetailsElement;
  const summary = details.querySelector('summary')!;
  expect(summary.getAttribute('aria-label')).toBe('Delegated threads · 1 running · 2 done');
  expect(summary.textContent).toBe('1 running');
  expect(details.open).toBe(false);
});
it('compact mode still opens threads and caps at 6 rows with a +N more note', () => {
  const open = vi.fn();
  const threads = Array.from({ length: 8 }, (_, i) => mk(String(i), 'done', i));
  const { container } = render(<SubThreads variant="compact" threads={threads} projects={projs} onOpenThread={open} />);
  expect(container.querySelectorAll('li.commander-subthread').length).toBe(6);
  expect(screen.getByText('+2 more in Tools')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'T-7', hidden: true }));
  expect(open).toHaveBeenCalledWith('7');
});
const HKEY = 'freddai.commander.hiddenSubThreads';
describe('compact hide finished', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());
  it('hides all finished threads, returns null when empty, and persists ids', () => {
    const { container } = render(<SubThreads hideEmpty variant="compact" threads={[mk('a', 'done'), mk('b', 'failed')]} projects={projs} onOpenThread={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide finished threads', hidden: true }));
    expect(container.innerHTML).toBe('');
    expect(JSON.parse(localStorage.getItem(HKEY) ?? '[]')).toEqual(expect.arrayContaining(['a', 'b']));
  });
  it('shows a previously hidden thread again once it is running', () => {
    localStorage.setItem(HKEY, JSON.stringify(['a']));
    render(<SubThreads variant="compact" threads={[mk('a', 'running')]} projects={projs} onOpenThread={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'T-a', hidden: true })).toBeTruthy();
  });
  it('per-row hide removes only that row', () => {
    render(<SubThreads variant="compact" threads={[mk('a', 'done', 2), mk('b', 'done', 1)]} projects={projs} onOpenThread={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide T-a', hidden: true }));
    expect(screen.queryByRole('button', { name: 'T-a', hidden: true })).toBeNull();
    expect(screen.getByRole('button', { name: 'T-b', hidden: true })).toBeTruthy();
  });
});
