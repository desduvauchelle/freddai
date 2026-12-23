import { expect, it } from 'vitest';
import { selectThreads, type CompanionSnapshot } from './companion';
import { attentionCount, threadIsLive } from '../desktop/types';

const thread = (id: string, status: string, updated = 10) => ({ id, project: 'p', title: id, status, updated, messages: [], canReply: false, queued: 0, error: null });
const snapshot = { projects: [{ id: 'p', name: 'P', color: '', canStart: false }], threads: [thread('unread', 'done'), thread('read', 'done'), thread('wait', 'waiting'), thread('bad', 'failed')] } as unknown as CompanionSnapshot;
const read = { read: 10 };
const ids = (filter: Parameters<typeof selectThreads>[3]) => selectThreads(snapshot, '', '', filter, 'recent', read).map(t => t.id).sort();

it('an unread done thread is not in Needs attention and is in Unread', () => {
  expect(ids('attention')).toEqual(['bad', 'wait']);
  expect(ids('unread')).toEqual(['unread']);
  expect(ids('done')).toEqual(['read']);
});

it('ignores a stale ignoreUnread flag from an older Mac', () => {
  const stale = { ...snapshot, threadList: { ignoreUnread: true } } as CompanionSnapshot;
  expect(selectThreads(stale, '', '', 'unread', 'recent', read).map(t => t.id)).toEqual(['unread']);
});

it('an unread done thread is not live and not counted as needing attention', () => {
  const t = thread('unread', 'done');
  expect(threadIsLive(t, {}, '')).toBe(false);
  expect(attentionCount([t], {})).toBe(0);
});
