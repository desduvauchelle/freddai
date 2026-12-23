// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThreadTranscript } from './ThreadTranscript';
import { plainFailure, toolNotices } from './toolNotices';

afterEach(cleanup);
const message = (id: string, value: object) => ({ id, role: 'tool', text: JSON.stringify(value) });
const read = { type: 'mcpToolCall', server: 'freddai', tool: 'freddai_read_thread' };
const error = message('fail', { ...read, status: 'failed', arguments: { thread: 't', offset: 371, limit: 70 },
  error: { message: 'tool call error: tool call failed for freddai/freddai_read_thread\nCaused by: Mcp error: -32602: limit is out of range' } });
const page = (offset: number, thread = 't', limit = 20, count = limit) => message(String(offset), {
  ...read, status: 'completed', arguments: { thread, offset, limit }, page: { total: 441, count },
});
const retry = [page(0, 't', 1), page(421), page(401), page(381), page(361)];
for (const masterChief of [true, false]) {
  it(`shows unresolved errors and collapses proven recovery (chief=${masterChief})`, async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const view = render(<ThreadTranscript masterChief={masterChief} messages={[error]} />);
    expect(screen.getByRole('alert').textContent).toContain('50 messages');
    expect(view.container.textContent).not.toMatch(/Mcp|-32602|freddai_read_thread/);
    view.rerender(<ThreadTranscript masterChief={masterChief} messages={[error, ...retry]} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(view.container.textContent).not.toContain('-32602');
    expect(log.mock.calls.some(c => String(c[0]).includes('"state":"recovered"'))).toBe(true);
    log.mockRestore();
    fireEvent.click(screen.getByText('Tool activity · 6 calls'));
    fireEvent.click((await screen.findByText('· Recovered')).closest('summary')!);
    await waitFor(() => expect(view.container.textContent).toContain('-32602'));
  });
  it(`keeps warnings and actions visible (chief=${masterChief})`, () => {
    const messages = [message('w', { result: { structuredContent: { fallback: true, partial: true, requires_action: true, needs_approval: true } } }), ...retry];
    render(<ThreadTranscript masterChief={masterChief} messages={messages}><button>Review</button></ThreadTranscript>);
    for (const word of ['backup', 'part', 'approval', 'action']) expect(screen.getByRole('alert').textContent).toContain(word);
    expect(screen.getByRole('button', {name:'Review'})).toBeTruthy();
  });
}
it('requires contiguous coverage in the same turn and thread', () => {
  // A later success of the same tool is only quiet, never "Recovered": no proven coverage.
  for (const last of [page(361, 'other'), page(361, 't', 19), page(0)]) {
    const notice = toolNotices([error, ...retry.slice(0, -1), last]).get('fail');
    expect(notice?.alert).toBeUndefined();
    expect(notice?.quiet).toBe(true);
    expect(notice?.recovered).toBeUndefined();
  }
  expect(toolNotices([error, { id: 'u', role: 'user', text: 'new turn' }, ...retry]).get('fail')?.alert).toBeTruthy();
  const bounded = page(371, 't', 70, 50);
  expect(toolNotices([bounded]).get('371')?.alert).toContain('part');
  expect(toolNotices([bounded, page(421)]).get('371')?.recovered).toBe(true);
});
it('only recovers a matching read-only retry without a fallback', () => {
  const base = { type: 'mcpToolCall', tool: 'search', readOnlyHint: true, arguments: { query: 'one' } };
  const bad = message('a', { ...base, status: 'failed', error: 'timed out' });
  const ok = { ...base, status: 'completed', result: { isError: false } };
  expect(toolNotices([bad, message('b', ok)]).get('a')?.recovered).toBe(true);
  for (const change of [{result:{isError:true}}, {partial:true}, {fallback:true}]) {
    expect(toolNotices([bad, message('b', {...ok, ...change})]).get('a')?.alert).toBeTruthy();
  }
  // Same tool succeeding with other arguments is not a proven retry (no "Recovered"), but it is quiet.
  const other = toolNotices([bad, message('b', {...ok, arguments:{query:'two'}})]).get('a');
  expect(other?.recovered).toBeUndefined();
  expect(other?.quiet).toBe(true);
});

