// @vitest-environment jsdom
import { render, fireEvent, screen, cleanup, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ProjectSheet } from './ProjectSheet';
import type { Session } from './types';

it('shows pins once, pending deliveries and queued work before recent completed threads', () => {
  const sessions = [
    { id: 'recent', title: 'Recent', status: 'done', updated: 100 },
    { id: 'pin', title: 'Pin', status: 'running', updated: 1, pinned: true },
    { id: 'queued', title: 'Queued', status: 'done', updated: 2 },
  ] as Session[];
  render(<ProjectSheet project={{ name: 'Test', color: '#567' }} sessions={[...sessions, sessions[1]]}
    pending={[{ id: 'pending', title: 'Sending', status: 'sending' }]} queuedThreadIds={new Set(['queued'])}
    read={{ recent: 100, queued: 2 }} now={200} threadId={null} onSelectThread={() => {}} onBack={() => {}}
    onClose={() => {}} renderThread={() => null} />);
  const rows = [...document.querySelectorAll('.project-sheet-list li')].map(el => el.textContent);
  expect(rows).toHaveLength(4);
  expect(rows[0]).toBe('Pin');
  expect(rows[1]).toContain('Sending');
  expect(rows.slice(2)).toEqual(['Queued', 'Recent']);
});


it('pages summaries in bounded groups of 50 without mounting conversations', () => {
  cleanup();
  const sessions = Array.from({ length: 125 }, (_, i) => ({ id: `t${i}`, title: `Thread ${i}`, status: 'done', updated: i })) as Session[];
  const renderThread = vi.fn(() => null);
  render(<ProjectSheet project={{ name: 'Test', color: '#567' }} sessions={sessions}
    read={{}} now={200} threadId={null} onSelectThread={() => {}} onBack={() => {}}
    onClose={() => {}} renderThread={renderThread} />);
  const rows = () => document.querySelectorAll('.project-sheet-list li');
  expect(rows()).toHaveLength(50);
  fireEvent.click(screen.getByRole('button', { name: 'Show more (75)' }));
  expect(rows()).toHaveLength(100);
  fireEvent.click(screen.getByRole('button', { name: 'Show more (25)' }));
  expect(rows()).toHaveLength(125);
  expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
  expect(rows()).toHaveLength(50);
  expect(renderThread).not.toHaveBeenCalled();
});

it('pins and unpins from a row without opening the thread, and shows no hover tooltip', () => {
  cleanup();
  const sessions = [{ id: 'a', title: 'Alpha', status: 'done', updated: 2, pinned: true }, { id: 'b', title: 'Beta', status: 'done', updated: 1 }] as Session[];
  const onTogglePin = vi.fn(), onSelectThread = vi.fn();
  render(<ProjectSheet project={{ name: 'Test', color: '#567' }} sessions={sessions} read={{ a: 2, b: 1 }} now={200} threadId={null}
    onSelectThread={onSelectThread} onTogglePin={onTogglePin} onBack={() => {}} onClose={() => {}} renderThread={() => null} />);
  const rows = [...document.querySelectorAll('.project-sheet-list li')];
  expect(rows.map(r => r.querySelector('button.project-sheet-row')?.getAttribute('title'))).toEqual([null, null]);
  fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: 'Unpin thread' }));
  fireEvent.click(within(rows[1] as HTMLElement).getByRole('button', { name: 'Pin thread' }));
  expect(onTogglePin.mock.calls).toEqual([['a', false], ['b', true]]);
  expect(onSelectThread).not.toHaveBeenCalled();
  expect(within(rows[1] as HTMLElement).queryByRole('img', { name: 'Completed' })).toBeNull();
  expect(rows[1]!.querySelector('.state-dot.state-Done')?.getAttribute('aria-hidden')).toBe('true');
});
