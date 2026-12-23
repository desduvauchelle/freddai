// Disposable fixture: real CommanderView + ThreadTranscript in a browser, with an in-memory "host" whose proposals persist in localStorage (stands in for proposals.json, so a page reload rehydrates from storage). Touches no real threads or schedules.
import { createRoot } from 'react-dom/client';
import { CommanderView } from '../../src/desktop/commander/CommanderView';
import { CommanderTrailingContext } from '../../src/desktop/commander/TrailingContext';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import '@freddai/ui/styles.css';

const KEY = 'fixture.proposals';
const legacyChiefState = (window as Window & { legacyChiefState?: Record<string, unknown> }).legacyChiefState;
const now = Date.now();
const SUMMARY = 'save the schedule "Weekly release check"';
type P = Record<string, unknown>;
const mode = new URLSearchParams(location.search);
const hold = (id: string, over: P = {}): P => ({
  id, tool: 'freddai_save_schedule', summary: SUMMARY, project: null, status: 'pending', result: null, error: null, thread: null,
  arguments: { name: 'Weekly release check', prompt: 'Check the status of the next release.' },
  created_at: new Date(now - 5000).toISOString(), decided_at: null, caller_thread: 't1', ...over,
});
// ?many: 44 pending (one fresh for this conversation, one fresh for another conversation, 42 older than a day). ?none: the same without the fresh one for this conversation.
const defaults = (): P[] => mode.has('many') || mode.has('none')
  ? [
    ...(mode.has('none') ? [] : [hold('p1')]),
    hold('other', { summary: 'send the weekly report', caller_thread: 'another-thread' }),
    ...Array.from({ length: mode.has('none') ? 43 : 42 }, (_, i) => hold(`old-${i}`, { summary: `old proposal ${i}`, created_at: new Date(now - (30 + i) * 3600_000).toISOString(), caller_thread: i % 2 ? 't1' : undefined })),
  ]
  : [hold('p1')];
const load = (): P[] => JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? defaults();
const save = (p: P[]) => localStorage.setItem(KEY, JSON.stringify(p));
const MSGKEY = 'fixture.messages';
const messages = (): { id: string; role: string; text: string; at: number }[] => JSON.parse(localStorage.getItem(MSGKEY) ?? 'null') ?? [
  { id: 'm1', role: 'user', text: 'Can you run it now to see what it would look like?', at: now - 20000 },
  { id: 'm2', role: 'assistant', text: "I'll check whether the schedule can run now and pull a real example for the preview.", at: now - 10000 },
];
(window as unknown as { __send: (t: string) => void }).__send = (text: string) => {
  const m = messages(); const t = Date.now();
  m.push({ id: `u${t}`, role: 'user', text, at: t }, { id: `a${t}`, role: 'assistant', text: 'Got it, here is a newer assistant message.', at: t + 1 });
  localStorage.setItem(MSGKEY, JSON.stringify(m)); location.reload();
};
const mkTodo = (kind: string, i: number, status: string, title: string) => ({
  id: `${kind}-${i}`, title, description: 'Check the result.', project: i % 2 ? 'beta' : 'alpha', owner: 'thread', thread: `thread-${kind}-${i}`, status,
  due: null, check_back_at: null, verification: [], completion_basis: null, completion_note: null, created_at: new Date(now - (i + 1) * 60000).toISOString(), updated_at: new Date(now - (i + 1) * 60000).toISOString(), history: [],
});
const reviewTodos = [
  ...Array.from({ length: 65 }, (_, i) => mkTodo('review', i, 'needs_review', `Finished thread ${i + 1}: tidy section ${i + 1}`)),
  ...Array.from({ length: 11 }, (_, i) => mkTodo('open', i, 'open', `Open to-do ${i + 1}`)),
  ...Array.from({ length: 14 }, (_, i) => mkTodo('prog', i, 'in_progress', `In progress to-do ${i + 1}`)),
];
const project = { id: 'cmd', name: 'Master Chief', path: '/c', objective: null, account: null, model: null };
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (cmd: string, args: { id?: string; approve?: boolean }) => {
    if (cmd === 'commander_state') return { project, thread_id: 't1', status: { needs_you: load().filter(p => p.status === 'pending').length, running: 0, done_today: 0 }, ...legacyChiefState };
    if (cmd === 'commander_proposals') return load();
    if (cmd === 'commander_proposal_respond') {
      const all = load(); const p = all.find(x => x.id === args.id)!;
      if (new URLSearchParams(location.search).has('fail')) throw new Error('host refused: schedule store is read-only');
      Object.assign(p, args.approve ? { status: 'approved', result: JSON.stringify({ ok: true }) } : { status: 'declined' }, { decided_at: new Date().toISOString() });
      save(all); return p;
    }
    // ?review: 65 needs_review + 11 open + 14 in-progress to-dos (the real shape). Review ones are headingless 'Not reviewed' rows at the end of the Board, never a panel or count.
    if (cmd === 'commander_todos') return mode.has('review') ? reviewTodos : [];
    if (cmd === 'commander_notes' || cmd === 'commander_memory') return [];
    return null;
  },
};
const projects = [{ id: 'cmd', name: 'Master Chief', path: '/c', color: '#888', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ...(mode.has('review') ? [{ id: 'alpha', name: 'Alpha', path: '/a', color: '#3b82f6', policy: 'inherit', account: null, last: null }, { id: 'beta', name: 'Beta', path: '/b', color: '#10b981', policy: 'inherit', account: null, last: null }] : [])];
localStorage.setItem('freddai.commander.tools', JSON.stringify(mode.has('review') ? { open: true, tab: 'board' } : { open: false, tab: 'notes' }));
createRoot(document.getElementById('root')!).render(<div style={{ width: 900, height: 900, display: 'flex' }}><CommanderView projects={projects as never} renderConversation={() =>
  <div className="chat-transcript" style={{ padding: '120px 16px 0', overflow: 'auto', flex: 1 }}><ThreadTranscript messages={messages() as never}><CommanderTrailingContext.Consumer>{t => t}</CommanderTrailingContext.Consumer></ThreadTranscript></div>}
  onSelectThread={() => {}} onOpenThread={() => {}} onNewThread={async () => {}} /></div>);