it('recovers compact history with only safe classification and page boundaries', () => {
  const old = message('old', { ...read, status: 'failed', pageLimitError: true, arguments: { thread: 't', offset: 371, limit: 70 } });
  const pages = [421, 401, 381, 361].map(offset => message(String(offset), {
    ...read, status: 'completed', arguments: { thread: 't', offset, limit: 20 },
    page: { count: null, total: 441, next_offset: offset === 421 ? null : offset + 20 },
  }));
  expect(toolNotices([old, ...pages]).get('old')?.recovered).toBe(true);
});

const use = (id: string, name: string) => message(`use-${id}`, { type: 'tool_use', id, name, input: {} });
const result = (id: string, content: string, failed = false) => message(`res-${id}`, { type: 'tool_result', tool_use_id: id, content, ...(failed ? { is_error: true } : {}) });
const bashFail = [use('b1', 'Bash'), result('b1', "Exit code 128\nfatal: no upstream configured for branch 'x'", true)];
const bashOk = [use('b2', 'Bash'), result('b2', 'ok')];
const text = (id: string) => ({ id, role: 'assistant', text: 'Working on it' });
const GENERIC = 'I couldn’t complete a step. See Tool activity for details.';

it('treats a Bash failure followed by a successful Bash as quiet', () => {
  const n = toolNotices([...bashFail, ...bashOk]).get('res-b1');
  expect(n?.alert).toBeUndefined();
  expect(n?.quiet).toBe(true);
  expect(n?.failed).toBe(true);
});
it('keeps a general failure loud when the turn ended with nothing after it, quiet while running', () => {
  expect(toolNotices(bashFail, { running: false }).get('res-b1')?.alert).toBe(GENERIC);
  expect(toolNotices(bashFail).get('res-b1')?.alert).toBe(GENERIC);
  const n = toolNotices(bashFail, { running: true }).get('res-b1');
  expect(n?.alert).toBeUndefined();
  expect(n?.quiet).toBe(true);
  // Running does not hide a failure from an earlier turn.
  expect(toolNotices([...bashFail, { id: 'u', role: 'user', text: 'next' }], { running: true }).get('res-b1')?.alert).toBe(GENERIC);
});
it('treats a general failure followed by assistant text as quiet', () => {
  expect(toolNotices([...bashFail, text('a')]).get('res-b1')?.alert).toBeUndefined();
  expect(toolNotices([...bashFail, { id: 'u', role: 'user', text: 'x' }, text('a')]).get('res-b1')?.alert).toBe(GENERIC);
});
it('treats freddai_read_thread limit errors followed by a successful read as quiet', () => {
  const failed = message('rf', { ...read, status: 'failed', arguments: { thread: 't', limit: 70 }, error: 'Mcp error: -32602: limit is out of range' });
  const n = toolNotices([failed, page(0)]).get('rf');
  expect(n?.alert).toBeUndefined();
  expect(n?.quiet).toBe(true);
});
it('keeps an unrecovered freddai_* failure loud even when other tools and text follow', () => {
  const send = [use('m1', 'mcp__freddai__freddai_mail_send'), result('m1', 'SMTP rejected the message', true)];
  const n = toolNotices([...send, ...bashOk, text('a')]).get('res-m1');
  expect(n?.alert).toContain('mail send');
  expect(n?.quiet).toBeUndefined();
  expect(toolNotices([...send, ...bashOk, text('a')], { running: true }).get('res-m1')?.alert).toBeTruthy();
  const retried = [use('m2', 'mcp__freddai__freddai_mail_send'), result('m2', 'sent')];
  expect(toolNotices([...send, ...retried]).get('res-m1')?.quiet).toBe(true);
});
it('treats a user rejection as a decline, never an alert', () => {
  for (const name of ['Bash', 'mcp__freddai__freddai_mail_send']) {
    const rejected = [use('d', name), result('d', "The user doesn't want to proceed with this tool use. The tool use was rejected.", true)];
    const n = toolNotices(rejected).get('res-d');
    expect(n?.alert).toBeUndefined();
    expect(n?.declined).toBe(true);
  }
});
it('treats a nonexistent tool name followed by a successful Bash as quiet', () => {
  const miscased = [use('x', 'bash'), result('x', '<tool_use_error>Error: No such tool available: bash</tool_use_error>', true)];
  expect(toolNotices([...miscased, ...bashOk]).get('res-x')?.alert).toBeUndefined();
  expect(toolNotices([...miscased, text('a')]).get('res-x')?.quiet).toBe(true);
});
it('treats computer-use guard errors as general-purpose', () => {
  const guard = [use('c', 'mcp__freddai_computer__computer_action'), result('c', 'Missing, expired or consumed observation', true)];
  expect(toolNotices([...guard, ...bashOk]).get('res-c')?.quiet).toBe(true);
});
it('marks calls and keeps resultsOnly groups hidden when every notice is quiet', async () => {
  const quiet = [...bashFail, ...bashOk];
  const chief = render(<ThreadTranscript masterChief messages={quiet} />);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(chief.container.textContent).not.toContain('Tool activity');
  chief.unmount();
  const view = render(<ThreadTranscript messages={quiet} />);
  fireEvent.click(screen.getByText('Tool activity · 4 calls'));
  expect(await screen.findByText('· Failed, then recovered')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  view.unmount();
  const loud = render(<ThreadTranscript masterChief messages={[...bashFail, text('a')].slice(0, 2).map(m => m)} />);
  expect(screen.getByRole('alert').textContent).toBe(GENERIC);
  loud.unmount();
  const declined = render(<ThreadTranscript messages={[use('d', 'Bash'), result('d', 'The user doesn’t want to proceed with this tool use.', true)]} />);
  fireEvent.click(screen.getByText('Tool activity · 2 calls'));
  expect(await screen.findByText('· Declined')).toBeTruthy();
  declined.unmount();
  render(<ThreadTranscript messages={[use('m', 'mcp__freddai__freddai_mail_send'), result('m', 'nope', true)]} />);
  fireEvent.click(screen.getByText('Tool activity · 2 calls'));
  expect((await screen.findByText('· Failed')).getAttribute('data-tone')).toBe('failed');
});

const sendUse = (id: string, to: string) => use(id, 'mcp__freddai__freddai_mail_send').text.replace('"input":{}', `"input":{"to":"${to}"}`);
const sendCall = (id: string, to: string, out: string, bad = false) => [{ id: `use-${id}`, role: 'tool', text: sendUse(id, to) }, result(id, out, bad)];
const HTTP500 = 'composio: POST https://x/send HTTP 500: tool reported failure';
it('keeps a failed MCP send loud when a send to someone else succeeds', () => {
  const n = toolNotices([...sendCall('s1', 'a@x.com', HTTP500, true), ...sendCall('s2', 'b@x.com', 'sent'), text('a')]).get('res-s1');
  expect(n?.alert).toBeTruthy();
  expect(n?.quiet).toBeUndefined();
});
it('marks the unrecovered MCP send as Failed in the group', async () => {
  render(<ThreadTranscript messages={[...sendCall('s1', 'a@x.com', HTTP500, true), ...sendCall('s2', 'b@x.com', 'sent'), text('a')]} />);
  fireEvent.click(screen.getByText('Tool activity · 4 calls'));
  expect((await screen.findByText('· Failed')).getAttribute('data-tone')).toBe('failed');
});
it('makes an MCP failure quiet when the identical call succeeds later', () => {
  const n = toolNotices([...sendCall('s1', 'a@x.com', HTTP500, true), ...sendCall('s2', 'a@x.com', 'sent')]).get('res-s1');
  expect(n?.alert).toBeUndefined();
  expect(n?.quiet).toBe(true);
});
it('makes an MCP validation failure quiet when the same tool later succeeds with other arguments', () => {
  const failed = message('rv', { ...read, status: 'failed', arguments: { thread: 't', limit: 100 }, error: 'limit must be between 1 and 50, got 100' });
  const n = toolNotices([failed, page(0)]).get('rv');
  expect(n?.alert).toBeUndefined();
  expect(n?.quiet).toBe(true);
});
it('explains the new page-size wording in plain language', () => {
  const lim = message('l', { ...read, status: 'failed', arguments: { thread: 't', limit: 0 }, error: 'limit must be an integer between 1 and 50, got -1' });
  expect(toolNotices([lim]).get('l')?.alert).toContain('50 messages per page');
  // Our own tools' argument errors are now hidden from the chat (see the validation tests below); the wording stays plain.
  expect(plainFailure('freddai_mail_search', 'max_results must be between 1 and 50, got 0')).toContain('between 1 and 50 results');
  const oldMail = message('om', { type: 'mcpToolCall', server: 'freddai', tool: 'freddai_mail_search', status: 'failed', error: 'max_results is out of range' });
  expect(toolNotices([oldMail]).get('om')?.alert).toContain('between 1 and 50 results');
});
it('treats the new limit wording as a retryable page-size failure', () => {
  const f = message('nf', { ...read, status: 'failed', arguments: { thread: 't', offset: 371, limit: 70 }, error: 'limit must be between 1 and 50, got 70' });
  expect(toolNotices([f, ...retry]).get('nf')?.recovered).toBe(true);
});

const own = (id: string, tool: string, error: string, args: object = {}) => message(id, { type: 'mcpToolCall', server: 'freddai', tool, status: 'failed', arguments: args, error });
const ownOk = (id: string, tool: string, args: object) => message(id, { type: 'mcpToolCall', server: 'freddai', tool, status: 'completed', arguments: args, result: { content: [{ type: 'text', text: 'ok' }] } });
const REVIEW = 'mcp__freddai__freddai_review_result';
const NEW_FORMAT = 'Missing "outcome". Required: id, outcome, outcome_line. outcome is one of: accepted, not_met, needs_user. Unknown argument: verdict';

it.each([
  ['quoted missing', 'Missing "outcome"'],
  ['new multi-part format', NEW_FORMAT],
  ['several missing', 'Missing "outcome", "outcome_line". Required: id, outcome, outcome_line.'],
  ['unquoted missing', 'Missing outcome'],
  ['unquoted source_kind', 'Missing source_kind: use owner_message (with a verbatim quote), external'],
  ['unknown argument', 'Unknown argument: verdict'],
  ['invalid type', 'Invalid type for limit'],
  ['byte length', 'text must contain 1–65536 bytes'],
  ['range', 'max_results must be between 1 and 50, got 0'],
  ['allowed values', 'Invalid mode; allowed: status, full'],
])('hides our own tool argument error (%s) from the chat, with and without a retry', (_name, error) => {
  const failed = own('f', REVIEW, error, { id: 'x', verdict: 'accepted' });
  const alone = toolNotices([failed]).get('f');
  expect(alone?.alert).toBeUndefined();
  expect(alone?.quiet).toBe(true);
  expect(alone?.failed).toBe(true);
  expect(alone?.validation).toBe(true);
  expect(alone?.error).toBe(error);
  const retried = toolNotices([failed, ownOk('ok', REVIEW, { id: 'x', outcome: 'accepted' })]).get('f');
  expect(retried?.alert).toBeUndefined();
  expect(retried?.validation).toBe(true);
});
it('keeps non-validation failures from our own tools loud', () => {
  for (const error of ['Permission denied', 'connection refused', 'Missing permission to send mail', 'Missing account for this request']) {
    const n = toolNotices([own('p', REVIEW, error)]).get('p');
    expect(n?.alert).toBeTruthy();
    expect(n?.validation).toBeUndefined();
    expect(n?.quiet).toBeUndefined();
  }
});
it('keeps a Missing "x" from a non-freddai tool on the existing path', () => {
  const failed = message('o', { type: 'mcpToolCall', server: 'other', tool: 'mcp__other__do_thing', status: 'failed', arguments: {}, error: 'Missing "x"' });
  const n = toolNotices([failed]).get('o');
  expect(n?.alert).toBeTruthy();
  expect(n?.validation).toBeUndefined();
});

// 2026-12-22: Master Chief tried `accepted` on two stopped threads in one turn; the host refused both with the same sentence
// and the chat showed the same red line twice.
const REFUSAL = "Cannot accept: the thread's final status card says BLOCKED. Use needs_user and put the question in user_question.";
const reviewFail = (n: number, error = REFUSAL, todo = `todo-${n}`) => message(`review-${n}`, { type: 'mcpToolCall', server: 'freddai', tool: 'freddai_review_result', status: 'completed',
  arguments: { id: todo, outcome: 'accepted', outcome_line: 'Moved.' }, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }], structuredContent: { ok: false, error } } });
