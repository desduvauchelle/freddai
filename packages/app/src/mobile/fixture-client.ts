import type { Message } from '../desktop/types';
import { navDiagnostics } from './nav-diagnostics';
import type { Model } from '../desktop/agent-selection';
import type { CompanionClient, CompanionSnapshot, CompanionThread, CommanderClient } from './companion';
import type { ActivityEntry, Proposal, Todo, NoteSummary } from '../desktop/commander/api';
import { normalizeEmailAccounts } from '../desktop/EmailAccountsField';
import { createMockGoogleHost, mockAccounts, mockTriggers } from '../desktop/google-mocks';
import { applyRealShape } from './fixture-real-shape';
import { createScheduleCommand, fixtureSchedules } from './fixture-schedules';
import { createBoardsFixture } from '../boards/boards-fixture';
import { readFixturePdf } from './fixture-pdfs';
import { showAndTellCleanup, showAndTellDelete } from './native-client';
import { createScoutFixture, SCOUT_FIXTURE_WORKSPACES } from './scout/scout-fixture';

/**
 * Offline fake Mac for simulator screenshots and UI work. Never imported by device builds:
 * apps/native/src/mobile.tsx loads it only when VITE_COMPANION_FIXTURE === '1'.
 * No network, no accounts, no pairing; start/reply append fake messages locally.
 */
const now = Date.now();
const min = 60_000, hour = 3_600_000, day = 24 * hour;
let seq = 0;
const walks = new Map<string, number>();
const offlineWalkScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'showandtell-offline';
const OFFLINE_WALK_START = 'fixture.showandtell.offlineStart', OFFLINE_WALK_HELD = 'fixture.showandtell.held', OFFLINE_WALK_MS = 25_000;
const msg = (role: string, text: string): Message => ({ id: `fx-${++seq}`, role, text });

const assistants = [{ id: 'claude-personal', name: 'Personal', provider: 'claude' }, { id: 'codex-work', name: 'Work', provider: 'codex' }];
const projects: CompanionSnapshot['projects'] = [
  { id: 'commander', name: 'Master Chief', color: '#d98a3d', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants, kind: 'commander', objective: 'Chief of staff: routes work to projects, tracks to-dos and checks results.' },
  { id: 'freddai', name: 'Freddai', color: '#7c6cf0', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants },
  { id: 'lucy-web', name: 'Lucy Web', color: '#2fa37a', canStart: true, provider: 'codex', resolvedAssistant: 'codex-work', assistants },
  { id: 'dormouse-rive', name: 'Dormouse Rive', color: '#e0803c', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants },
  // Freddai has a manager (hidden project, its own chat thread `mgr1`, delegated threads, to-dos, a pending approval and an activity log); Lucy Web and Dormouse Rive have none.
  { id: 'freddai-manager', name: 'Freddai manager', color: '#7c6cf0', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants, kind: 'manager', manages: 'freddai' },
];

const markdown = `I traced the unread badge to the companion snapshot. Here is what I found.

## Root cause

\`readCursor\` is stored per device, but the Mac only reports \`updated\` for threads it has *rendered*. A thread that finished while the window was closed never got a cursor, so it stays unread forever.

### Fix

1. Seed the cursor from \`updated\` when a thread first appears in a snapshot.
2. Persist the cursor after \`respond()\` succeeds, not before.
3. Keep the badge logic pure so it can be unit tested.

\`\`\`ts
export function threadListStatus(
  thread: Pick<Session, 'id' | 'status' | 'updated'>,
  read: Record<string, number>,
): string {
  const seen = read[thread.id] ?? -1;
  return thread.status === 'done' && seen < thread.updated ? 'unread' : thread.status;
}
\`\`\`

And the host side:

\`\`\`rust
fn mark_read(state: &mut ReadState, thread: &str, updated: i64) {
    let entry = state.cursors.entry(thread.to_owned()).or_insert(0);
    *entry = (*entry).max(updated);
}
\`\`\`

| Case | Before | After |
| --- | --- | --- |
| Finished while closed | unread forever | unread once |
| Opened on phone | unread | read |
| Opened on Mac | unread on phone | read everywhere |

> Note: this changes behavior for threads older than a week, which were previously never badged.

- Tests: \`pnpm --filter @freddai/app test\` passes (214 tests)
- Typecheck is clean
- Remaining: confirm on a real device`;

