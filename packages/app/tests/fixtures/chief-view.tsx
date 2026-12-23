// Standalone CommanderView fixture (Master Chief and per-project manager).
// ?long=1 adds a long conversation so text scrolls under the header.
// ?scope=commander|manager  ?tab=needs|board|activity|threads|todos|notes|schedules  ?empty=1 (manager first run)  ?appearance=dark|light
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import { CommanderView } from '../../src/desktop/commander/CommanderView';
import { CommanderTrailingContext } from '../../src/desktop/commander/TrailingContext';

const q = new URLSearchParams(location.search);
const appearance = q.get('appearance') === 'light' ? 'light' : 'dark';
const root = document.documentElement;
root.dataset.freddaiAppearance = appearance;
root.dataset.freddaiTheme = q.get('theme') ?? 'freddai';
root.classList.toggle('dark', appearance === 'dark');
root.style.colorScheme = appearance;

const isManager = q.get('scope') === 'manager';
const tabParam = q.get('tab') ?? 'needs';
const tab = ({ needs: 'waiting', board: 'board', activity: 'activity', threads: 'threads' } as Record<string, string>)[tabParam] ?? tabParam;
localStorage.setItem(isManager ? 'freddai.commander.tools.manager' : 'freddai.commander.tools', JSON.stringify({ open: true, tab }));
localStorage.removeItem('freddai.commander.hiddenSubThreads');

const now = Date.now(), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const iso = (ago: number) => new Date(now - ago).toISOString();
const P1 = { id: 'p1', name: 'Tucky website', color: '#3b82f6' }, P2 = { id: 'p2', name: 'Freddai app', color: '#a855f7' }, P3 = { id: 'p3', name: 'Relay service', color: '#f59e0b' };
const projects = [P1, P2, P3].map(p => ({ ...p, path: `/offline/${p.id}`, policy: 'inherit', account: null, last: null }));

const todo = (id: string, title: string, status: string, ago: number, over: Record<string, unknown> = {}) => ({
  id, title, description: null, project: 'p1', owner: 'commander', thread: null, status, due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: iso(ago + DAY), updated_at: iso(ago), history: [], ...over,
});
const allTodos = [
  todo('t1', 'Approve the Next.js 15.4 upgrade PR', 'needs_review', 25 * MIN, { thread: 's4', description: 'Build and tests pass; two image components needed small fixes.', verification: [{ requirement: 'Build passes', status: 'met', evidence: 'CI green' }, { requirement: 'No visual regressions', status: 'unclear', evidence: null }] }),
  todo('t2', 'Pick a hero image for the landing section', 'needs_review', 3 * HOUR, { owner: 'thread', description: 'Three options generated, none match the brand yet.' }),
  todo('t3', 'Fix the footer overlap on small phones', 'open', 2 * HOUR),
  todo('t4', 'Add structured data for the pricing page', 'open', 5 * HOUR, { description: 'FAQ and Product schema, then validate.' }),
  todo('t5', 'Replace the contact form provider', 'open', DAY),
  todo('t6', 'Compress homepage images', 'in_progress', 40 * MIN, { thread: 's2' }),
  ...[['d1', 'Add cookie consent banner', 1], ['d2', 'Fix the 404 on /blog/rss.xml', 1.5], ['d3', 'Rotate the preview deployment token', 2], ['d4', 'Lazy-load the testimonials carousel', 2.5], ['d5', 'Update Open Graph images', 3], ['d6', 'Fix newsletter signup double submit', 4], ['d7', 'Migrate analytics to the consent manager', 5]]
    .map(([id, title, d]) => todo(id as string, title as string, 'done', (d as number) * DAY, { completion_basis: 'verified' })),
  todo('o1', 'Ship the Waiting-on-you cards', 'open', 6 * HOUR, { project: 'p2', owner: 'me' }),
  todo('o2', 'Write the 1.0.3 release notes', 'in_progress', 20 * MIN, { project: 'p2', thread: 's5' }),
  todo('o3', 'Retry the staging relay deploy', 'needs_review', 90 * MIN, { project: 'p3', thread: 's6', description: 'The deploy failed with ECONNREFUSED.' }),
  todo('o4', 'Rotate relay API keys', 'open', 2 * DAY, { project: 'p3' }),
  todo('o5', 'Tidy the weekly report template', 'done', 2 * DAY, { project: null }),
];
// ?dupes=1: the stored pair that used to render as two identical cards (one auto-created `thread`-owned to-do, one the Commander added, same thread).
if (q.get('dupes') === '1') allTodos.push(
  todo('dup1', 'Fix the login redirect loop after sign-in. Add a regression test and confirm the redirect works on Safari.', 'needs_review', 6 * MIN, { owner: 'thread', thread: 's1', description: 'Fixed the loop; the test passes.', verification: [{ requirement: 'Regression test added', status: 'met', evidence: 'login.test.ts' }] }),
  todo('dup2', 'Review the login redirect fix', 'needs_review', 5 * MIN, { owner: 'commander', thread: 's1', description: 'Fixed the loop; the test passes.' }),
);
const todos = allTodos.filter(t => !isManager || t.project === 'p1');

