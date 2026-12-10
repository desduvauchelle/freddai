import type { Proposal, Todo, NoteSummary } from '../desktop/commander/api';
import type { Schedule } from '../desktop/types';
import type { CompanionClient, CompanionCommanderState, CompanionSnapshot, CompanionThread } from './companion';

/**
 * A synthetic Mac whose data has the SHAPE of a real heavy account (captured 2026-12-08 when the dashboard Manager button froze the phone):
 * 36 projects (Master Chief, 2 managers, 22 hidden from the dashboard, 4 workspaces), 1,567 listed threads (765 in one project, almost all
 * done, 81 scheduled, 31 delegated by a chief), 8 agent accounts, 17 schedules with ~30 runs of notices each, and a Master Chief with 58
 * to-dos (each with verification and history) and 6 approved proposals. Every text is a placeholder: no personal data.
 * The project the Manager button is pressed on is `lucy-web` (the 765-thread one), which has no manager yet, so it opens the first run.
 * Used by the regression test and, with `VITE_COMPANION_FIXTURE_REAL_SHAPE=1`, by the simulator fixture.
 */
export const REAL_SHAPE_PROJECT = 'lucy-web';
const THREADS_PER_PROJECT = [765, 227, 103, 91, 61, 48, 41, 22, 22, 21, 20, 20, 19, 19, 14, 12, 12, 11, 5, 5, 4, 4, 4, 3, 3, 3, 2, 1, 1, 1, 1, 1, 1];
const COLORS = ['#7c6cf0', '#2fa37a', '#e0803c', '#d24b6a', '#3b82f6', '#b59ae9', '#14b8a6', '#f59e0b'];
const filler = (label: string, n: number) => `${label} `.padEnd(n, 'lorem ipsum dolor sit amet ').slice(0, n);
const iso = (ms: number) => new Date(ms).toISOString();

export function realShapeData(now = Date.now()) {
  const accounts = Array.from({ length: 8 }, (_, i) => ({ id: `acct-${i}`, name: `Account ${i + 1}`, provider: i % 3 === 2 ? 'codex' : 'claude', color: COLORS[i % COLORS.length] }));
  const plain = THREADS_PER_PROJECT.map((_, i) => i === 0 ? REAL_SHAPE_PROJECT : `proj-${i}`);
  const base = (id: string, name: string, i: number) => ({ id, name, color: COLORS[i % COLORS.length], canStart: true, provider: accounts[i % 8].provider, resolvedAssistant: accounts[i % 8].id, assistants: accounts,
    objective: null, manager_avatar: null, dashboard_pinned: false, email_accounts: [] as string[] });
  const projects: CompanionSnapshot['projects'] = [
    ...plain.map((id, i) => ({ ...base(id, i === 0 ? 'Lucy Web' : `Project ${i}`, i), kind: null, manages: null, dashboard_hidden: i >= 11 })),
    { ...base('commander', 'Master Chief', 33), kind: 'commander', manages: null, dashboard_hidden: false },
    { ...base('mgr-a', 'Project 3 manager', 34), kind: 'manager', manages: 'proj-3', dashboard_hidden: false },
    { ...base('mgr-b', 'Project 5 manager', 35), kind: 'manager', manages: 'proj-5', dashboard_hidden: false },
  ];
  const threads: CompanionThread[] = [];
  const origins = ['user', 'user', 'user', null, 'scout_run', 'schedule', 'user', 'scout_skill'];
  let n = 0;
  const thread = (project: string, extra: Partial<CompanionThread> = {}): CompanionThread => {
    const i = n++, updated = now - (i * 37 + 5) * 60_000;
    return { id: `rt-${i}`, project, origin: origins[i % origins.length] ? { kind: origins[i % origins.length]!, thread: null } : null, title: filler(`Thread ${i}`, 20 + (i % 60)),
      status: 'done', pinned: i % 120 === 7, scheduled: i % 19 === 3, updated, read_at: i % 40 === 0 ? null : updated, last_user_message_at: updated,
      messages: [], messagesLoaded: false, canReply: false, error: null, pending: null, queued: 0, ...extra };
  };
  // Interleave projects like a real history instead of one block per project.
  const remaining = [...THREADS_PER_PROJECT];
  while (remaining.some(c => c > 0)) remaining.forEach((c, i) => { if (c > 0) { threads.push(thread(plain[i])); remaining[i]--; } });
  const chiefThread = thread('commander', { origin: null, title: 'Master Chief' });
  threads.unshift(chiefThread, thread('mgr-a', { origin: null }), thread('mgr-b', { origin: null }));
  for (let i = 0; i < 31; i++) threads[10 + i * 7].origin = { kind: 'commander', thread: chiefThread.id };
  threads[3].status = 'running'; threads[4].status = 'idle'; threads[5].queued = 3;
  const workspaces = [5, 16, 11, 1].map((size, w) => ({ id: `ws-${w}`, name: `Workspace ${w + 1}`, color: COLORS[w], email_accounts: [] as string[], projects: plain.slice(w * 3, w * 3 + size) }));
  const schedules = Array.from({ length: 17 }, (_, s) => ({
    id: `sched-${s}`, name: `Routine ${s + 1}`, project: plain[s % plain.length], account: accounts[s % 8].id, routing: 'fixed', cron: '0 8 * * *', timezone: 'America/Los_Angeles',
    end_date: null, max_runs: null, new_chat: true, thread: null, notifications: 'always', prompt: filler('Routine prompt', 400), enabled: s % 3 !== 0, models: [], next_due: now + (s + 1) * 3_600_000, run_now: null,
    options: { queue_if_busy: false, agent: null, permission_mode: 'bypass', worktree: false, model: null, effort: null, speed: null, attachments: [], request_id: null, scheduled: true, update_agent_controls: false, restricted: false, host_composed: false },
    runs: Array.from({ length: 30 }, (_, r) => { const due = now - (30 - r) * 86_400_000, id = `sched-${s}:${due}`, state = r % 11 === 5 ? 'interrupted' : 'done';
      return { id, due, state, session: `rt-${(s * 30 + r) % 1500}`, reason: null, finished: true, note: null,
        notices: r % 4 === 3 ? [] : [{ id: `${id}:${state}`, title: `Routine ${s + 1} · Update`, body: filler('Run summary', 240), session: `rt-${(s * 30 + r) % 1500}`, delivered: true }] }; }),
  })) as unknown as Schedule[];
  const snapshot: CompanionSnapshot = { projects, threads, schedules, workspaces, accounts: accounts.map(({ id, name, provider }) => ({ id, name, provider })), vault_handoffs: [] };

  const state: CompanionCommanderState = { project: { id: 'commander', name: 'Master Chief', objective: null, account: null, model: null }, manages: null, thread_id: chiefThread.id,
    status: { needs_you: 0, running: 0, done_today: 0 }, proactive_review: { cards: [], incomplete: null }, model_notice: null } as unknown as CompanionCommanderState;
  const todoStatuses = [...Array(38).fill('done'), ...Array(11).fill('open'), ...Array(6).fill('in_progress'), ...Array(3).fill('dropped')] as Todo['status'][];
  const todos: Todo[] = todoStatuses.map((status, i) => ({
    id: `todo-${i}`, title: filler(`To-do ${i}`, 46), description: filler('Description', 240), project: plain[i % 6], owner: i % 3 ? 'thread' : 'commander', thread: `rt-${i * 11}`, status,
    due: null, check_back_at: null, verification: Array.from({ length: 3 }, (_, v) => ({ requirement: filler(`Requirement ${v}`, 77), status: 'met', evidence: filler('Evidence', 212) })),
    completion_basis: status === 'done' ? (i % 2 ? 'verified' : 'user_confirmed') : null, completion_note: status === 'done' ? filler('Completion note', 185) : null,
    created_at: iso(now - (i + 2) * 86_400_000), updated_at: iso(now - i * 3_600_000),
    history: Array.from({ length: 1 + (i % 13) }, (_, h) => ({ at: iso(now - (i + h) * 3_600_000), event: h ? 'updated' : 'created', detail: filler('detail', 12) })),
  }) as unknown as Todo);
  const proposals: Proposal[] = Array.from({ length: 6 }, (_, i) => ({
    id: `prop-${i}`, tool: 'freddai_start_task', summary: filler(`Proposal ${i}`, 67), project: plain[i], arguments: { project: plain[i], prompt: filler('Prompt', 452), request_id: `req-${i}`, todo_id: `todo-${i}` },
    status: 'approved', result: `{"thread":"rt-${i}"}`, error: null, thread: `rt-${i}`, created_at: iso(now - (30 - i) * 86_400_000), decided_at: iso(now - (30 - i) * 86_400_000 + 2000),
    caller_thread: chiefThread.id, caller_project: 'commander', todo_id: `todo-${i}`,
  }) as unknown as Proposal);
  const notes: NoteSummary[] = [{ name: 'note-1', title: 'A note title', updated_at: iso(now - 19 * 86_400_000), preview: filler('Note preview', 160) }];
  return { snapshot, commander: { state, proposals, todos, notes } };
}

