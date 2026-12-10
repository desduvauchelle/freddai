// Offline full-workspace fixture for the Master Chief page + top bar. ?appearance=dark|light
// snapshot_since mirrors the real host's scope: only threads in `openThreads` carry messages.
import { createRoot } from 'react-dom/client';
import { empty, type Database } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
import type { ProactiveReview } from '../../src/conversation/ProactiveReviewCards';
const review = (window as Window & { reviewFixture?: ProactiveReview }).reviewFixture;
const q = new URLSearchParams(location.search);
localStorage.setItem('freddai.theme', q.get('theme') ?? 'freddai');
const now = Date.now();
const msg = (id: string, role: string, text: string) => ({ id, role, text });
const thread = (id: string, project: string, title: string, status: string, ago: number, messages: ReturnType<typeof msg>[]) => ({
  id, project, account: 'fixture-agent', title, status, updated: now - ago, provider_id: 'offline', pending: null, error: null, messages,
  summary: { message_count: messages.length, user_message_count: messages.filter(m => m.role === 'user').length, first_user_text: messages[0]?.text ?? null, last_assistant_text: messages.filter(m => m.role === 'assistant').at(-1)?.text ?? null, last_message_at: now - ago },
});
// ?long=1 swaps in ~40 multi-line messages so text scrolls under the header.
const longMessages = Array.from({ length: 40 }, (_, i) => msg(`L${i}`, i % 2 === 0 ? 'user' : 'assistant', i % 2 === 0
  ? `Question ${i / 2 + 1}: can you check the status of the deploy and tell me what is blocking it?\nAlso list anything that needs my approval.`
  : `Answer ${(i + 1) / 2}: the relay deploy is waiting on a staging credential.\nTwo approvals are pending and one thread failed with ECONNREFUSED.\nI can retry the deploy or open the thread so you can read the logs first.`));
