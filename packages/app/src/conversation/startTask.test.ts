import { describe, expect, it } from 'vitest';
import { parseStartedTasks, recoveredStarts } from './startTask';

const msg = (id: string, value: unknown) => ({ id, role: 'tool', text: JSON.stringify(value, null, 2) });
const mcp = (payload: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload });
const use = (id: string, name = 'mcp__freddai__freddai_start_task') => msg(id, { type: 'tool_use', id, name, input: {} });

describe('parseStartedTasks', () => {
  it('pairs a Claude tool_use with its tool_result by id', () => {
    const result = msg('result-t1', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: JSON.stringify({ thread: 'abc' }) }] });
    expect(parseStartedTasks([use('t1'), result])).toEqual([{ key: 't1', threadId: 'abc', title: undefined }]);
  });
  it('reads a string tool_result content and structuredContent', () => {
    const result = msg('result-t1', { type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ thread: 'abc', title: 'Fix login' }) });
    expect(parseStartedTasks([use('t1'), result])[0]).toMatchObject({ threadId: 'abc', title: 'Fix login' });
  });
  it('reads a Codex mcpToolCall', () => {
    const call = msg('c1', { type: 'mcpToolCall', server: 'freddai', tool: 'freddai_start_task', arguments: {}, status: 'completed', result: mcp({ thread: 'xyz' }) });
    expect(parseStartedTasks([call])).toMatchObject([{ threadId: 'xyz' }]);
  });
  it('reads an ACP tool_call_update', () => {
    const update = msg('a1', { sessionUpdate: 'tool_call_update', toolCallId: 'k1', title: 'freddai: freddai_start_task', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ thread: 'acp1' }) } }] });
    expect(parseStartedTasks([update])).toMatchObject([{ threadId: 'acp1' }]);
  });
  it('reports a held start without a thread', () => {
    const result = msg('result-t1', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: JSON.stringify({ ok: true, held: true, proposal_id: 'p', message: 'held' }) }] });
    expect(parseStartedTasks([use('t1'), result])).toEqual([{ key: 't1', held: true }]);
  });
  it('reports errors', () => {
    const result = msg('result-t1', { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'No such project' }) }] });
    expect(parseStartedTasks([use('t1'), result])).toEqual([{ key: 't1', error: 'No such project' }]);
    const plain = msg('result-t2', { type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'boom' });
    expect(parseStartedTasks([use('t2'), plain])).toEqual([{ key: 't2', error: 'boom' }]);
  });
  it('ignores calls with no result, other tools, elided and plain text records', () => {
    const other = msg('o', { type: 'tool_use', id: 'o', name: 'Bash', input: {} });
    const elided = { ...msg('e', { type: 'mcpToolCall', tool: 'freddai_start_task' }), toolTextBytes: 9000 };
    expect(parseStartedTasks([use('t1'), other, elided, { id: 'p', role: 'tool', text: 'ls -la' }])).toEqual([]);
  });
});

describe('recoveredStarts: one card per launch', () => {
  const REFUSED = 'Not started: no allowed agent has a recent usage reading above its reserve';
  const call = (id: string, input: Record<string, unknown>, payload: unknown, isError = false) => [
    msg(id, { type: 'tool_use', id, name: 'mcp__freddai__freddai_start_task', input }),
    msg(`r-${id}`, { type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text: JSON.stringify(payload) }] }),
  ];
  const say = (id: string) => ({ id, role: 'assistant', text: 'Trying again.' });
  const prompt = 'Fix history scrolling in the thread view';

  it('folds the refused try and the request-id conflict into the launch that started (08:13 Dec 24)', () => {
    const messages = [
      ...call('a', { project: 'freddai', prompt, request_id: 'history-scroll' }, { ok: false, error: REFUSED }, true),
      say('s1'),
      ...call('b', { project: 'freddai', prompt, request_id: 'history-scroll', account: 'lc' }, { ok: false, error: 'request_id was already used with different arguments' }, true),
      say('s2'),
      ...call('c', { project: 'freddai', prompt: `${prompt}\n`, request_id: 'history-scroll-2', account: 'lc' }, { thread: 'ce5ad4bf', project: 'freddai' }),
    ];
    const found = recoveredStarts(messages);
    expect([...found.superseded]).toEqual(['a', 'b']);
    expect(found.attempts.get('c')?.map(t => [t.key, t.error])).toEqual([['a', REFUSED], ['b', 'request_id was already used with different arguments']]);
  });
  it('keeps a failed launch of a different task, and a failure nothing made good', () => {
    const messages = [
      ...call('a', { project: 'freddai', prompt: 'Rebuild the docs site' }, { ok: false, error: REFUSED }, true),
      ...call('b', { project: 'freddai', prompt }, { thread: 't1' }),
      ...call('c', { project: 'web', prompt }, { ok: false, error: REFUSED }, true),
      ...call('d', { project: 'freddai', prompt, request_id: 'again' }, { ok: false, error: REFUSED }, true),
    ];
    const found = recoveredStarts(messages);
    expect(found.superseded.size).toBe(0);
    expect(found.attempts.size).toBe(0);
  });
  it('joins a duplicate refused after the start to that start, by request id only', () => {
    const messages = [
      ...call('a', { project: 'freddai', prompt, request_id: 'one' }, { thread: 't1' }),
      ...call('b', { project: 'freddai', prompt, request_id: 'one' }, { ok: false, error: 'request_id is already running' }, true),
    ];
    expect([...recoveredStarts(messages).superseded]).toEqual(['b']);
  });
  it('never folds a held launch or a start into another', () => {
    const messages = [
      ...call('a', { project: 'freddai', prompt }, { held: true }),
      ...call('b', { project: 'freddai', prompt }, { thread: 't1' }),
      ...call('c', { project: 'freddai', prompt }, { thread: 't2' }),
    ];
    expect(recoveredStarts(messages).superseded.size).toBe(0);
  });
  it('reads Codex calls, whose arguments and result share one message', () => {
    const codex = (id: string, args: unknown, extra: Record<string, unknown>) => msg(id, { type: 'mcpToolCall', server: 'freddai', tool: 'freddai_start_task', arguments: args, ...extra });
    const messages = [
      codex('a', { prompt, request_id: 'x' }, { status: 'failed', error: { message: REFUSED } }),
      codex('b', { prompt, request_id: 'y' }, { status: 'completed', result: mcp({ thread: 't1' }) }),
    ];
    expect([...recoveredStarts(messages).superseded]).toEqual(['a']);
  });
});