const longTranscript: Message[] = [
  msg('user', 'The unread badge on my phone never clears for threads that finished while my Mac was asleep. Can you find out why?'),
  msg('assistant', 'I will start by finding where the badge is computed and how the read cursor is stored.'),
  msg('tool', 'Grep  threadListStatus  in packages/app/src'),
  msg('tool', 'Read  packages/app/src/desktop/types.ts  (lines 100-140)'),
  msg('tool', 'Read  packages/app/src/mobile/MobileApp.tsx  (lines 30-120)'),
  msg('assistant', 'The status rule is simple and correct. The issue must be what feeds `read`. Checking the host snapshot code.'),
  msg('tool', 'Bash  cargo test -p freddai-host read_state -- --nocapture'),
  msg('tool', 'Edit  crates/host/src/read_state.rs'),
  msg('user', 'Great, go ahead and fix it. Keep the change small.'),
  msg('assistant', markdown),
];

const t = (id: string, project: string, title: string, status: string, ago: number, extra: Partial<CompanionThread> = {}): CompanionThread => ({
  id, project, title, status, updated: now - ago, last_user_message_at: now - ago - 2 * min,
  messages: [msg('user', title), msg('assistant', status === 'running' ? 'Working on it. Reading the relevant files first.' : 'Done. Summary of the change is above.')],
  canReply: true, queued: 0, error: null, provider: projects.find(p => p.id === project)?.provider, ...extra,
});

const threads: CompanionThread[] = [
  t('cmd1', 'commander', 'Commander chat', 'done', 6 * min, { messages: [msg('user', 'What is blocked today?'), msg('assistant', 'Two things need you: the Lucy Web pricing change and the iOS install. Everything else is moving.')] }),
  t('mgr1', 'freddai-manager', 'Freddai manager chat', 'done', 9 * min, { messages: [msg('user', 'Give me a status of this project'), msg('assistant', 'Two things are moving and one needs you: the iOS install approval. The read-state fix is running and the dependency audit finished yesterday.')] }),
  t('m1', 'freddai', 'Fix flaky unread badge test', 'running', 2 * min, { origin: { kind: 'commander', thread: 'mgr1' } }),
  // The manager has a thread waiting on the owner: drives the attention dot on the dashboard Manager button (managerWaiting).
  t('mgr2', 'freddai-manager', 'Freddai manager approval', 'waiting', 6 * min, { pending: { request_id: 'req-mgr', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pnpm ios:install' } } } }),
  t('m2', 'freddai', 'Weekly dependency and vulnerability check', 'done', day, { origin: { kind: 'commander', thread: 'mgr1' } }),
  t('c1', 'lucy-web', 'Check the pricing page copy', 'done', 3 * hour, { origin: { kind: 'commander', thread: 'cmd1' } }),
  t('t1', 'freddai', 'Sync read state between Mac and iPhone', 'done', 4 * min, { messages: longTranscript }),
  t('t2', 'freddai', 'Native drawer for thread list', 'running', 20_000, { messages: [msg('user', 'Build a native iOS drawer for the thread list.'), msg('tool', 'Read  MobileApp.tsx'), msg('tool', 'Edit  native-shell.ts'), msg('assistant', 'Wiring the drawer rows to the existing thread model now.')] }),
  t('t3', 'freddai', 'Run the iOS install script on device', 'waiting', 3 * min, {
    pending: { request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pnpm ios:install', description: 'Build, sign and install the companion on the paired iPhone' } } },
    messages: [msg('user', 'Install the latest build on my iPhone.'), msg('assistant', 'I need to run the install script. This builds and installs on your paired device.')],
  }),
  t('t4', 'lucy-web', 'Fix flaky checkout test on Safari', 'failed', 35 * min, { error: 'Agent exited with code 1: test runner timed out after 120s', messages: [msg('user', 'The checkout e2e test fails on Safari about one run in five.'), msg('tool', 'Bash  pnpm test:e2e --project=webkit'), msg('assistant', 'The run stopped before I could finish.')] }),
  // PDF viewer verification: links to the fixture PDFs served by fixture-pdfs.ts.
  t('pdf1', 'freddai', 'PDF viewer samples', 'done', 7 * min, { messages: [msg('user', 'Show me the PDFs'), msg('assistant', 'Here are the files:\n\n- [Quarterly report (12 pages)](/Users/alex/Documents/report-letter-12p.pdf)\n- [Slide deck (6 pages)](/Users/alex/Documents/slides-landscape-6p.pdf)\n- [Broken file](/Users/alex/Documents/corrupt.pdf)')] }),
  t('t5', 'lucy-web', 'Add dark mode to the pricing page', 'done', 2 * hour),
  t('t6', 'lucy-web', 'Audit unused dependencies', 'done', 5 * hour),
  t('t7', 'lucy-web', 'Draft release notes for 2.4', 'done', 26 * hour),
  t('t8', 'dormouse-rive', 'Tune sleeping animation timing', 'running', 90_000),
  t('t9', 'dormouse-rive', 'Export mascot states as Rive file', 'done', 2 * day),
  t('t10', 'dormouse-rive', 'Add confetti on first completed thread', 'done', 3 * day),
  t('t11', 'freddai', 'Queue follow-ups while agent is running', 'running', 8 * min, { queued: 2, queue: [{ id: 'q1', prompt: 'Also update the spec', attachments: 0 }, { id: 'q2', prompt: 'Then run typecheck', attachments: 0 }] }),
  t('t12', 'freddai', 'Refactor settings panel into tabs', 'done', 4 * day),
];

const models: Model[] = [
  { model: 'claude-opus-4-7', displayName: 'Opus', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })) },
  { model: 'claude-sonnet-5-5', displayName: 'Sonnet', supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })) },
  { model: 'claude-haiku-4-5', displayName: 'Haiku', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
];