it('shows one red line for the same failure repeated in a turn and keeps every call failed in Tool activity', async () => {
  const n = toolNotices([reviewFail(1), reviewFail(2)]);
  expect(n.get('review-1')?.alert).toBe('I couldn’t complete “review result”. See Tool activity for details. This happened 2 times.');
  expect(n.get('review-1')).toMatchObject({ failed: true, repeats: 2 });
  expect(n.get('review-2')).toMatchObject({ failed: true, repeat: true });
  expect(n.get('review-2')?.alert).toBeUndefined();
  expect(n.get('review-2')?.quiet).toBeUndefined();
  expect(toolNotices([reviewFail(1), reviewFail(2), reviewFail(3)]).get('review-1')?.alert).toMatch(/This happened 3 times\.$/);

  const view = render(<ThreadTranscript masterChief messages={[reviewFail(1), reviewFail(2)]} />);
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(view.container.querySelector('.tool-activity summary')?.textContent).toBe('Tool activity · 2 calls');
  fireEvent.click(view.container.querySelector('.tool-activity summary')!);
  const details = view.container.querySelector<HTMLDetailsElement>('.tool-activity')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  await waitFor(() => expect(Array.from(view.container.querySelectorAll('.tool-call-outcome')).map(e => e.textContent)).toEqual([' · Failed', ' · Failed']));
});
it('keeps separate red lines for different errors, different tools and different turns', () => {
  const other = toolNotices([reviewFail(1), reviewFail(2, 'Cannot accept: the thread ended failed. Use not_met to send it back, or needs_user.')]);
  expect(other.get('review-1')?.alert).toBe('I couldn’t complete “review result”. See Tool activity for details.');
  expect(other.get('review-2')?.alert).toBe('I couldn’t complete “review result”. See Tool activity for details.');
  const send = message('send', { type: 'mcpToolCall', server: 'freddai', tool: 'freddai_mail_send', status: 'failed', arguments: { to: 'a' }, error: { message: REFUSAL } });
  const tools = toolNotices([reviewFail(1), send]);
  expect(tools.get('review-1')?.alert).toBeTruthy();
  expect(tools.get('send')?.alert).toBeTruthy();
  const turns = toolNotices([reviewFail(1), { id: 'u', role: 'user', text: 'again' }, reviewFail(2)]);
  expect(turns.get('review-1')?.alert).toBe(turns.get('review-2')?.alert);
  expect(turns.get('review-2')?.repeat).toBeUndefined();
});
