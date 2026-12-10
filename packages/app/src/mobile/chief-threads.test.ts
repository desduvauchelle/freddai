import { describe, expect, it } from 'vitest';
import { delegatedThreads } from './chief-threads';

const projects = [{ id: 'cmd', kind: 'commander' as const }, { id: 'mgr', kind: 'manager' as const }, { id: 'p1', kind: null }];
const th = (id: string, project: string, origin?: { kind: string; thread?: string | null }) => ({ id, project, origin: origin ?? null });
const threads = [
  th('cmd-main', 'cmd'), th('cmd-side', 'cmd'), th('mgr-main', 'mgr'),
  th('by-cmd', 'p1', { kind: 'commander', thread: 'cmd-main' }),
  th('by-mgr', 'p1', { kind: 'commander', thread: 'mgr-main' }),
  th('by-unknown', 'p1', { kind: 'commander', thread: 'gone' }),
  th('manual', 'p1'),
];

describe('delegatedThreads', () => {
  it('gives the Master Chief its own side threads and threads it delegated, never a manager\'s', () => {
    expect(delegatedThreads(threads, projects, { kind: 'commander', projectId: 'cmd' }, 'cmd-main').map(t => t.id)).toEqual(['cmd-side', 'by-cmd', 'by-unknown']);
  });
  it('gives a manager only threads started from its own conversation', () => {
    expect(delegatedThreads(threads, projects, { kind: 'manager', projectId: 'mgr' }, 'mgr-main').map(t => t.id)).toEqual(['by-mgr']);
  });
  it('never lists manager conversations or the excluded main thread', () => {
    const ids = delegatedThreads(threads, projects, { kind: 'commander', projectId: 'cmd' }, 'cmd-main').map(t => t.id);
    expect(ids).not.toContain('mgr-main'); expect(ids).not.toContain('cmd-main'); expect(ids).not.toContain('manual');
  });
});