/** Screenshot aid only (`VITE_COMPANION_FIXTURE_MANY=1`): older finished threads that exercise the 25-row Recent view. */
const manyThreads = (): CompanionThread[] => Array.from({ length: 30 }, (_, i) => t(`many${i}`, i % 3 === 0 ? 'lucy-web' : 'freddai', `Archive task ${String(i + 1).padStart(2, '0')}`, 'done', (3 + i) * hour));

const codexModels: Model[] = [
  { model: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })) },
  { model: 'gpt-5.5-mini', displayName: 'GPT-5.5 Mini', supportedReasoningEfforts: ['low', 'medium'].map(reasoningEffort => ({ reasoningEffort })) },
];

const iso = (ago: number) => new Date(now - ago).toISOString();
const baseTodo = (id: string, title: string, project: string | null, owner: Todo['owner'], status: Todo['status'], extra: Partial<Todo> = {}): Todo => ({
  id, title, description: null, project, owner, thread: null, status, due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: iso(day), updated_at: iso(hour), history: [], ...extra,
});
type ChiefStore = { proposals: Proposal[]; todos: Todo[]; notes: (NoteSummary & { body: string })[]; activity: ActivityEntry[] };
const entry = (ago: number, tool: string, args_summary: string, decision: ActivityEntry['decision'], ok = true, error: string | null = null): ActivityEntry => ({ at: iso(ago), tool, args_summary, decision, ok, error });
function createCommanderFixture(getThreads: () => CompanionThread[], getProjects: () => CompanionSnapshot['projects']): CommanderClient & { stores: Map<string, ChiefStore> } {
  // One store per chief, keyed by the MANAGED project id ('' is Master Chief).
  const stores = new Map<string, ChiefStore>();
  stores.set('', {
    proposals: [{
      id: 'fx-prop-1', tool: 'freddai_start_task', summary: 'Start a task in Lucy Web: add a pricing FAQ', project: 'lucy-web',
      arguments: { project: 'lucy-web', prompt: 'Add a pricing FAQ section below the plans table.' }, status: 'pending', result: null, error: null,
      thread: null, created_at: iso(5 * min), decided_at: null,
    }],
    todos: [
      baseTodo('fx-todo-1', 'Review the dark mode pricing page', 'lucy-web', 'me', 'needs_review', {
        thread: 't5', verification: [{ requirement: 'Dark mode applies to all plan cards', status: 'met', evidence: 'Screenshot in the thread' }, { requirement: 'Contrast checked', status: 'unclear', evidence: null }] }),
      baseTodo('fx-todo-2', 'Tune sleeping animation timing', 'dormouse-rive', 'thread', 'in_progress', { thread: 't8' }),
      baseTodo('fx-todo-3', 'Plan the 2.4 release notes', 'freddai', 'commander', 'open', { due: iso(-day) }),
      baseTodo('fx-todo-4', 'Check the pricing page copy', 'lucy-web', 'commander', 'done', { thread: 'c1', updated_at: iso(3 * hour) }),
    ],
    notes: [{ name: 'weekly-focus', title: 'Weekly focus', updated_at: iso(2 * hour), preview: 'Ship companion Commander.', body: '# Weekly focus\n\nShip companion Commander.' }],
    activity: [
      entry(20 * min, 'freddai_start_task', 'lucy-web: Check the pricing page copy', 'executed'),
      entry(50 * min, 'freddai_propose', 'Start a task in Lucy Web: add a pricing FAQ', 'held'),
      entry(day + hour, 'freddai_todo_add', 'Plan the 2.4 release notes', 'executed'),
    ],
  });
  stores.set('freddai', {
    proposals: [{
      id: 'fx-mprop-1', tool: 'freddai_start_task', summary: 'Install the latest build on the paired iPhone', project: 'freddai',
      arguments: { project: 'freddai', prompt: 'Run pnpm ios:install for the paired iPhone and report the result.' }, status: 'pending', result: null, error: null,
      thread: null, created_at: iso(12 * min), decided_at: null,
    }],
    todos: [
      baseTodo('fx-mtodo-1', 'Confirm the unread badge fix on device', 'freddai', 'me', 'needs_review', { thread: 'm1', updated_at: iso(30 * min) }),
      baseTodo('fx-mtodo-2', 'Fix flaky unread badge test', 'freddai', 'thread', 'in_progress', { thread: 'm1', updated_at: iso(2 * min) }),
      baseTodo('fx-mtodo-3', 'Plan the 2.4 release notes', 'freddai', 'commander', 'open', { due: iso(-day), updated_at: iso(4 * hour) }),
      baseTodo('fx-mtodo-4', 'Weekly dependency and vulnerability check', 'freddai', 'thread', 'done', { thread: 'm2', updated_at: iso(day) }),
    ],
    notes: [{ name: 'project-rules', title: 'Project rules', updated_at: iso(3 * hour), preview: 'Never ship without a device run.', body: '# Project rules\n\nNever ship without a device run.' }],
    activity: [
      entry(2 * min, 'freddai_start_task', 'freddai: Fix flaky unread badge test', 'executed'),
      entry(12 * min, 'freddai_propose', 'Install the latest build on the paired iPhone', 'held'),
      entry(40 * min, 'freddai_note_write', 'project-rules', 'auto_allowed'),
      entry(5 * hour, 'freddai_send_message', 'Queue a follow-up in "Sync read state"', 'denied', false, 'The thread is archived.'),
      entry(day, 'freddai_start_task', 'freddai: Weekly dependency and vulnerability check', 'executed'),
      entry(day + 2 * hour, 'wake', 'Heartbeat: nothing needed attention', 'auto_allowed'),
    ],
  });
  const scopeKey = (project?: string | null) => project || '';
  const storeFor = (project?: string | null) => {
    const store = stores.get(scopeKey(project));
    if (!store) throw new Error('No manager for this project yet');
    return store;
  };
  const managerOf = (project: string) => getProjects().find(p => p.kind === 'manager' && p.manages === project);
  const threadOf = (project: string | null | undefined) => getThreads().find(x => x.project === (project ? managerOf(project)?.id : 'commander'))?.id ?? null;
  const counts = (project: string | null | undefined) => {
    const store = stores.get(scopeKey(project))!;
    const owner = threadOf(project);
    return {
      needs_you: store.proposals.filter(p => p.status === 'pending').length + store.todos.filter(x => x.status === 'needs_review').length,
      running: getThreads().filter(x => x.origin?.kind === 'commander' && x.origin.thread === owner && x.status === 'running').length || (project ? 0 : 1),
      done_today: project ? 1 : 2,
    };
  };
  const stateOf = (project: string | null | undefined) => {
    const manager = project ? managerOf(project) : undefined;
    return { project: { id: manager?.id ?? 'commander', name: manager?.name ?? 'Master Chief', objective: null, account: null, model: 'latest' }, thread_id: threadOf(project), manages: project ?? null, status: counts(project) };
  };
  return {
    stores,
    state: (async (project?: string | null) => (!project || stores.has(project)) ? stateOf(project) : null) as CommanderClient['state'],
    ensureManager: async project => {
      if (!stores.has(project)) {
        const target = getProjects().find(p => p.id === project);
        if (!target) throw new Error('Project not found');
        getProjects().push({ ...target, id: `${project}-manager`, name: `${target.name} manager`, kind: 'manager', manages: project, dashboard_hidden: undefined, dashboard_pinned: undefined });
        stores.set(project, { proposals: [], todos: [], notes: [], activity: [] });
      }
      return stateOf(project);
    },
    activity: async (input = {}) => storeFor(input.project).activity.slice(0, input.limit ?? 200).map(x => ({ ...x })),
    proposals: async project => !project || stores.has(project) ? storeFor(project).proposals.map(p => ({ ...p })) : [],
    respond: async ({ id, approve, prompt, project }) => {
      const p = storeFor(project).proposals.find(x => x.id === id); if (!p) throw new Error('Proposal not found');
      Object.assign(p, approve ? { status: 'approved', result: `Started a task${prompt ? ' (edited)' : ''}.`, thread: project ? 'm1' : 't8' } : { status: 'declined' }, { decided_at: new Date().toISOString() });
      return { ...p };
    },
    todos: async project => !project || stores.has(project) ? storeFor(project).todos.map(x => ({ ...x })) : [],
    saveTodo: async (patch, project) => {
      const todos = storeFor(project).todos;
      const existing = todos.find(x => x.id === patch.id);
      if (existing) { Object.assign(existing, patch, { updated_at: new Date().toISOString() }); return { ...existing }; }
      const created = baseTodo(`fx-todo-${todos.length + 1}-${scopeKey(project) || 'mc'}`, patch.title ?? 'Untitled', patch.project ?? project ?? null, patch.owner ?? 'me', patch.status ?? 'open', patch);
      todos.push(created); return { ...created };
    },
    notes: async project => !project || stores.has(project) ? storeFor(project).notes.map(({ body: _body, ...n }) => n) : [],
    deleteNote: async (name, project) => { const store = storeFor(project); const i = store.notes.findIndex(x => x.name === name); if (i < 0) throw new Error(`Note "${name}" not found`); store.notes.splice(i, 1); return { name, deleted: true }; },
    readNote: async (name, project) => ({ name, body: storeFor(project).notes.find(n => n.name === name)?.body ?? '' }),
    writeNote: async (name, body, project) => { const n = storeFor(project).notes.find(x => x.name === name); if (n) n.body = body; return { name, title: name, updated_at: new Date().toISOString(), preview: body.slice(0, 80) }; },
  };
}

