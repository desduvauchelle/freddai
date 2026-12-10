// Offline fixture for the Gmail email cards inside the real ThreadTranscript.
// ?view=read|thread|draft|error|sent|missing &theme=dark &density=compact
import { createRoot } from 'react-dom/client';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { createMockGoogleHost } from '../../src/desktop/google-mocks';
import type { DraftView, MessageReply } from '../../src/conversation/gmailCardData';
import type { Message } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';

const use = (id: string, name: string, input: object): Message => ({ id: `m-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name, input }, null, 2) });
const res = (id: string, payload: unknown): Message => ({ id: `result-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(payload) }] }, null, 2) });
const say = (id: string, role: Message['role'], text: string): Message => ({ id, role, text });

const body = `Hi Alex,\n\nThanks for sending over the Q3 roadmap. A few thoughts before Tuesday:\n\n1. The onboarding milestone looks tight given the design review is still open.\n2. Can we pull the analytics dashboard forward? Finance asked for it twice this month.\n3. I attached the revised budget so you can compare line by line.\n\nThe vendor contract renewal also lands in the same week, so it may be worth protecting an hour on Wednesday to go through the terms together. I have flagged the two clauses that changed since last year and left comments in the margin.\n\nLet me know what works for you and I will send an invite.\n\nBest,\nSam`;
const message = (over: Partial<MessageReply> = {}): MessageReply => ({ id: 'g1', threadId: 'th1', from: 'Sam Rivera <sam@northwind.example>', to: 'Alex Morgan <alex@example.com>', cc: 'Pat Lee <pat@northwind.example>, finance@northwind.example', subject: 'Q3 roadmap: a few thoughts before Tuesday', date: '2026-11-20T09:12:00Z', body, truncated: false, attachments: [{ attachment_id: 'a1', filename: 'Q3-budget-revised-v2.xlsx', mime_type: 'application/vnd.ms-excel', size: 84213 }, { attachment_id: 'a2', filename: 'roadmap.pdf', mime_type: 'application/pdf', size: 2411000 }], warnings: [], ...over });
const thread: MessageReply = { thread_id: 'th1', messages: [
  message({ id: 'g1', body: 'Hi Alex, sharing the first draft of the Q3 roadmap for your review. Happy to walk through it whenever suits.', attachments: [], date: '2026-11-18T15:40:00Z', subject: 'Q3 roadmap' }),
  message({ id: 'g2', from: 'Alex Morgan <alex@example.com>', to: 'Sam Rivera <sam@northwind.example>', cc: '', body: 'Thanks Sam, reading now. Can we do Tuesday at 10?', attachments: [], date: '2026-11-19T08:02:00Z', subject: 'Re: Q3 roadmap' }),
  message({ id: 'g3', subject: 'Re: Q3 roadmap', body: 'Tuesday at 10 works.\n\nI also attached the revised budget, please have a look before we meet.', date: '2026-11-20T09:12:00Z' }),
] };
const draft = (over: Partial<DraftView> = {}): DraftView => ({ draft_id: 'd1', thread_id: 'th1', from: 'alex@example.com', to: ['Sam Rivera <sam@northwind.example>'], cc: ['pat@northwind.example'], bcc: [], subject: 'Re: Q3 roadmap: a few thoughts before Tuesday', body: 'Hi Sam,\n\nTuesday at 10 works for me. I will pull the analytics dashboard forward and book an hour on Wednesday for the vendor contract.\n\nThanks for flagging the two clauses. I will read them tonight.\n\nBest,\nAlex', has_html: false, attachments: [{ filename: 'Q3-budget-revised-v2.xlsx', mime_type: 'application/vnd.ms-excel', size: 84213 }], missing: false, ...over });

const view = q.get('view') ?? 'read';
const draftCall = [use('t2', 'mcp__freddai__freddai_gmail_draft_create', { to: ['sam@northwind.example'], subject: 'Re: Q3 roadmap', body: 'x' }), res('t2', { draft_id: 'd1', message_id: 'm', thread_id: 'th1' })];
const intro = [say('u1', 'user', view === 'read' || view === 'thread' ? 'What did Sam say about the roadmap?' : 'Reply to Sam and say Tuesday works.')];
const messages: Message[] = view === 'read' ? [...intro, use('t1', 'mcp__freddai__freddai_gmail_read', { message_id: 'g1' }), res('t1', {}), say('a1', 'assistant', 'Sam raised three points on the roadmap and attached the revised budget.')]
  : view === 'thread' ? [...intro, use('t1', 'mcp__freddai__freddai_gmail_read', { thread_id: 'th1' }), res('t1', {}), say('a1', 'assistant', 'The thread has three messages; Sam’s latest asks to meet Tuesday.')]
  : [...intro, ...draftCall, ...(view === 'sent' ? [use('s', 'mcp__freddai__freddai_gmail_send', { draft_id: 'd1' }), res('s', { ok: true })] : []), say('a1', 'assistant', view === 'sent' ? 'Sent.' : 'I drafted a reply. Review it below and send when ready.')];
const host = createMockGoogleHost({
  gmail: { messages: { g1: message() }, threads: { th1: thread }, drafts: view === 'missing' ? {} : { d1: draft(view === 'html' ? { has_html: true } : {}) } },
  fail: view === 'error' ? { gmail_card_draft_send: 'Gmail returned 403: Request had insufficient authentication scopes. Reconnect this account in Connected accounts.' } : undefined,
});
// Pre-click Send for the error view so the failure is on screen.
if (view === 'error') setTimeout(function click() { const b = [...document.querySelectorAll('button')].find(x => x.textContent === 'Send'); if (b) (b as HTMLButtonElement).click(); else setTimeout(click, 100); }, 300);
const compact = q.get('density') === 'compact';
createRoot(document.getElementById('root')!).render(<div style={{ minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif', padding: compact ? 16 : 24 }}>
  <div style={{ maxWidth: compact ? undefined : 760, margin: '0 auto' }}><ThreadTranscript googleCommand={host.command} messages={messages} density={compact ? 'compact' : 'comfortable'} /></div>
</div>);
