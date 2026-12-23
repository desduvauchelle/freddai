import type { Message } from '../desktop/types';
import type { Proposal, Todo } from '../desktop/commander/api';
import type { CompanionClient, CompanionCommanderState, CompanionSnapshot, CompanionThread } from './companion';
import type { SnapshotSyncRequest } from './companion-sync';
import { applyRealShape, realShapeData } from './fixture-real-shape';

/**
 * VITE_COMPANION_FIXTURE_SCENARIO=flicker-populated (simulator evidence runs only; never in device builds, fixture client only).
 * The heavy REAL_SHAPE account (36 projects, 1,567 threads) PLUS what REAL_SHAPE lacks: transcripts. The Mac behaves like the real one:
 *  - only the threads in the phone's open set carry their messages; the reply is a full / delta / unchanged `sync` envelope, so the
 *    phone's own transcript cache and its eviction (companion-sync MAX_CLOSED_KEPT) are exercised;
 *  - Master Chief (rt-1567) and two project managers (rt-1568, rt-1569) have multi-message transcripts and commander state with to-dos,
 *    pending proposals and running / needs-you / done-today counts above zero;
 *  - rt-0 .. rt-15 have transcripts of differing lengths across several projects, some linking to each other (freddai://thread/<id>)
 *    and one carrying a localhost preview link.
 * Every text is a placeholder. Use with VITE_COMPANION_FIXTURE_LATENCY=300-1500 (latency is applied to snapshot / commander calls by withLatency).
 */
const CHIEF = 'rt-1567', MANAGER_A = 'rt-1568', MANAGER_B = 'rt-1569';
const paragraph = (label: string, words: number) => `${label}: ${'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor '.repeat(Math.ceil(words / 11)).split(' ').slice(0, words).join(' ')}.`;