/** Names the fixture's methods like the real Mac's composer operations so the loop detector counts them the same way. */
const FIXTURE_OPERATIONS: Record<string, string> = { 'commander.state': 'commander_state', 'commander.proposals': 'commander_proposals', 'commander.todos': 'commander_todos', 'commander.notes': 'commander_notes', 'commander.ensureManager': 'manager_ensure', 'summaries.get': 'day_summary', stats: 'vanity_stats', snapshot: 'snapshot' };
/**
 * Makes every async call of a fake client behave like the relay: a random delay in [min, max] ms before the call runs
 * (the real phone-over-relay round trip is 300-1500 ms), and each call counted by the nav diagnostics like the native client does.
 */
export function withLatency<T extends object>(client: T, [min, max]: readonly [number, number], path = ''): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(client)) {
    const name = path ? `${path}.${key}` : key;
    if (typeof value === 'function' && key !== 'log') {
      wrapped[key] = async (...args: unknown[]) => {
        navDiagnostics.request(FIXTURE_OPERATIONS[name] ?? name);
        await new Promise(resolve => setTimeout(resolve, min + Math.random() * Math.max(0, max - min)));
        return (value as (...a: unknown[]) => unknown).apply(client, args);
      };
    } else if (value && typeof value === 'object' && (key === 'commander' || key === 'summaries')) wrapped[key] = withLatency(value as object, [min, max], name);
    else wrapped[key] = value;
  }
  return wrapped as T;
}

