// Offline full-workspace fixture for per-project managers ("Master Chief for this project").
// 3 normal projects: p1 already has a manager (thread, delegated threads, to-dos, a pending approval, activity); p2 and p3 have none.
// Stubs the `project` argument of commander_* and `manager_ensure`. ?theme=...
import { createRoot } from 'react-dom/client';
import { empty, type Database } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
const q = new URLSearchParams(location.search);
localStorage.setItem('freddai.theme', q.get('theme') ?? 'freddai');
const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const msg = (id: string, role: string, text: string) => ({ id, role, text });
const thread = (id: string, project: string, title: string, status: string, agoMs: number, messages: ReturnType<typeof msg>[], extra: Record<string, unknown> = {}) => ({
  id, project, account: 'fixture-agent', title, status, updated: now - agoMs, provider_id: 'offline', pending: null, error: null, messages, ...extra,
  summary: { message_count: messages.length, user_message_count: messages.filter(m => m.role === 'user').length, first_user_text: messages[0]?.text ?? null, last_assistant_text: messages.filter(m => m.role === 'assistant').at(-1)?.text ?? null },
});
const all = [
  thread('mc-thread', 'mc', 'Master Chief', 'done', 30000, [msg('c1', 'user', 'What needs my attention today?'), msg('c2', 'assistant', 'Two approvals and one failed deploy. The Freddai app manager is waiting on you for a release-notes thread.')]),
  thread('m1-thread', 'mgr-p1', 'Freddai app manager', 'waiting', 20000, [
    msg('a1', 'user', 'Keep the 1.0.3 release on track and tell me what blocks it.'),
    msg('a2', 'assistant', 'Two threads are running: the login redirect fix is done and release notes are drafting. I need your approval before I message the release-notes thread.'),
  ]),
  thread('s1', 'p1', 'Fix the login redirect bug', 'done', 60000, [msg('m1', 'user', 'The login page redirects in a loop.'), msg('m2', 'assistant', 'Fixed. All 14 tests pass.')], { origin: { kind: 'commander', thread: 'm1-thread' } }),
  thread('s2', 'p1', 'Write release notes', 'running', 120000, [msg('m3', 'user', 'Draft the 1.0.3 release notes.')], { origin: { kind: 'commander', thread: 'm1-thread' } }),
  thread('s2b', 'p1', 'Refactor the settings page', 'done', 5400000, [msg('m6', 'user', 'Refactor the settings page.')]),
  thread('s3', 'p2', 'Deploy relay', 'failed', 900000, [msg('m4', 'user', 'Deploy the relay.')], { error: 'ECONNREFUSED' }),
  thread('s4', 'p2', 'Rotate the staging keys', 'done', 3600000, [msg('m5', 'user', 'Rotate the staging keys.')], { origin: { kind: 'commander', thread: 'mc-thread' } }),
  thread('s5', 'p3', 'Update the pricing page copy', 'done', 7200000, [msg('m7', 'user', 'Update the pricing copy.')]),
];
const todo = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id, title, description: null, project: 'p1', owner: 'commander', thread: null, status: 'open', due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: ago(300), updated_at: ago(12), history: [], ...over,
});
const todos = [
  todo('t1', 'Fix the login redirect loop', { thread: 's1', status: 'needs_review', owner: 'thread', description: 'Make sure the cookie is read fresh and add a regression test.' }),
  todo('t2', 'Write the 1.0.3 release notes', { thread: 's2', status: 'in_progress', updated_at: ago(30) }),
  todo('t3', 'Send release notes to the beta list', { owner: 'me', status: 'open', updated_at: ago(60) }),
  todo('t4', 'Publish the 1.0.2 changelog', { status: 'done', updated_at: ago(1500) }),
  todo('t5', 'Deploy the relay to staging', { project: 'p2', thread: 's3', status: 'needs_review', owner: 'thread', updated_at: ago(95) }),
  todo('t6', 'Rotate the staging keys', { project: 'p2', thread: 's4', status: 'done', updated_at: ago(200) }),
];
const proposal = (id: string, caller: string, summary: string, args: Record<string, unknown>, project: string | null, tool = 'freddai_send_message') => ({
  id, tool, project, status: 'pending', result: null, error: null, thread: null, created_at: ago(8), decided_at: null, caller_thread: caller, summary, arguments: args,
});
const managerProposals = [proposal('pr1', 'm1-thread', 'send a message to "Write release notes"', { thread: 's2', mode: 'queue', message: 'Please also mention the new Waiting on you cards.' }, 'p1')];
const chiefProposals = [proposal('pr9', 'mc-thread', 'send an email to sam@example.com', { to: 'sam@example.com', subject: 'Staging relay is back', body: 'Hi Sam, the staging relay is back up.' }, null, 'freddai_gmail_send')];
const activity = (tool: string, summary: string, decision: string, minutes: number, extra: Record<string, unknown> = {}) => ({ at: ago(minutes), tool, args_summary: summary, decision, ok: true, ...extra });
const managerActivity = [
  activity('freddai_send_message', 'to "Write release notes": also mention Waiting on you cards', 'held', 8),
  activity('freddai_todo_add', 'Send release notes to the beta list', 'executed', 40),
  activity('freddai_start_task', 'Write release notes', 'auto_allowed', 125),
  activity('freddai_start_task', 'Fix the login redirect bug', 'executed', 190),
  activity('wake', 'Heartbeat check', 'executed', 300),
  activity('freddai_note_write', 'release-plan', 'denied', 1500, { ok: false, error: 'Notes outside the project are not allowed' }),
];
const chiefActivity = [
  activity('freddai_gmail_send', 'sam@example.com: Staging relay is back', 'held', 45),
  activity('freddai_start_task', 'Rotate the staging keys', 'executed', 210),
];
const created = new Set<string>(['p1']);
const state = (p: string | undefined) => p
  ? { project: { id: `mgr-${p}`, name: 'Manager', path: '/offline', objective: null, account: null, model: null }, thread_id: p === 'p1' ? 'm1-thread' : null, manages: p, status: p === 'p1' ? { needs_you: 2, running: 1, done_today: 3 } : { needs_you: 0, running: 0, done_today: 0 } }
  : { project: { id: 'mc', name: 'Master Chief', path: '/offline/mc', objective: null, account: null, model: null }, thread_id: 'mc-thread', status: { needs_you: 3, running: 1, done_today: 2 } };