const msgs = (id: string) => ({ summary: { message_count: 2, user_message_count: 1 }, messages: [] as unknown[], id });
const thread = (id: string, project: string, title: string, status: string, ago: number, over: Record<string, unknown> = {}) => ({
  id, project, account: 'a', title, status, updated: now - ago, provider_id: 'offline', pending: null, error: null,
  origin: isManager && project !== 'p1' ? null : { kind: 'commander', thread: isManager ? 'mgr-thread' : 'mc-thread' }, ...msgs(id), ...over,
});
const threads = [
  thread('s1', 'p1', 'Fix the login redirect loop', 'done', 3 * HOUR),
  thread('s2', 'p1', 'Image optimisation', 'running', 40 * MIN),
  thread('s3', 'p1', 'Weekly dependency check', 'running', 12 * MIN),
  thread('s4', 'p1', 'Next.js 15.4 upgrade', 'waiting', 25 * MIN, { pending: { id: 1 } }),
  thread('s7', 'p1', 'Deploy to Vercel', 'failed', 2 * HOUR, { error: 'Build ran out of memory' }),
  thread('s8', 'p1', 'Cookie consent banner', 'done', DAY),
  thread('s5', 'p2', 'Release notes 1.0.3', 'running', 20 * MIN),
  thread('s6', 'p3', 'Deploy relay to staging', 'failed', 90 * MIN, { error: 'ECONNREFUSED' }),
  thread('s9', 'p3', 'Key rotation plan', 'done', DAY),
];
const sched = (id: string, name: string, project: string, cron: string, next: number, state?: string) => ({
  id, name, project, account: 'a', routing: 'fixed', cron, timezone: 'UTC', prompt: '', enabled: id !== 'sc4', options: {}, next_due: now + next,
  runs: state ? [{ id: 'r', due: now - DAY, state, session: null, reason: null, note: state === 'failed' ? '1 high advisory' : null }] : [],
});
const schedules = [
  sched('sc1', 'Dependency and vulnerability check', 'p1', '0 9 * * 1', 2 * DAY, 'failed'),
  sched('sc2', 'Uptime check', 'p1', '0 7 * * *', 14 * HOUR, 'started'),
  sched('sc3', 'Lighthouse audit', 'p1', '0 6 1 * *', 12 * DAY, 'started'),
  sched('sc4', 'Error log review', 'p1', '0 2 * * *', 9 * HOUR),
  sched('sc5', 'Weekly digest', 'p2', '0 8 * * 5', 4 * DAY, 'started'),
  sched('sc6', 'Staging health ping', 'p3', '*/30 * * * *', 20 * MIN, 'started'),
];

const act = (ago: number, tool: string, args_summary: string, decision = 'executed', ok = true, error: string | null = null) => ({ at: iso(ago), tool, args_summary, decision, ok, error });
const activity = [
  act(8 * MIN, 'freddai_start_task', 'prompt: "Run the weekly dependency and vulnerability check and report anything with a CVSS score of 7 or higher. Open a to-do for each advisory." project: Tucky website'),
  act(22 * MIN, 'freddai_propose', 'Approve the Next.js 15.4 upgrade PR', 'held'),
  act(40 * MIN, 'wake', 'Heartbeat: 2 threads running, 1 waiting on you'),
  act(2 * HOUR, 'freddai_send_message', 'thread: Deploy to Vercel, mode: queue, "Retry with the larger build machine"', 'executed', false, 'Thread is archived; message was not delivered'),
  act(3 * HOUR, 'freddai_todo_add', '"Fix the footer overlap on small phones"', 'auto_allowed'),
  act(4 * HOUR, 'freddai_note_write', 'notes/launch-checklist.md (+12 lines)', 'auto_allowed'),
  act(5 * HOUR, 'freddai_gmail_send', 'to: sam@example.com, subject: "Staging relay is back"', 'denied'),
  act(DAY + 2 * HOUR, 'freddai_memory_remember', '"Denis wants deploys confirmed before they run, even on staging"', 'auto_allowed'),
  act(DAY + 3 * HOUR, 'freddai_save_schedule', 'name: Lighthouse audit, cron: 0 6 1 * *', 'held'),
  act(DAY + 5 * HOUR, 'freddai_todo_update', 'Compress homepage images: in_progress', 'auto_allowed'),
  act(2 * DAY + HOUR, 'freddai_start_task', 'prompt: "Fix the login redirect loop after sign-in"'),
  act(4 * DAY, 'freddai_browser_open', 'https://vercel.com/tucky/website/deployments'),
];