export function createFixtureClient(options: { many?: boolean; stallReplies?: boolean; handoff?: boolean; latencyMs?: readonly [number, number]; realShape?: boolean } = {}): CompanionClient {
  const own = createFixtureClientNow(options);
  // `realShape`: a heavy real account's data shape (fixture-real-shape.ts), for the manager first-run freeze investigation.
  const client = options.realShape ? applyRealShape(own) : own;
  return options.latencyMs ? withLatency(client, options.latencyMs) : client;
}
function createFixtureClientNow(options: { many?: boolean; stallReplies?: boolean; handoff?: boolean } = {}): CompanionClient {
  let handoffs = options.handoff ? [{ id: 'fx-handoff-1', thread: threads[0]?.id ?? '', reason: 'captcha' as const, url: 'https://accounts.example.com/login', created_at: Date.now() - 2 * 60_000, state: 'waiting' as const, note: 'The login page is showing a CAPTCHA I cannot solve.' }] : [];
  const state: CompanionSnapshot = { canReorderProjects: true, threadList: { projectOrder: projects.map(p => p.id) }, projects: projects.map(p => ({ ...p })), threads: [...threads, ...(options.many ? manyThreads() : [])].map(x => ({ ...x, messages: [...x.messages] })) };
  const touch = (id: string, fn: (th: CompanionThread) => void) => {
    const th = state.threads.find(x => x.id === id); if (!th) return;
    fn(th); th.updated = Date.now(); th.last_user_message_at = th.updated;
  };
  const schedules = fixtureSchedules();
  const folders = new Map<string, string[]>([['/Users/alex', ['Documents', 'Downloads', 'Projects', 'Sites']], ['/Users/alex/Projects', ['api-gateway', 'mobile-app', 'notes']]]);
  const scoutFixture = createScoutFixture();
  const commander = createCommanderFixture(() => state.threads, () => state.projects);
  const google = createMockGoogleHost({ accounts: mockAccounts, followups: [{ account: 'alex@example.com', projects: ['freddai'], last_checked_at: '2026-12-07T09:00:00Z', last_suggested_at: null, pending: 3, last_error: 'Email follow-ups need a connected Claude account to review new mail safely (Codex is not used for this because its tools cannot be switched off).' }], triggers: mockTriggers.map(t => ({ ...t, project: 'freddai', account: 'claude-personal' })) });
  return {
    commander,
    // Fake Mac folder tree so the Add project sheet has something to browse.
    projectFolders: async (operation, input) => {
      const path = input.path || '/Users/alex';
      if (operation === 'create_folder' && input.name) folders.set(`${path}/${input.name}`, []);
      const children = folders.get(path) ?? [];
      const names = operation === 'create_folder' && input.name && !children.includes(input.name) ? (children.push(input.name), children) : children;
      return { path, parent: path === '/Users/alex' ? '/Users' : path.slice(0, path.lastIndexOf('/')) || null, folders: names.map(name => ({ name, path: `${path}/${name}` })) };
    },
    addProject: async path => {
      const name = path.split('/').pop() || 'Project';
      const id = `fx-project-${++seq}`;
      state.projects.push({ id, name, color: '#5b8def', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants });
      return { id };
    },
    scheduleCommand: createScheduleCommand(schedules, () => state.threads.map(x => x.id)),
    // No Mac to report to: diagnostics go to console.warn, which the iOS debug JS bridge copies to os_log (category "js").
    log: (event, detail) => console.warn('[client_log]', event, JSON.stringify(detail ?? {})),
    googleCommand: google.command,
    boards: createBoardsFixture({ thread: threads[2]?.id ?? 'm1', workspace: { id: 'ws-work', name: 'Work' }, project: { id: 'freddai', name: 'Freddai' } }),
    updateProjectEmailAccounts: async (id, emailAccounts) => {
      const project = state.projects.find(p => p.id === id);
      if (!project || project.kind === 'commander' || project.kind === 'manager') throw new Error('Project unavailable');
      project.email_accounts = normalizeEmailAccounts(emailAccounts);
      return { ...project };
    },
    moveProject: async (project, target, after) => {
      const order = (state.threadList?.projectOrder || state.projects.map(p => p.id)).filter(id => id !== project);
      order.splice(order.indexOf(target) + (after ? 1 : 0), 0, project);
      state.threadList = { ...state.threadList, projectOrder: order };
      return order;
    },
    summaries: {
      get: async date => ({ date, running: false, error: null, threads: 3,
        summary: { date, markdown: 'Completed the dashboard layout and reviewed project activity. All summaries stay in the same scrolling page as your projects.', generated_at: now, provider: 'fixture', account: '', model: '', threads: 3 } }),
      generate: async () => { throw new Error('Summary generation is disabled in the offline layout fixture.'); },
    },
    scout: <T,>(operation: import('./scout/types').ScoutOperation, input?: unknown) => scoutFixture.call(operation, input) as Promise<T>,
    snapshot: async () => ({ schedules: schedules.map(x => ({ ...x, runs: [...x.runs] })), hostCapabilities: { scout: true, boards: true, quotes: true }, workspaces: SCOUT_FIXTURE_WORKSPACES, vault_handoffs: handoffs, canReorderProjects: true, threadList: state.threadList, projects: state.projects, threads: state.threads.map(x => ({ ...x, messages: [...x.messages] })) }),
    models: async target => {
      const a = assistants.find(x => x.id === target.assistant);
      const provider = a?.provider ?? (target.thread ? state.threads.find(x => x.id === target.thread)?.provider : projects.find(p => p.id === target.project)?.provider);
      return provider === 'codex' ? codexModels : models;
    },
    // Pretend the Mac accepted the upload; the file never leaves the simulator.
    attachPath: async file => ({ id: `fx-att-${++seq}`, name: file.name, bytes: 0, mime: file.mime, sha256: '' }),
    showAndTellSend: async (video, _device, _opts, onProgress, resume) => {
      // Scenario showandtell-offline: the "Mac" is unreachable for the first 25 s after the first send (clock kept in localStorage, so it survives a relaunch).
      // The first attempt reports an upload id and half the bytes before failing with a transport error the outbox classifies as retryable.
      if (offlineWalkScenario) {
        const started = Number(localStorage.getItem(OFFLINE_WALK_START) || '0') || Date.now();
        localStorage.setItem(OFFLINE_WALK_START, String(started));
        const half = Math.max(1, Math.floor(video.bytes / 2));
        if (Date.now() - started < OFFLINE_WALK_MS) {
          const uploadId = resume?.uploadId ?? 'fx-upload-offline';
          await new Promise(r => setTimeout(r, 300));
          onProgress?.(half, video.bytes, uploadId);
          localStorage.setItem(OFFLINE_WALK_HELD, JSON.stringify({ id: uploadId, received: half }));
          await new Promise(r => setTimeout(r, 300));
          throw new Error('Relay unavailable. Check your internet connection.');
        }
        for (let i = 1; i <= 4; i++) { await new Promise(r => setTimeout(r, 300)); onProgress?.(Math.round(half + (video.bytes - half) * i / 4), video.bytes); }
        console.info('[fixture] showandtell-offline: delivered', JSON.stringify({ resumeOffset: resume?.offset ?? null, resumeUploadId: resume?.uploadId ?? null }));
        const id = `fx-walk-${++seq}`; walks.set(id, Date.now());
        return { id };
      }
      for (let i = 1; i <= 4; i++) { await new Promise(r => setTimeout(r, 150)); onProgress?.(Math.round(video.bytes * i / 4), video.bytes); }
      const id = `fx-walk-${++seq}`; walks.set(id, Date.now());
      return { id };
    },
    // Only the showandtell-offline scenario has an upload the "Mac" remembers. The delete/cleanup calls are the real native commands, so the video file's lifetime is genuine.
    showAndTellUploadStatus: async id => {
      try { const held = JSON.parse(localStorage.getItem(OFFLINE_WALK_HELD) || 'null'); if (held?.id === id) return { known: true, received: held.received }; } catch { /* unknown upload */ }
      return { known: false, received: 0 };
    },
    // Native commands exist only inside the Tauri webview; a plain browser or test run has no host to ask, so it does not offer them.
    ...(typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window ? { showAndTellDelete, showAndTellCleanup } : {}),
    showAndTellStatus: async id => {
      const phases = ['transcribing', 'analyzing', 'framing', 'launching'] as const;
      const age = Date.now() - (walks.get(id) ?? 0);
      if (!walks.has(id)) return { id, phase: 'missing' };
      return age >= 3000 ? { id, phase: 'done', sessions: [state.threads[0]?.id ?? ''] } : { id, phase: phases[Math.min(3, Math.floor(age / 750))] };
    },
    voice: async () => ({ enabled: true, ready: true }),
    // Fixtures have no Mac voice: calls fall back to the device voice, with a visible notice.
    localSpeech: async operation => {
      if (operation === 'status') return { available: false, reason: 'not_set_up', voice: null };
      if (operation === 'synthesize') throw new Error('local_voice:not_set_up: local voice is not set up (fixture)');
      return {};
    },
    transcribe: async () => ({ text: 'This is a dictated fixture sentence.', durationMs: 2000, model: 'fixture' }),
    start: async ({ project, prompt, assistant, options }) => {
      const id = `fx-new-${++seq}`;
      state.threads.unshift({ id, project, title: prompt.slice(0, 60), status: 'running', updated: Date.now(), last_user_message_at: Date.now(), messages: [msg('user', prompt), msg('assistant', 'On it. (Fixture mode: no agent is running.)')], canReply: true, queued: 0, error: null, provider: assistants.find(a => a.id === assistant)?.provider ?? state.projects.find(p => p.id === project)?.provider, options: options && { model: options.model, effort: options.effort, speed: options.speed, permission_mode: options.permission_mode } });
      return id;
    },
    reply: async ({ thread, prompt }) => options.stallReplies ? new Promise<never>(() => {}) /* screenshot aid: keeps the message in the on-device queue strip */ : touch(thread, th => { th.messages.push(msg('user', prompt), msg('assistant', 'Got it. (Fixture mode: no agent is running.)')); }),
    respond: async ({ thread, allow }) => touch(thread, th => { th.pending = null; th.status = 'running'; th.messages.push(msg('assistant', allow ? 'Allowed. Continuing.' : 'Declined. Skipping that step.')); }),
    generatedFile: async (_thread, href, offset, length) => readFixturePdf(href, offset, length),
    setPermissionMode: async () => undefined,
    action: async ({ thread, action }) => { if (action === 'clear_status') touch(thread, th => { th.status = 'idle'; }); else if (action === 'stop') touch(thread, th => { th.status = 'done'; }); else state.threads = state.threads.filter(x => x.id !== thread); },
    queue: async () => {},
    handoffResolve: async ({ id }) => { handoffs = handoffs.filter(h => h.id !== id); },
  };
}