const all = [
  thread('mc-thread', 'mc', 'Master Chief', 'done', 30000, q.get('long') === '1' ? longMessages : [
    msg('c1', 'user', 'What needs my attention today?'),
    msg('c2', 'assistant', 'Seven things are waiting on you: two approvals for sending emails, a failed deploy of the relay, and four to-dos marked "needs review". Five threads finished today.'),
    msg('c3', 'user', 'Start with the failed deploy.'),
    msg('c4', 'assistant', 'The relay deploy failed with ECONNREFUSED against the staging host. I can retry it, or open the thread so you can look at the logs first.'),
  ]),
  thread('s1', 'p1', 'Fix the login redirect bug', 'done', 60000, [msg('m1', 'user', 'The login page redirects in a loop after sign-in.\nPlease also add a test.'), msg('m2', 'assistant', '## Fixed\n\nThe redirect guard read a **stale cookie**. Changes:\n\n- Read the cookie fresh in `guard.ts`\n- Added a regression test\n- All **14 tests** pass\n\n```ts\nconst token = readCookie(\"session\");\n```')]),
  thread('s2', 'p1', 'Write release notes', 'running', 120000, [msg('m3', 'user', 'Draft the 1.0.3 release notes.')]),
  { ...thread('s3', 'p2', 'Deploy relay', 'failed', 900000, [msg('m4', 'user', 'Deploy the relay.'), msg('m5', 'assistant', 'The deploy script started but the staging host refused the connection, so nothing was released.')]), error: 'connect ECONNREFUSED 10.0.0.4:443' },
];
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const todo = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id, title, description: null, project: 'p1', owner: 'thread', thread: null, status: 'needs_review', due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: ago(300), updated_at: ago(12), history: [], ...over,
});
const todos = [
  todo('t1', 'Fix the login redirect loop', { thread: 's1', description: 'Users get stuck in a redirect loop after signing in. Make sure the cookie is read fresh and add a regression test.', updated_at: ago(12),
    verification: [{ requirement: 'Sign-in lands on the dashboard', status: 'met', evidence: 'Verified in the browser' }, { requirement: 'Regression test added', status: 'met', evidence: 'login-redirect.test.ts' }, { requirement: 'No change to the session expiry', status: 'unclear', evidence: null }] }),
  todo('t2', 'Deploy the relay to staging', { project: 'p2', thread: 's3', description: 'Deploy the relay service to the staging host and confirm the health URL answers.', updated_at: ago(95),
    verification: [{ requirement: 'Health URL answers 200', status: 'missing', evidence: 'ECONNREFUSED' }] }),
  todo('t3', 'Tidy the weekly report template', { description: 'Clean up the headings and fix the spacing in the weekly report template.', completion_note: 'I reformatted the template locally but did not save the change to a thread.', updated_at: ago(60 * 26) }),
  todo('t4', 'Collect competitor pricing', { description: null, completion_note: null, updated_at: ago(180) }),
  todo('t6', 'Pick the release date for 1.0.3', { thread: 's1', user_question: 'Should 1.0.3 ship Friday or wait for the relay fix?', updated_at: ago(30) }),
  todo('t7', 'Archive the old changelog', { status: 'done', project: 'p2', auto_accepted: true, completion_basis: 'verified', completion_note: 'Moved to docs/archive and the links still resolve.', updated_at: ago(40) }),
  todo('t8', 'Rename the staging bucket', { status: 'done', project: 'p1', completion_basis: 'user_confirmed', completion_note: 'Confirmed by you.', updated_at: ago(80) }),
  todo('t5', 'Write the 1.0.3 release notes', { status: 'open', thread: 's2', description: 'Draft the release notes for 1.0.3.', owner: 'commander' }),
];
const proposals = [
  { id: 'pr1', tool: 'freddai_start_task', project: 'p1', status: 'pending', result: null, error: null, thread: null, created_at: ago(8), decided_at: null, caller_thread: 'mc-thread', todo_id: 't5',
    summary: 'start a task in Freddai app: Draft the 1.0.3 release notes', arguments: { prompt: 'Draft the release notes for 1.0.3.\nUse the merged pull requests since 1.0.2 as the source. Group them under Added, Fixed and Changed.\nKeep each line to one sentence and skip internal refactors. Save the draft as RELEASE_NOTES_1.0.3.md and report back with the file path.' } },
  { id: 'pr2', tool: 'freddai_send_message', project: 'p1', status: 'pending', result: null, error: null, thread: null, created_at: ago(22), decided_at: null, caller_thread: 'mc-thread',
    summary: 'send a message to "Write release notes"', arguments: { thread: 's2', mode: 'queue', message: 'Please also mention the new Waiting on you cards in the notes.' } },
  { id: 'pr3', tool: 'freddai_gmail_send', project: null, status: 'pending', result: null, error: null, thread: null, created_at: ago(45), decided_at: null, caller_thread: 'mc-thread',
    summary: 'send an email to sam@example.com', arguments: { to: 'sam@example.com', subject: 'Staging relay is back', body: 'Hi Sam, the staging relay is back up. Let me know if you still see timeouts.' } },
];
if (review) {
  for (const card of review.cards) {
    all.push(thread(card.proof.thread, 'p1', 'Source conversation', 'done', 60_000,
      [msg(card.proof.message, 'user', card.proof.quote)]));
  }
}
for (const t of all) if (['s1','s2','s3'].includes(t.id)) (t as any).origin = { kind: 'commander', thread: 'mc-thread' };
const scoped = (open: string[]) => all.map(s => open.includes(s.id) ? { ...s, transcriptLoaded: true } : { ...s, messages: [], transcriptLoaded: false });
const project = { id: 'mc', name: 'Master Chief', path: '/offline/mc', objective: null, account: null, model: null };
const db: Database = { ...empty, accounts: [{ id: 'fixture-agent', name: 'Offline fixture', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p1', name: 'Freddai app', path: '/offline/app', color: '#567', policy: 'fixed', account: 'fixture-agent', last: null },
    { id: 'p2', name: 'Relay service', path: '/offline/relay', color: '#765', policy: 'fixed', account: 'fixture-agent', last: null },
    { id: 'mc', name: 'Master Chief', path: '/offline/mc', color: '#675', policy: 'fixed', account: 'fixture-agent', last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [], preferences: { ...empty.preferences, last_selected: 'fixture-agent' } };
(window as any).__invokeLog = [];
const act = (min: number, tool: string, args: unknown, decision = 'executed', ok = true) => ({ at: ago(min), tool, args_summary: JSON.stringify(args), decision, ok });
const activity = [
  act(1, 'freddai_wake', {}), act(6, 'freddai_wake', {}), act(11, 'freddai_wake', {}),
  act(14, 'freddai_send_message', { thread: 's2', prompt: 'Please also mention the new Waiting on you cards in the notes.' }),
  act(15, 'review_result', { todo: 't7' }, 'auto_accepted'),
  act(18, 'freddai_start_task', { project: 'p1', prompt: 'Draft the release notes for 1.0.3' }),
  act(20, 'freddai_todo_update', { title: 'Fix the login redirect loop', status: 'needs_review' }),
  act(25, 'freddai_read_thread', { thread: 's3' }),
  act(70, 'freddai_wake', {}), act(75, 'freddai_wake', {}),
];
let notes = [
  { name: 'weekly-planning', title: 'Weekly planning', updated_at: ago(60), preview: 'Priorities for the week: ship the Master Chief panel.' },
  { name: 'ideas', title: 'Ideas', updated_at: ago(600), preview: 'A few ideas' }];
const noteBodies: Record<string, string> = { 'weekly-planning': '# Weekly planning\nPriorities for the week: ship the Master Chief panel.', ideas: '# Ideas\nA few ideas' };
const SKEY = 'showandtell.settings';
const defaultSettings = { autonomy: { mode: 'propose', maxConcurrent: 2, dailyStartCap: 5, allowedProjectIds: [], reviewPolicy: 'auto' }, heartbeat: { enabled: false, intervalMinutes: 60, activeStart: '08:00', activeEnd: '20:00' } };
let callback = 0;
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++callback, unregisterCallback: () => {},
  invoke: async (command: string, args: Record<string, any> = {}) => {
    (window as any).__invokeLog.push(command);
    switch (command) {
      case 'snapshot_since': return { ...db, sessions: scoped(args.openThreads ?? []), revision: 1, full: true, hostId: 'offline-fixture' };
      case 'commander_state': return { project, thread_id: 'mc-thread', status: { needs_you: review ? 0 : 7, running: 0, done_today: 5 }, proactive_review: review ? structuredClone(review) : undefined };
      case 'commander_review_action': {
        const card = review?.cards.find(c => c.id === args.id);
        if (!card) throw new Error('Unknown fixture suggestion');
        (window as any).__reviewActions ??= [];
        (window as any).__reviewActions.push({ ...args });
        if (args.action === 'explore') {
          const id = `explore-${card.id}`;
          if (!all.some(t => t.id === id)) all.push(thread(id, 'mc', 'Explore suggestion', 'done', 0,
            [msg('context', 'user', `Explore with evidence: ${card.proof.quote}`)]));
          return { thread: id };
        }
        review!.cards = review!.cards.filter(c => c.id !== args.id);
        return args.action === 'create_task' ? { task: card.id } : {};
      }
      case 'thread_history': {
        const session = all.find(t => t.id === args.thread);
        if (!session) return null;
        return { messages: session.messages, before: null };
      }
      case 'commander_todos': return review ? [] : todos;
      case 'commander_proposals': return [];
      case 'commander_proposal_respond': return { ...proposals[0], status: args.approve ? 'approved' : 'declined', result: 'Started', thread: args.approve ? 's2' : null };
      case 'commander_todo_save': return todos[0];
      case 'commander_notes': return notes;
      case 'commander_note_delete': { notes = notes.filter(n => n.name !== args.name); delete noteBodies[args.name]; (window as any).__invokeLog.push('DELETED:' + args.name); return { name: args.name, deleted: true }; }
      case 'commander_note_write': { noteBodies[args.name] = args.body; return notes[0]; }
      case 'commander_activity': return activity;
      case 'commander_note_read': return { name: args.name, body: noteBodies[args.name] ?? '' };
      case 'commander_memory': return [
        { id: 'm1', kind: 'preference', text: 'Denis prefers short answers with a TLDR at the top, and never wants deploy commands run without asking first, even on staging.', confidence: 0.9, pinned: true, status: 'active', project: null, source_thread: null, created_at: ago(9000), updated_at: ago(900), source: { kind: 'owner_message', quote: 'Keep it short' }, confirmed_by_owner: true },
        { id: 'm2', kind: 'fact', text: 'https://example.com/a/really/long/url/that/has/no/break/opportunities/at/all/and/keeps/going/on/and/on', confidence: 0.6, pinned: false, status: 'active', project: 'p2', source_thread: null, created_at: ago(900), updated_at: ago(900), source: { kind: 'assistant_inference' } }];
      case 'commander_procedures': return [{ id: 'pc1', name: 'Deploy the relay service to the staging environment safely', domain: 'relay.example.com', version: 2, status: 'active', preconditions: ['Staging credentials are loaded'], steps: [{ order: 1, action: 'Run the deploy script', detail: null, expect: 'Exit code 0' }], expected_evidence: ['Health URL answers 200'], failed_approaches: [], invalidation: [], source_thread: 's3', project: 'p2', source_summary: 'Learned from a deploy', owner_edited: false, use_count: 3, success_count: 2, failure_count: 1, last_used_at: ago(900), last_verified_at: ago(900), invalidated_at: null, invalidated_reason: null, redaction_notes: [], created_at: ago(9000), updated_at: ago(900) }];
      case 'commander_profile': return { name: 'Master Chief', soul: '', user: '', prompt_preview: '', revisions: [] };
      case 'commander_settings_get': return JSON.parse(localStorage.getItem(SKEY) ?? JSON.stringify(defaultSettings));
      case 'commander_settings_save': localStorage.setItem(SKEY, JSON.stringify(args.settings)); return args.settings;
      case 'list_slash_commands': case 'list_project_files': return [];
      case 'updater_state': return { state: 'idle' };
      case 'voice_status': return { ready: true };
      case 'day_summary': return { date: args.date, summary: null, running: false, threads: 0 };
      case 'plugin:event|listen': return ++callback;
      default: return null;
    }
  },
} });
const { DesktopApp } = await import('../../src/desktop/DesktopApp');
createRoot(document.getElementById('root')!).render(<DesktopApp />);
