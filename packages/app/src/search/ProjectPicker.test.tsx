// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { ProjectPicker, fuzzyProjects } from './ProjectPicker';
afterEach(cleanup);
const projects = [
  { id: 'a', name: 'Alpha freddai', path: '/code/alpha' },
  { id: 'b', name: 'Freddai', path: '/code/freddai' },
  { id: 'c', name: 'My freddai notes', path: '/code/notes' },
  { id: 'd', name: 'Café', path: '/code/cafe' },
  { id: 'e', name: 'Zed', path: '/code/freddai-zed' },
];
const threads = [{ project: 'a', updated: 5 }, { project: 'b', updated: 1 }, { project: 'c', updated: 9 }, { project: 'd', updated: 3 }];
it('ranks prefix over substring over subsequence over path-only', () => {
  expect(fuzzyProjects(projects, threads, 'fredd').map(p => p.id)).toEqual(['b', 'c', 'a', 'e']);
  expect(fuzzyProjects([{ id: 'x', name: 'freddai' }, { id: 'y', name: 'other' }], [], 'frd').map(p => p.id)).toEqual(['x']);
  expect(fuzzyProjects([{ id: 'sub', name: 'my freddai' }, { id: 'seq', name: 'f r e d d a i x' }, { id: 'pre', name: 'freddai' }], [], 'fredd').map(p => p.id)).toEqual(['pre', 'sub', 'seq']);
});
it('ignores accents and case', () => {
  expect(fuzzyProjects(projects, threads, 'CAFE').map(p => p.id)).toEqual(['d']);
  expect(fuzzyProjects([{ id: 'x', name: 'cafe' }], [], 'Café').map(p => p.id)).toEqual(['x']);
});
it('orders an empty query by recent activity then name, and returns [] for no match', () => {
  expect(fuzzyProjects(projects, threads, '').map(p => p.id)).toEqual(['c', 'a', 'd', 'b', 'e']);
  expect(fuzzyProjects(projects, threads, 'qqqq')).toEqual([]);
});
it('opens, filters, selects with ArrowDown + Enter and closes', () => {
  const select = vi.fn();
  function Harness() { const [open, setOpen] = useState(true); return <ProjectPicker open={open} onOpenChange={setOpen} projects={projects} threads={threads} value="b" onSelect={select} />; }
  render(<Harness />);
  const input = screen.getByRole('combobox');
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: 'fredd' } });
  expect(screen.getAllByRole('option').map(o => o.textContent)).toHaveLength(4);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(select).toHaveBeenCalledWith('c');
  expect(screen.queryByRole('dialog')).toBeNull();
});