export function applyFlickerPopulated(client: CompanionClient, now = Date.now()): CompanionClient {
  const base = applyRealShape(client, now);
  const data = realShapeData(now);
  let seq = 0;
  const msg = (role: string, text: string): Message => ({ id: `fp-${++seq}`, role, text });
  const transcripts = new Map<string, Message[]>();
  // rt-0 .. rt-15: lengths 2, 6, 10 ... so the transcripts differ; every third one has a tool line, some link to other threads.
  for (let i = 0; i < 16; i++) {
    const n = 2 + (i * 5) % 31;
    const messages: Message[] = [];
    for (let k = 0; k < n; k++) {
      messages.push(msg(k % 2 === 0 ? 'user' : 'assistant', paragraph(`Thread ${i} message ${k + 1}`, 8 + ((i + k) * 7) % 60)));
      if (k % 5 === 3) messages.push(msg('tool', `Read  packages/example/file-${i}-${k}.ts  (lines 1-${20 + k})`));
    }
    messages.push(msg('assistant', `Linked conversation: [Open thread ${(i + 1) % 16}](freddai://thread/rt-${(i + 1) % 16}) and [Open thread ${(i + 5) % 16}](freddai://thread/rt-${(i + 5) % 16}).`));
    if (i === 3) messages.push(msg('assistant', 'The dev server is running. Preview it at http://localhost:5173/ when you are ready.'));
    transcripts.set(`rt-${i}`, messages);
  }
  transcripts.set(CHIEF, [
    msg('user', 'What is blocked today?'),
    msg('assistant', paragraph('Two things need you', 40)),
    msg('user', 'Start with the first one.'),
    msg('assistant', `${paragraph('Plan', 50)}\n\n- [Open thread 2](freddai://thread/rt-2)\n- [Open thread 7](freddai://thread/rt-7)\n- Preview: http://localhost:5173/`),
    msg('tool', 'Bash  pnpm example:check'),
    msg('user', 'Queue the check and tell me when it is done.'),
    msg('assistant', paragraph('Queued', 25)),
    ...Array.from({ length: 14 }, (_, k) => msg(k % 2 ? 'assistant' : 'user', paragraph(`Master Chief history ${k + 1}`, 20 + (k * 13) % 70))),
  ]);
  transcripts.set(MANAGER_A, [msg('user', 'Give me a status of this project'), msg('assistant', paragraph('Project 3 status', 60)), msg('user', 'What needs me right now?'), msg('assistant', paragraph('Needs you', 30))]);
  transcripts.set(MANAGER_B, [msg('user', 'Give me a status of this project'), msg('assistant', paragraph('Project 5 status', 45))]);

  const staticThreads = data.snapshot.threads;
  const rest = { projects: data.snapshot.projects, schedules: data.snapshot.schedules, workspaces: data.snapshot.workspaces, accounts: data.snapshot.accounts, vault_handoffs: data.snapshot.vault_handoffs };
  const hostId = 'fx-flicker-host';
  let revision = 1, lastOpenKey = '';
  const shaped = (thread: CompanionThread, open: Set<string>): CompanionThread => {
    const own = transcripts.get(thread.id);
    if (!own || !open.has(thread.id)) return structuredClone({ ...thread, messages: [], messagesLoaded: false, canReply: false });
    return structuredClone({ ...thread, canReply: true, messages: own, messagesLoaded: true, summary: { message_count: own.length } as never });
  };
  const envelope = { hostId, accountsKey: 'fixture' };
  const snapshot = async (_signal: AbortSignal, activeThread?: string, sync?: SnapshotSyncRequest): Promise<CompanionSnapshot> => {
    const open = new Set(sync?.openThreads ?? (activeThread ? [activeThread] : []));
    const openKey = [...open].sort().join(',');
    if (openKey !== lastOpenKey) { lastOpenKey = openKey; revision++; }
    const full = () => ({ ...structuredClone(rest), threads: staticThreads.map(t => shaped(t, open)) });
    if (!sync) return full() as unknown as CompanionSnapshot;
    const ids = staticThreads.map(t => t.id);
    const sameHost = sync.hostId === hostId && sync.revision > 0;
    if (sameHost && sync.revision === revision) return { sync: { ...envelope, revision, kind: 'unchanged' } } as unknown as CompanionSnapshot;
    if (!sameHost) return { ...full(), threadIds: ids, sync: { ...envelope, revision, kind: 'full' } } as unknown as CompanionSnapshot;
    const held = new Set(sync.loadedThreads ?? []);
    const wanted = staticThreads.filter(t => open.has(t.id) && transcripts.has(t.id) && !held.has(t.id));
    return { ...structuredClone(rest), threads: wanted.map(t => shaped(t, open)), threadIds: ids, sync: { ...envelope, revision, kind: 'delta' } } as unknown as CompanionSnapshot;
  };

  const project = (id: string, name: string, manages: string | null) => ({ id, name, objective: null, account: null, model: null, ...(manages ? {} : {}) });
  const chiefState = { project: project('commander', 'Master Chief', null), manages: null, thread_id: CHIEF, status: { needs_you: 2, running: 1, done_today: 5 }, model_notice: null } as unknown as CompanionCommanderState;
  const managerState = (id: string, name: string, manages: string, thread: string) => ({ project: project(id, name, manages), manages, thread_id: thread, status: { needs_you: 1, running: 2, done_today: 3 }, model_notice: null }) as unknown as CompanionCommanderState;
  const managers: Record<string, CompanionCommanderState> = { 'proj-3': managerState('mgr-a', 'Project 3 manager', 'proj-3', MANAGER_A), 'proj-5': managerState('mgr-b', 'Project 5 manager', 'proj-5', MANAGER_B) };
  const iso = (ms: number) => new Date(ms).toISOString();
  const pending: Proposal[] = [0, 1].map(i => ({ id: `prop-pending-${i}`, tool: 'freddai_start_task', summary: paragraph(`Pending proposal ${i}`, 9), project: `proj-${i + 1}`, arguments: { project: `proj-${i + 1}`, prompt: paragraph('Prompt', 30), request_id: `req-p${i}` },
    status: 'pending', result: null, error: null, thread: null, created_at: iso(now - (i + 1) * 3_600_000), decided_at: null, caller_thread: CHIEF, caller_project: 'commander' }) as unknown as Proposal);
  const copy = <T,>(v: T): T => structuredClone(v);
  const todos = (data.commander.todos as Todo[]);
  const managerTodos = (n: number) => todos.slice(0, n).map(t => ({ ...t, id: `m-${t.id}` })) as Todo[];

  return {
    ...base,
    snapshot: snapshot as CompanionClient['snapshot'],
    commander: base.commander && {
      ...base.commander,
      state: (async (p?: string | null) => p ? (managers[p] ? copy(managers[p]) : null) : copy(chiefState)) as never,
      proposals: async p => p ? [] : [...copy(pending), ...copy(data.commander.proposals)],
      todos: async p => p ? (managers[p] ? managerTodos(managers[p] === managers['proj-3'] ? 6 : 3) : []) : copy(todos),
      notes: async p => p ? [] : copy(data.commander.notes),
    },
  };
}