/** Replaces the fake Mac's snapshot, Master Chief data and day summaries with the real-shaped data. A project without a manager answers null / []. */
export function applyRealShape(client: CompanionClient, now = Date.now()): CompanionClient {
  const data = realShapeData(now);
  const managed = new Set(data.snapshot.projects.filter(p => p.kind === 'manager').map(p => p.manages));
  const copy = <T,>(v: T): T => structuredClone(v);
  const created = new Set<string>();
  const hasManager = (project?: string | null) => !!project && (managed.has(project) || created.has(project));
  const ensureManager = client.commander?.ensureManager;
  return {
    ...client,
    snapshot: async (signal, thread) => {
      const snap = copy(data.snapshot);
      // What the fixture itself created (the first manager send: the manager project and its thread) keeps showing.
      const own = await client.snapshot(signal, thread);
      snap.threads.unshift(...own.threads.filter(t => t.id.startsWith('fx-new-')));
      snap.projects.push(...own.projects.filter(p => p.kind === 'manager' && p.manages === REAL_SHAPE_PROJECT));
      return snap;
    },
    summaries: client.summaries && { ...client.summaries, get: async date => ({ date, summary: null, running: false, error: null, threads: 3 }) },
    commander: client.commander && {
      ...client.commander,
      state: (async (project?: string | null) => project ? (hasManager(project) ? client.commander!.state(project) : null) : copy(data.commander.state)) as never,
      proposals: async project => project ? (hasManager(project) ? client.commander!.proposals(project) : []) : copy(data.commander.proposals),
      todos: async project => project ? (hasManager(project) ? client.commander!.todos(project) : []) : copy(data.commander.todos),
      notes: async project => project ? (hasManager(project) ? client.commander!.notes(project) : []) : copy(data.commander.notes),
      ensureManager: ensureManager && (async project => { const s = await ensureManager.call(client.commander, project); created.add(project); return s; }),
    },
  };
}