const ago = (n: number) => iso(n);
const isNew = q.get('empty') === '1';
const mgrState = { project: { id: 'mgr-p1', name: 'Tucky website manager', path: '/m', objective: null, account: null, model: null }, thread_id: 'mgr-thread', manages: 'p1', status: { needs_you: 2, running: 2, done_today: 3 } };
const mcState = { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: null, model: null }, thread_id: 'mc-thread', status: { needs_you: 5, running: 3, done_today: 4 } };
const proposals = [
  { id: 'pr1', tool: 'freddai_propose', project: 'p1', status: 'pending', result: null, error: null, thread: null, created_at: ago(22 * MIN), decided_at: null, caller_thread: 'mgr-thread', summary: 'merge the Next.js 15.4 upgrade PR', arguments: { prompt: 'Merge PR #212 once CI is green.' } },
  { id: 'pr2', tool: 'freddai_save_schedule', project: 'p1', status: 'pending', result: null, error: null, thread: null, created_at: ago(DAY + 3 * HOUR), decided_at: null, caller_thread: 'mgr-thread', summary: 'save a schedule: Lighthouse audit', arguments: { name: 'Lighthouse audit', cron: '0 6 1 * *' } },
];
let callback = 0;
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++callback, unregisterCallback: () => {},
  invoke: async (command: string, args: Record<string, any> = {}) => {
    switch (command) {
      case 'commander_state': return isManager ? (isNew ? null : mgrState) : mcState;
      case 'commander_todos': return isNew ? [] : todos;
      case 'commander_proposals': return isNew ? [] : isManager ? proposals : proposals.slice(0, 1);
      case 'commander_activity': return isNew ? [] : activity;
      case 'commander_notes': return [{ name: 'launch-checklist', title: 'Launch checklist', updated_at: ago(4 * HOUR), preview: 'Before launch: cookie banner, OG images, uptime check' }];
      case 'plugin:event|listen': return ++callback;
      default: return null;
    }
  },
} });

const msg = (who: 'user' | 'assistant', text: string) => <div key={text} data-role={who} style={{ alignSelf: who === 'user' ? 'flex-end' : 'flex-start', maxWidth: '78%', padding: '8px 12px', borderRadius: 14, fontSize: 14, lineHeight: 1.45, background: who === 'user' ? 'var(--muted)' : 'transparent', color: 'var(--foreground)' }}>{text}</div>;
const Conversation = () => <div className="thread-detail" style={{ display: 'flex', flexDirection: 'column' }}>
  <div className="chat-transcript" style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 10, width: 'min(800px, calc(100% - 48px))', margin: '0 auto', boxSizing: 'border-box' }}>
    {q.get('long') === '1' && Array.from({ length: 24 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', i % 2 ? `Reply ${i}: the relay deploy is waiting on a staging credential. Two approvals are pending and one thread failed with ECONNREFUSED, so I can retry or open the logs.` : `Question ${i}: can you check the status of the deploy and tell me what is blocking it?`))}
    {isManager ? <>
      {msg('assistant', 'Good morning. Overnight the site stayed 100% up. Two things need you: the Next.js 15.4 upgrade PR and a hero image choice.')}
      {msg('user', 'What should I do first?')}
      {msg('assistant', 'The failed deploy. It blocks the login fix from going live. The build ran out of memory on the pricing page. I can retry with a larger build machine, or roll back to yesterday\'s release.')}
      {msg('user', 'Retry it, then show me the upgrade PR.')}
    </> : <>
      {msg('user', 'What needs my attention today?')}
      {msg('assistant', 'Five things are waiting on you across three projects: a failed relay deploy, the Next.js upgrade PR, and three to-dos marked needs review.')}
    </>}
    <CommanderTrailingContext.Consumer>{tray => <div style={{ marginTop: 'auto' }}>{tray}</div>}</CommanderTrailingContext.Consumer>
  </div>
  <div style={{ width: 'min(800px, calc(100% - 48px))', margin: '8px auto 16px', boxSizing: 'border-box', padding: '12px 16px', border: '1px solid var(--border)', borderRadius: 18, background: 'var(--card)', color: 'var(--muted-foreground)', fontSize: 14 }}>Ask {isManager ? 'the manager' : 'Master Chief'} anything...</div>
</div>;

const scope = isManager ? { kind: 'manager' as const, projectId: 'p1', projectName: 'Tucky website', projectColor: '#3b82f6' } : { kind: 'commander' as const };
const sessions = threads as any;
createRoot(document.getElementById('root')!).render(
  <CommanderView scope={scope} projects={projects as any} schedules={schedules as any} threads={isNew ? [] : sessions}
    renderConversation={() => <Conversation />} onSelectThread={() => {}} onOpenThread={id => { (window as any).__opened = id; }} onNewThread={() => {}}
    onFirstMessage={t => { (window as any).__first = t; }} />);
