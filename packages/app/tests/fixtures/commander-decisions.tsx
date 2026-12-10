// Disposable fixture: real CommanderView + ThreadTranscript in a browser, with an in-memory "host" whose proposals persist in localStorage (stands in for proposals.json, so a page reload rehydrates from storage). Touches no real threads or schedules.
import { createRoot } from 'react-dom/client';
import { CommanderView } from '../../src/desktop/commander/CommanderView';
import { CommanderTrailingContext } from '../../src/desktop/commander/TrailingContext';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import '@freddai/ui/styles.css';

const KEY = 'fixture.proposals';
const now = Date.now();
const SUMMARY = 'save the schedule "Daily workflow suggestions"';
type P = Record<string, unknown>;
const load = (): P[] => JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? [{
  id: 'p1', tool: 'freddai_save_schedule', summary: SUMMARY, project: null, status: 'pending', result: null, error: null, thread: null,
  arguments: { name: 'Daily workflow suggestions', prompt: 'Review recent Freddai conversations across all accessible projects and surface up to three suggestions.' },
  created_at: new Date(now - 5000).toISOString(), decided_at: null, caller_thread: 't1',
}];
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
const project = { id: 'cmd', name: 'Master Chief', path: '/c', objective: null, account: null, model: null };
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: () => 0,
  invoke: async (cmd: string, args: { id?: string; approve?: boolean }) => {
    if (cmd === 'commander_state') return { project, thread_id: 't1', status: { needs_you: load().filter(p => p.status === 'pending').length, running: 0, done_today: 0 } };
    if (cmd === 'commander_proposals') return load();
    if (cmd === 'commander_proposal_respond') {
      const all = load(); const p = all.find(x => x.id === args.id)!;
      if (new URLSearchParams(location.search).has('fail')) throw new Error('host refused: schedule store is read-only');
      Object.assign(p, args.approve ? { status: 'approved', result: JSON.stringify({ ok: true }) } : { status: 'declined' }, { decided_at: new Date().toISOString() });
      save(all); return p;
    }
    if (cmd === 'commander_todos' || cmd === 'commander_notes' || cmd === 'commander_memory') return [];
    return null;
  },
};
const projects = [{ id: 'cmd', name: 'Master Chief', path: '/c', color: '#888', policy: 'inherit', account: null, last: null, kind: 'commander' }];
localStorage.setItem('freddai.commander.tools', JSON.stringify({ open: false, tab: 'notes' }));
createRoot(document.getElementById('root')!).render(<div style={{ width: 900, height: 900, display: 'flex' }}><CommanderView projects={projects as never} renderConversation={() =>
  <div className="chat-transcript" style={{ padding: '120px 16px 0', overflow: 'auto', flex: 1 }}><ThreadTranscript messages={messages() as never}><CommanderTrailingContext.Consumer>{t => t}</CommanderTrailingContext.Consumer></ThreadTranscript></div>}
  onSelectThread={() => {}} onOpenThread={() => {}} onNewThread={async () => {}} /></div>);
