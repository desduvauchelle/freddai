import { expect, it, vi } from 'vitest';
import { changedFields, companionThreadFaded, createChangeSender, createModeSender, fieldFingerprint, createThreadEventHandlers, createThreadActionHandler, nativeRunState, nativeThread } from './native-threads';
import type { CompanionThread } from './companion';

const thread = (id: string, project: string, status: string, updated: number, extra: Partial<CompanionThread> = {}): CompanionThread =>
  ({ id, project, title: `Thread ${id}`, status, updated, messages: [], canReply: true, queued: 0, error: null, ...extra });

it('only sends when the serialized model changes, and retries after a failed send', async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const sender = createChangeSender<{ n: number }>(send);
  expect(await sender({ n: 1 })).toBe(true);
  expect(await sender({ n: 1 })).toBe(false);
  expect(await sender({ n: 2 })).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  send.mockRejectedValueOnce(new Error('ipc down'));
  await expect(sender({ n: 3 })).rejects.toThrow('ipc down');
  expect(await sender({ n: 3 })).toBe(true);
  expect(send).toHaveBeenCalledTimes(4);
});

it('maps the remaining native thread events (push / Master Chief tab selection, new thread) onto state changes', () => {
  const actions = { selectThread: vi.fn(), newThread: vi.fn() };
  const h = createThreadEventHandlers(actions);
  h.selectThread({ id: 't1' }); h.selectThread({}); h.selectThread({ id: '' }); h.selectThread({ id: 'commander:open' });
  expect(actions.selectThread.mock.calls).toEqual([['t1'], ['commander:open']]);
  h.newThread({ project: 'a' }); h.newThread({});
  expect(actions.newThread.mock.calls).toEqual([['a'], ['']]);
});

it('routes native thread actions to the matching handlers and ignores unknown ones', () => {
  const handlers = { stop: vi.fn(), archive: vi.fn(), delete: vi.fn(), review: vi.fn() };
  const route = createThreadActionHandler(handlers);
  for (const action of ['stop', 'archive', 'delete', 'review']) route({ action });
  route({ action: 'nope' }); route({}); route(undefined as never);
  expect(handlers.stop).toHaveBeenCalledOnce();
  expect(handlers.archive).toHaveBeenCalledOnce();
  expect(handlers.delete).toHaveBeenCalledOnce();
  expect(handlers.review).toHaveBeenCalledOnce();
});

it('derives the run state word', () => {
  expect(nativeRunState(undefined)).toBe('');
  expect(nativeRunState({ status: 'running' })).toBe('running');
  expect(nativeRunState({ status: 'running', pending: {} })).toBe('waiting');
  expect(nativeRunState({ status: 'failed', pending: {} })).toBe('failed');
  expect(nativeRunState({ status: 'done' })).toBe('');
});


it('fades only completed read threads without pending or queued work', () => {
  const threads = [
    thread('read', 'a', 'done', 10),
    thread('unread', 'a', 'done', 11),
    thread('pending', 'a', 'done', 10, { pending: { id: 1 } as never }),
    thread('queued', 'a', 'done', 10, { queued: 1 }),
    ...['running', 'starting', 'waiting', 'failed', 'interrupted'].map(status => thread(status, 'a', status, 10)),
  ];
  const read = Object.fromEntries(threads.map(t => [t.id, 10]));
  expect(companionThreadFaded(threads[0], read)).toBe(true);
  expect(threads.slice(1).every(t => companionThreadFaded(t, read) === false)).toBe(true);
});

it('reports each push against the previous push in send order, even when the bridge resolves them out of order', async () => {
  const resolvers: Array<() => void> = [];
  const send = vi.fn(() => new Promise<void>(resolve => { resolvers.push(resolve); }));
  const traced: string[] = [];
  let previous: Record<string, string> = {};
  const sender = createChangeSender<{ height: number; name: string }>(send, model => { const next = fieldFingerprint(model); traced.push(changedFields(previous, next)); previous = next; });
  // Three pushes in flight at once (launch: restored height, measured height, settled height back at the first value).
  const pushes = [sender({ height: 240, name: 'a' }), sender({ height: 300, name: 'a' }), sender({ height: 240, name: 'a' })];
  expect(traced).toEqual(['height,name', 'height', 'height']);
  resolvers[2](); resolvers[0](); resolvers[1]();
  expect(await Promise.all(pushes)).toEqual([true, true, true]);
  // A genuinely identical value is still deduped and never reported.
  expect(await sender({ height: 240, name: 'a' })).toBe(false);
  expect(traced).toHaveLength(3);
});

it('set_mode sender: skips identical payloads, sends changed ones, and re-sends after a rejected send', async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const trace = vi.fn();
  const sender = createModeSender<{ mode: string; title: string }>(send, trace);
  expect(await sender({ mode: 'dashboard', title: 'A' })).toBe(true);
  expect(await sender({ mode: 'dashboard', title: 'A' })).toBe(false);
  expect(await sender({ mode: 'dashboard', title: 'A' })).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await sender({ mode: 'dashboard', title: 'B' })).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(trace.mock.calls.map(c => c[0])).toEqual(['mode.send n=1 skipped=0 changed=mode,title', 'mode.send n=2 skipped=2 changed=title']);
  send.mockRejectedValueOnce(new Error('ipc down'));
  await expect(sender({ mode: 'dashboard', title: 'C' })).rejects.toThrow('ipc down');
  expect(await sender({ mode: 'dashboard', title: 'C' })).toBe(true);
  expect(await sender({ mode: 'dashboard', title: 'C' }, { force: true })).toBe(true);
  sender.reset();
  expect(await sender({ mode: 'dashboard', title: 'C' })).toBe(true);
  expect(send).toHaveBeenCalledTimes(6);
});

it('nativeThread never carries a statusLine key', () => {
  expect('statusLine' in nativeThread(thread('a', 'p', 'running', 5), {})).toBe(false);
  expect(JSON.stringify(nativeThread(thread('b', 'p', 'failed', 5), {}))).not.toContain('statusLine');
});