const scoped = (open: string[]) => all.map(s => open.includes(s.id) ? { ...s, transcriptLoaded: true } : { ...s, messages: [], transcriptLoaded: false });
const db: Database = { ...empty, accounts: [{ id: 'fixture-agent', name: 'Offline fixture', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p1', name: 'Freddai app', path: '/offline/app', color: '#6b8fd6', policy: 'fixed', account: 'fixture-agent', last: null },
    { id: 'p2', name: 'Relay service', path: '/offline/relay', color: '#d69a6b', policy: 'fixed', account: 'fixture-agent', last: null },
    { id: 'p3', name: 'Marketing site', path: '/offline/site', color: '#7fc79a', policy: 'fixed', account: 'fixture-agent', last: null },
    { id: 'mc', name: 'Master Chief', path: '/offline/mc', color: '#675', policy: 'fixed', account: 'fixture-agent', last: null, kind: 'commander' },
    { id: 'mgr-p1', name: 'Freddai app manager', path: '/offline/app', color: '#6b8fd6', policy: 'fixed', account: 'fixture-agent', last: null, kind: 'manager', manages: 'p1' },
  ] as Database['projects'],
  sessions: [], preferences: { ...empty.preferences, last_selected: 'fixture-agent' } };
(window as any).__invokeLog = [];
let callback = 0;
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++callback, unregisterCallback: () => {},
  invoke: async (command: string, args: Record<string, any> = {}) => {
    (window as any).__invokeLog.push({ command, args });
    const p: string | undefined = args.project ?? undefined;
    switch (command) {
      case 'snapshot_since': return { ...db, sessions: scoped(args.openThreads ?? []), revision: 1, full: true, hostId: 'offline-fixture' };
      case 'commander_state': return p ? (created.has(p) ? state(p) : null) : state(undefined);
      case 'manager_ensure': created.add(args.project); return state(args.project);
      case 'commander_todos': return p ? (created.has(p) ? todos.filter(t => t.project === p) : []) : todos;
      case 'commander_proposals': return p ? (p === 'p1' ? managerProposals : []) : chiefProposals;
      case 'commander_activity': return p ? (p === 'p1' ? managerActivity : []) : chiefActivity;
      case 'commander_proposal_respond': return { ...managerProposals[0], status: args.approve ? 'approved' : 'declined', result: 'Queued' };
      case 'commander_todo_save': return todos[0];
      case 'commander_notes': return p === 'p1' ? [{ name: 'release-plan', title: 'Release plan', updated_at: ago(60), preview: 'Ship 1.0.3 once the redirect fix is verified' }] : [];
      case 'commander_note_read': return { name: args.name, body: '# Release plan\nShip 1.0.3 once the redirect fix is verified.' };
      case 'commander_memory': case 'commander_procedures': return [];
      case 'commander_profile': return { name: 'Master Chief', soul: '', user: '', prompt_preview: '', revisions: [] };
      case 'commander_settings_get': return { autonomy: { mode: 'propose', maxConcurrent: 2, dailyStartCap: 5, allowedProjectIds: [] }, heartbeat: { enabled: false, intervalMinutes: 60, activeStart: '08:00', activeEnd: '20:00' } };
      case 'list_slash_commands': case 'list_project_files': return [];
      case 'updater_state': return { state: 'idle' };
      case 'voice_status': return { ready: true };
      case 'day_summary': return { date: args.date, summary: null, running: false, threads: 0 };
      case 'launch': return 'launched-thread';
      case 'plugin:event|listen': return ++callback;
      default: return null;
    }
  },
} });
const { DesktopApp } = await import('../../src/desktop/DesktopApp');
createRoot(document.getElementById('root')!).render(<DesktopApp />);
