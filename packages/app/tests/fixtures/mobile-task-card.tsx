// Real MobileApp with a synthetic snapshot: delegated "Project task" cards (freddai_start_task results). No native/provider calls.
// ?chat=origin opens an ordinary chat; ?chat=chief opens Master Chief (the harness clicks the row / Commander button).
import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { disconnectedClient, type CompanionProject, type CompanionThread } from '../../src/mobile/companion';
import '@freddai/ui/styles.css';

const LONG_PROJECT = 'recursive-engine-platform-with-an-extremely-long-destination-project-name-for-ellipsis';
const LONG_TITLE = 'Investigate the intermittent websocket reconnect storm after the relay deploy and propose a fix';
const accounts = [{ id: 'acc-a', name: 'RS Luc', provider: 'claude' }, { id: 'acc-b', name: 'LC', provider: 'codex' }];
const projects: CompanionProject[] = [
  { id: 'p-freddai', name: 'freddai', color: '#777', canStart: true },
  { id: 'p-engine', name: 'recursive-engine', color: '#888', canStart: true },
  { id: 'p-long', name: LONG_PROJECT, color: '#999', canStart: true },
  { id: 'commander', name: 'Master Chief', kind: 'commander', color: '#999', canStart: true, provider: 'codex', assistants: [{ id: 'acc-b', name: 'LC', provider: 'codex' }] },
];
const use = (id: string) => ({ id: `use-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name: 'mcp__freddai__freddai_start_task', input: {} }) });
const result = (id: string, payload: unknown) => ({ id: `res-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(payload) }] }) });
const cards = [
  use('tu1'), result('tu1', { thread: 'delegated', project: 'p-engine', title: 'Lucy hook step proposal' }),
  use('tu2'), result('tu2', { thread: 'legacy', project: 'p-engine', title: 'Legacy task' }),
  use('tu3'), result('tu3', { thread: 'long', project: 'p-long', title: LONG_TITLE }),
];
const now = Date.now();
const base = { pinned: false, canReply: true, queued: 0, error: null, status: 'done', updated: now };
const origin: CompanionThread = { ...base, id: 'origin', project: 'p-freddai', title: 'Origin chat', agent: 'acc-a', provider: 'claude', options: { model: 'freddai-level:fast', effort: 'default' },
  messages: [{ id: 'o1', role: 'user', text: 'ORIGIN-THREAD-BODY please delegate the hook step' }, ...cards, { id: 'o2', role: 'assistant', text: 'ORIGIN-THREAD-REPLY I started the tasks.' }] };
const chief: CompanionThread = { ...base, id: 'chief', project: 'commander', title: 'Master Chief', agent: 'acc-b', provider: 'codex', options: { model: 'freddai-level:fast', effort: 'default' },
  messages: [{ id: 'c1', role: 'user', text: 'CHIEF-THREAD-BODY please delegate' }, ...cards, { id: 'c2', role: 'assistant', text: 'CHIEF-THREAD-REPLY I started the tasks.' }] };
const delegated: CompanionThread = { ...base, id: 'delegated', project: 'p-engine', title: 'Lucy hook step proposal', status: 'running', agent: 'acc-b', provider: 'codex', options: { model: 'freddai-level:smart', effort: 'default' },
  messages: [{ id: 'd1', role: 'user', text: 'DELEGATED-THREAD-BODY do the hook step' }] };
const legacy: CompanionThread = { ...base, pinned: true, id: 'legacy', project: 'p-engine', title: 'Legacy task', messages: [{ id: 'l1', role: 'user', text: 'LEGACY-THREAD-BODY' }] };
const long: CompanionThread = { ...base, id: 'long', project: 'p-long', title: LONG_TITLE, status: 'running', agent: 'acc-b', provider: 'codex', options: { model: 'freddai-level:smart', effort: 'default' },
  messages: [{ id: 'g1', role: 'user', text: 'LONG-THREAD-BODY' }] };
const all = [origin, chief, delegated, legacy, long];
const unavailable = async (): Promise<never> => { throw new Error('Outside task-card fixture'); };

createRoot(document.getElementById('root')!).render(<MobileApp client={{
  ...disconnectedClient,
  // Like the real host: only the requested thread carries its transcript; every other row is a list summary.
  async snapshot(_signal?: AbortSignal, thread?: string) {
    return structuredClone({ accounts, projects,
      threads: all.map(t => t.id === thread ? { ...t, messagesLoaded: true } : { ...t, messages: [], messagesLoaded: false }) });
  },
  commander: {
    async state() {
      return { project: { id: 'commander', name: 'Master Chief', objective: null, account: null, model: null }, thread_id: 'chief', status: { needs_you: 0, running: 0, done_today: 0 } };
    },
    async proposals() { return []; }, async todos() { return []; }, async notes() { return []; },
    respond: unavailable, saveTodo: unavailable, readNote: unavailable, writeNote: unavailable, deleteNote: unavailable,
  },
  async voice() { return { enabled: false, ready: false }; },
  async action() { /* pin toggles are accepted; the fixture snapshot does not change */ },
  async reply() { throw new Error('Disabled in fixture'); },
  async start() { throw new Error('Disabled in fixture'); },
} as never} />);
