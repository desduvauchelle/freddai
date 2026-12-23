import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreadTranscript } from './ThreadTranscript';
import { camelKeys, parseGmailCards, parseSentDrafts } from './gmailCardData';
import { createMockGoogleHost } from '../desktop/google-mocks';
import type { DraftView, MessageReply } from './gmailCardData';
import type { Message } from '../desktop/types';

afterEach(cleanup);
const use = (id: string, name: string, input: object, mid = `m-${id}`): Message => ({ id: mid, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name, input }) });
const res = (id: string, payload: unknown, isError = false): Message => ({ id: `result-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { is_error: true } : {}) }) });

const message = (over: Partial<MessageReply> = {}): MessageReply => ({ id: 'g1', threadId: 'th1', from: 'Sam Rivera <sam@example.com>', to: 'alex@example.com', cc: 'pat@example.com', subject: 'Q3 planning', date: '2026-11-20T09:00:00Z', body: 'Hi Alex,\nCan we meet Tuesday?', truncated: false, attachments: [{ attachment_id: 'a1', filename: 'agenda.pdf', mime_type: 'application/pdf', size: 20480 }], warnings: [], ...over });
const draft = (over: Partial<DraftView> = {}): DraftView => ({ draft_id: 'd1', thread_id: 'th1', from: 'alex@example.com', to: ['sam@example.com'], cc: [], bcc: [], subject: 'Re: Q3 planning', body: 'Tuesday works.', has_html: false, attachments: [], missing: false, ...over });
const draftMessages = [use('t1', 'mcp__freddai__freddai_gmail_draft_update', { draft_id: 'd1', to: ['sam@example.com'], subject: 'Re: Q3 planning', body: 'Tuesday works.' }), res('t1', { draft_id: 'd1' })];

describe('parsing', () => {
  it('recognises the new freddai_mail_* names, and only create/update drafts', () => {
    const msgs = [
      use('r', 'mcp__freddai__freddai_mail_read', { account: 'a@x.com', message_id: 'g1' }), res('r', { ...message(), backend: 'google' }),
      use('d1', 'freddai_mail_draft', { account: 'a@x.com', to: ['s@x.com'] }), res('d1', { draft_id: 'd1' }),
      use('d2', 'freddai_mail_draft', { account: 'a@x.com', action: 'update', draft_id: 'd2' }), res('d2', { draft_id: 'd2' }),
      use('d3', 'freddai_mail_draft', { account: 'a@x.com', action: 'delete', draft_id: 'd3' }), res('d3', { ok: true }),
      use('d4', 'freddai_mail_draft', { account: 'a@x.com', action: 'list' }), res('d4', { drafts: [] }),
      use('s', 'freddai_mail_send', { account: 'a@x.com', draft_id: 'd1' }), res('s', { ok: true }),
    ];
    expect(parseGmailCards(msgs).map(s => [s.key, s.kind])).toEqual([['r', 'read'], ['d1', 'draft'], ['d2', 'draft']]);
    expect([...parseSentDrafts(msgs)]).toEqual(['d1']);
  });
  it('gates the freddai_mail_read card on the result backend', () => {
    const run = (backend: string, input: object = { account: 'a@x.com', message_id: 'g1' }) =>
      parseGmailCards([use('r', 'freddai_mail_read', input), res('r', { ...message(), backend })]).map(s => s.key);
    expect(run('google')).toEqual(['r']);
    expect(run('services', { account: 'a@x.com', thread_id: 'th1' })).toEqual(['r']);
    expect(run('apple_mail')).toEqual([]);
    expect(run('google', { account: 'a@x.com', query: 'in:inbox' })).toEqual([]);
    expect(parseGmailCards([use('r', 'freddai_mail_read', { message_id: 'g1' }), res('r', message())])).toEqual([]);
  });
  it('keeps a truncated freddai_mail_read preview unless it is Apple Mail', () => {
    const preview = (id: string, extra: object): Message => ({ id, role: 'tool', text: JSON.stringify(extra), toolTextBytes: 9000, toolTextHash: 'h' });
    const msgs = (r: object) => [preview('m-a', { type: 'tool_use', id: 'a', name: 'freddai_mail_read', input: { message_id: 'g1' } }), preview('result-a', r)];
    expect(parseGmailCards(msgs({ type: 'tool_result' })).map(s => s.key)).toEqual(['a']);
    expect(parseGmailCards(msgs({ type: 'tool_result', content: [{ type: 'text', text: '{"backend":"apple_mail"}' }] }))).toEqual([]);
  });
  it('pairs prefixed tool names and skips errors and unanswered calls', () => {
    const ok = [use('a', 'mcp__freddai__freddai_gmail_read', { message_id: 'g1' }), res('a', message()), use('b', 'freddai_gmail_read', { message_id: 'g2' }), res('b', 'boom', true), use('c', 'freddai_gmail_draft_create', {})];
    expect(parseGmailCards(ok).map(s => s.key)).toEqual(['a']);
  });
  it('pairs truncated previews through the result-{id} message id', () => {
    const preview = (id: string, extra: object): Message => ({ id, role: 'tool', text: JSON.stringify(extra), toolTextBytes: 9000, toolTextHash: 'h' });
    const specs = parseGmailCards([preview('m-a', { type: 'tool_use', id: 'a', name: 'freddai_gmail_read' }), preview('result-a', { type: 'tool_result' })]);
    expect(specs.map(s => s.key)).toEqual(['a']);
  });
  it('finds drafts sent by a later successful send call', () => {
    const msgs = [use('s', 'mcp__freddai__freddai_gmail_send', { draft_id: 'd1' }), res('s', { ok: true }), use('s2', 'freddai_gmail_send', { draft_id: 'd2' }), res('s2', 'no', true)];
    expect([...parseSentDrafts(msgs)]).toEqual(['d1']);
  });
  it('converts snake_case keys for Tauri', () => expect(camelKeys({ draft_id: 'd', account: 'a', thread_id: 't' })).toEqual({ draftId: 'd', account: 'a', threadId: 't' }));
});

describe('read card', () => {
  it('shows headers, body, attachments and loads through the host op', async () => {
    const host = createMockGoogleHost({ gmail: { messages: { g1: message() } } });
    render(<ThreadTranscript googleCommand={host.command} messages={[use('a', 'mcp__freddai__freddai_gmail_read', { message_id: 'g1', account: 'alex@example.com' }), res('a', { id: 'g1' })]} />);
    expect(await screen.findByText('Q3 planning')).toBeTruthy();
    expect(screen.getByText('Sam Rivera <sam@example.com>')).toBeTruthy();
    expect(screen.getByText('pat@example.com')).toBeTruthy();
    expect(screen.getByText(/Can we meet Tuesday/)).toBeTruthy();
    expect(screen.getByText('agenda.pdf')).toBeTruthy();
    expect(screen.getByText('20 KB')).toBeTruthy();
    expect(host.calls.find(c => c.operation === 'gmail_card_message')!.input).toMatchObject({ account: 'alex@example.com', message_id: 'g1' });
  });
  it('collapses long bodies behind Show more', async () => {
    const host = createMockGoogleHost({ gmail: { messages: { g1: message({ body: 'word '.repeat(300) }) } } });
    render(<ThreadTranscript googleCommand={host.command} messages={[use('a', 'freddai_gmail_read', { message_id: 'g1' }), res('a', {})]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy();
  });
  it('stacks a thread with the latest message expanded and earlier ones collapsed', async () => {
    const thread: MessageReply = { thread_id: 'th1', messages: [message({ id: 'g1', body: 'First message body' }), message({ id: 'g2', from: 'Alex Morgan <alex@example.com>', subject: 'Re: Q3 planning', body: 'Latest reply body' })] };
    const host = createMockGoogleHost({ gmail: { threads: { th1: thread } } });
    render(<ThreadTranscript googleCommand={host.command} messages={[use('a', 'freddai_gmail_read', { thread_id: 'th1' }), res('a', {})]} />);
    expect(await screen.findByText('Latest reply body')).toBeTruthy();
    const row = screen.getByRole('button', { name: /Sam Rivera/ });
    expect(row.textContent).toContain('First message body');
    fireEvent.click(row);
    expect(screen.getAllByText('First message body').length).toBe(1);
  });
  it('reads a truncated tool call through readToolText', async () => {
    const host = createMockGoogleHost({ gmail: { messages: { g9: message({ subject: 'Fetched' }) } } });
    const full = JSON.stringify({ type: 'tool_use', id: 'a', name: 'freddai_gmail_read', input: { message_id: 'g9' } });
    const readToolText = vi.fn(async (_m: string, offset: number) => offset === 0 ? { text: full.slice(0, 30), offset, nextOffset: 30, totalBytes: full.length, hash: 'h' } : { text: full.slice(30), offset, nextOffset: null, totalBytes: full.length, hash: 'h' });
    const msgs: Message[] = [{ id: 'm-a', role: 'tool', text: JSON.stringify({ type: 'tool_use', id: 'a', name: 'freddai_gmail_read' }), toolTextBytes: 9000, toolTextHash: 'h' }, res('a', {})];
    render(<ThreadTranscript googleCommand={host.command} readToolText={readToolText} messages={msgs} />);
    expect(await screen.findByText('Fetched')).toBeTruthy();
    expect(host.calls.find(c => c.operation === 'gmail_card_message')!.input).toMatchObject({ message_id: 'g9' });
  });
  it('is read-only from the tool result without a host command', async () => {
    render(<ThreadTranscript messages={[use('a', 'freddai_gmail_read', { message_id: 'g1' }), res('a', message())]} />);
    expect(await screen.findByText('Q3 planning')).toBeTruthy();
    expect(screen.getByText('Update Freddai on your computer to edit and send from here.')).toBeTruthy();
  });
  it('keeps raw rendering when the call failed', () => {
    const { container } = render(<ThreadTranscript messages={[use('a', 'freddai_gmail_read', { message_id: 'g1' }), res('a', 'nope', true)]} />);
    expect(container.querySelector('.gmail-card')).toBeNull();
  });
});

describe('draft card', () => {
  const setup = (opts: Parameters<typeof createMockGoogleHost>[0] = {}, messages = draftMessages) => {
    const host = createMockGoogleHost({ gmail: { drafts: { d1: draft() } }, ...opts });
    render(<ThreadTranscript googleCommand={host.command} messages={messages} />);
    return host;
  };
  const op = (host: ReturnType<typeof createMockGoogleHost>, name: string) => host.calls.filter(c => c.operation === name);

  it('saves edited fields', async () => {
    const host = setup();
    const to = await screen.findByLabelText('To') as HTMLInputElement;
    const save = screen.getByRole('button', { name: 'Save to Gmail' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(to, { target: { value: 'sam@example.com, kim@example.com' } });
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'New subject' } });
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'New body' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText('Saved to Gmail')).toBeTruthy();
    expect(op(host, 'gmail_card_draft_save')[0].input).toEqual({ account: 'alex@example.com', draft_id: 'd1', to: ['sam@example.com', 'kim@example.com'], cc: [], bcc: [], subject: 'New subject', body: 'New body' });
    expect((screen.getByRole('button', { name: 'Save to Gmail' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('send saves dirty edits first, then sends and goes read-only', async () => {
    const host = setup();
    fireEvent.change(await screen.findByLabelText('Body'), { target: { value: 'Edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText(/Sent to/);
    expect(host.calls.map(c => c.operation).filter(o => o.startsWith('gmail_card_draft'))).toEqual(['gmail_card_draft_get', 'gmail_card_draft_save', 'gmail_card_draft_send']);
    expect((screen.getByLabelText('Body') as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });
  it('send without edits skips the save', async () => {
    const host = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    await screen.findByText(/Sent to sam@example.com/);
    expect(op(host, 'gmail_card_draft_save')).toHaveLength(0);
  });
  it('shows the exact error and re-enables the buttons', async () => {
    setup({ fail: { gmail_card_draft_send: 'Gmail returned 403: Daily limit exceeded' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Gmail returned 403: Daily limit exceeded');
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('shows a save failure and stops before sending', async () => {
    const host = setup({ fail: { gmail_card_draft_save: 'Gmail returned 500: backend error' } });
    fireEvent.change(await screen.findByLabelText('Subject'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Gmail returned 500: backend error');
    expect(op(host, 'gmail_card_draft_send')).toHaveLength(0);
  });
  it('shows the missing state read-only', async () => {
    setup({ gmail: { drafts: {} } });
    expect(await screen.findByText(/no longer in Gmail/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });
  it('shows sent without a fetch when a later tool call sent the draft', async () => {
    const host = setup({}, [...draftMessages, use('s', 'mcp__freddai__freddai_gmail_send', { draft_id: 'd1' }), res('s', { ok: true })]);
    expect(await screen.findByText(/Sent to sam@example.com/)).toBeTruthy();
    expect(host.calls.filter(c => c.operation.startsWith('gmail_card_draft'))).toHaveLength(0);
  });
  it('locks the body for formatted drafts but keeps subject editable', async () => {
    setup({ gmail: { drafts: { d1: draft({ has_html: true }) } } });
    expect(await screen.findByText(/This draft has formatting/)).toBeTruthy();
    expect((screen.getByLabelText('Body') as HTMLTextAreaElement).readOnly).toBe(true);
    expect((screen.getByLabelText('Subject') as HTMLInputElement).readOnly).toBe(false);
  });
  it('hides Bcc behind a toggle unless it has values', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Bcc' }));
    expect(screen.getByLabelText('Bcc')).toBeTruthy();
  });
  it('creates a draft card from the create result draft_id', async () => {
    const msgs = [use('t1', 'freddai_gmail_draft_create', { to: ['sam@example.com'], subject: 'S', body: 'B' }), res('t1', { draft_id: 'd1', message_id: 'm', thread_id: 't' })];
    const host = setup({}, msgs);
    await screen.findByLabelText('To');
    expect(op(host, 'gmail_card_draft_get')[0].input).toMatchObject({ draft_id: 'd1' });
  });
  it('renders read-only from the call input without a host command', async () => {
    render(<ThreadTranscript messages={draftMessages} />);
    expect(await screen.findByText('Update Freddai on your computer to edit and send from here.')).toBeTruthy();
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('Re: Q3 planning');
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });
  it('read-only note when the host lacks gmail_cards support', async () => {
    const host = setup({ gmail: { supported: false, drafts: { d1: draft() } } });
    expect(await screen.findByText(/Update Freddai on your computer/)).toBeTruthy();
    expect(op(host, 'gmail_card_draft_get')).toHaveLength(0);
    expect(within(document.body).queryByRole('button', { name: 'Send' })).toBeNull();
  });
  it('renders a services draft from the tool input, read-only, without Save/Send or a host fetch', async () => {
    const msgs = [
      use('t1', 'mcp__freddai__freddai_mail_draft', { action: 'create', account: 'denis@x.com', to: ['a@b.com'], cc: ['c@d.com'], subject: 'Hello', body: 'Body text', attachments: ['/tmp/dir/report.pdf'] }),
      res('t1', { account: 'denis@x.com', connected_account_id: 'ca_1', draft_id: 'r1', sent: false }),
    ];
    const host = setup({}, msgs);
    expect((await screen.findByLabelText('Subject') as HTMLInputElement).value).toBe('Hello');
    expect((screen.getByLabelText('To') as HTMLInputElement).value).toBe('a@b.com');
    expect((screen.getByLabelText('Cc') as HTMLInputElement).value).toBe('c@d.com');
    expect((screen.getByLabelText('Body') as HTMLTextAreaElement).value).toBe('Body text');
    expect(screen.getByText(/Saved as a draft in Gmail/)).toBeTruthy();
    expect(screen.getByText('report.pdf')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save to Gmail' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(op(host, 'gmail_card_draft_get')).toHaveLength(0);
  });
  it('falls back to the tool input with the error and no Save/Send when draft_get fails', async () => {
    setup({ fail: { gmail_card_draft_get: 'Google account x is not connected.' } });
    expect((await screen.findByRole('alert')).textContent).toContain('is not connected');
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('Re: Q3 planning');
    expect((screen.getByLabelText('Body') as HTMLTextAreaElement).value).toBe('Tuesday works.');
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save to Gmail' })).toBeNull();
  });
});
