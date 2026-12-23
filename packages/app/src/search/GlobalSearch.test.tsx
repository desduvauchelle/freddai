// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { GlobalSearch, projectMatchRank, searchResults } from './GlobalSearch';
import { commandFor } from '../desktop/shortcuts';
afterEach(cleanup);
const projects = [{ id: 'p', name: 'Café project' }, { id: 'q', name: 'Other project' }];
const threads = [{ id: 'old', project: 'p', title: 'Fix login', status: 'done', updated: 1 }, { id: 'new', project: 'q', title: 'New feature', status: 'running', updated: 9 }, { id: 'deleted', project: 'p', title: 'Deleted', status: 'deleted', updated: 10 }];
it('matches words across titles and project names, independent of accents and case', () => {
  expect(searchResults(projects, threads, 'CAFE login').map(r => r.id)).toEqual(['old']);
  expect(searchResults(projects, threads, '').map(r => r.id)).toEqual(['new', 'old', 'p', 'q']);
  expect(searchResults(projects, threads, 'missing')).toEqual([]);
});
it('reserves Command K for search and Command N for new threads', () => {
  expect(commandFor(new KeyboardEvent('keydown', { key: 'k', metaKey: true }))).toBe('global-search');
  expect(commandFor(new KeyboardEvent('keydown', { key: 'n', metaKey: true }))).toBe('new');
});
it('opens with the shortcut, navigates, selects a project and dismisses without selecting', () => {
  const select = vi.fn();
  function Harness() { const [open, setOpen] = useState(false); return <GlobalSearch open={open} onOpenChange={setOpen} projects={projects} threads={threads} onSelect={select} />; }
  render(<Harness />);
  fireEvent.keyDown(window, { key: 'k', metaKey: true });
  const input = screen.getByRole('combobox');
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: 'Café' } });
  fireEvent.keyDown(input, { key: 'Enter' }); // strong project match is selected by default
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: 'p', kind: 'project' }));
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(select).toHaveBeenCalledTimes(1);
});

it('excludes desktop archived and trashed threads with ordinary statuses', () => {
  expect(searchResults([], [{ ...threads[0], archived: true }, { ...threads[1], deleted_at: 12 }], '')).toEqual([]);
});

const ranked = [{ id: 'a', name: 'AI-JUICING-SKILLS' }, { id: 'b', name: 'Scout' }, { id: 'c', name: 'scout tools' }, { id: 'd', name: 'My Scout', dashboard_hidden: true }, { id: 'e', name: 'Unscouted stuff' }];
const rankThreads = [{ id: 't1', project: 'a', title: 'Scout notes', status: 'done', updated: 99 }];
it('ranks strong project matches above threads: exact > prefix > word-prefix', () => {
  expect(searchResults(ranked, rankThreads, 'SCOUT').map(r => r.id)).toEqual(['b', 'c', 'd', 't1', 'e']);
});
it('ignores separators when matching project names', () => {
  expect(searchResults(ranked, [], 'ai juicing')[0].id).toBe('a');
  expect(projectMatchRank('AI-JUICING-SKILLS', 'skills')).toBe(2);
  expect(projectMatchRank('AI-JUICING-SKILLS', 'ai_juic')).toBe(1);
});
it('includes hidden projects and flags them', () => {
  const r = searchResults(ranked, [], 'my scout');
  expect(r[0]).toMatchObject({ id: 'd', hidden: true });
  expect(searchResults(ranked, [], 'scout').find(x => x.id === 'b')?.hidden).toBeUndefined();
});
it('does not promote fuzzy project matches and leaves empty query unchanged', () => {
  const r = searchResults(ranked, rankThreads, 'scout').map(x => x.id);
  expect(r.indexOf('e')).toBeGreaterThan(r.indexOf('t1'));
  expect(searchResults(ranked, rankThreads, '').map(x => x.id)).toEqual(['t1', 'a', 'b', 'c', 'd', 'e']);
});

it('never searches a private thread', () => {
  const hidden = [...threads, { id: 'secret', project: 'p', title: 'Secret plan', status: 'running', updated: 99, private: true }];
  expect(searchResults(projects, hidden, 'secret')).toEqual([]);
  expect(searchResults(projects, hidden, '').map(r => r.id)).not.toContain('secret');
});
