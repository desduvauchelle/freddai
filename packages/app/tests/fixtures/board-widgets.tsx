// Offline fixture: Home (studio, or ?layout=classic) with Boards pinned as live widgets. ?theme=dark.
// (Based on studio-home.tsx.) ?theme=dark | ?view=project|overview|workspace | ?office=closed
import { createRoot } from 'react-dom/client';
import { HomeView } from '../../src/desktop/HomeView';
import { resolveHomeLaunch } from '../../src/desktop/home-launch';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/show-and-tell/show-and-tell.css';
import '../../src/workspace.css';
import '../../src/desktop/commander/commander.css';
import '../../src/desktop/desktop.css';
import { createBoardsFixture } from '../../src/boards/boards-fixture';
import { useBoards } from '../../src/boards/boards-api';
import { MessageComposer } from '../../src/conversation/MessageComposer';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
localStorage.setItem('freddai.home.layout', q.get('layout') === 'classic' ? 'classic' : 'studio');
localStorage.setItem('freddai.home.studio.view', q.get('view') ?? 'project');
localStorage.setItem('freddai.home.studio.office', q.get('office') === 'closed' ? 'closed' : 'open');
localStorage.removeItem('freddai.home.recentThreads');
const statDays = (n: number) => Array.from({ length: n }, (_, i) => ({ threads_started: 3 + (i * 5) % 7, owner_messages: 20 + (i * 11) % 30, owner_words: 900 + (i * 137) % 1400, turns_completed: 15 + (i * 7) % 25 }));
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (c: string, a: { dayStarts?: unknown[] } = {}) => c === 'vanity_stats' ? { days: statDays(Math.max(0, (a.dayStarts?.length ?? 1) - 1)), hours_today: Array.from({ length: 24 }, (_, h) => (h > 8 && h < 18 ? h % 5 : 0)) } : c === 'commander_state' ? { project: { id: 'mc', name: 'Master Chief' }, thread_id: q.get('nochief') ? null : 'mc-thread', status: { needs_you: 2, running: 3, done_today: 5 } } : { summary: null, running: false, error: null, threads: 0 } } });

const NOW = Date.now();
// Stand-in for DesktopApp's ConversationPane (transcript + pinned composer); the real pane needs the whole app shell.
const chat = [['user', 'What needs me today?'], ['assistant', 'Two things: the Stripe webhook fix in LiveCase is waiting on your review, and Freddai has a release-notes draft ready. Lucy and Freddai threads are still running.'], ['user', 'Start a thread in Growth Engine to audit the onboarding emails.'], ['assistant', 'Started "Audit onboarding emails" in Growth Engine. I will tell you when it finishes.']];
function ChiefThread({ id }: { id: string }) {
  return <div data-thread={id} style={{ display: 'flex', flexDirection: 'column', height: '100%', fontSize: 12.5 }}>
    <div style={{ flex: 1, overflow: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
      {chat.map(([role, text], i) => <div key={i} style={role === 'user' ? { alignSelf: 'flex-end', maxWidth: '85%', background: 'var(--muted)', padding: '7px 10px', borderRadius: 10 } : { maxWidth: '95%', lineHeight: 1.5 }}>{text}</div>)}
    </div>
    <div style={{ padding: 10 }}><div style={{ border: '1px solid var(--border)', borderRadius: 12, padding: '10px 12px', color: 'var(--muted-foreground)', background: 'var(--card)' }}>Message Master Chief</div></div>
  </div>;
}
const spec = [
  { name: 'LiveCase', color: '#c2410c', ws: 'Work', n: 7, run: 2, pin: 1 },
  { name: 'Lucy', color: '#0369a1', ws: 'Work', n: 4, run: 1, pin: 0 },
  { name: 'Freddai', color: '#15803d', ws: 'Product', n: 9, run: 1, pin: 2 },
  { name: 'Growth Engine', color: '#a21caf', ws: 'Product', n: 2, run: 0, pin: 0 },
  { name: 'AI Juicing', color: '#b45309', ws: 'Personal', n: 3, run: 0, pin: 1 },
  { name: 'Recursive', color: '#4338ca', ws: 'Work', n: 1, run: 0, pin: 0, hidden: true },
  { name: 'Tucky', color: '#be123c', ws: null, n: 0, run: 0, pin: 0, hidden: true },
];
const projects = spec.map((s, i) => ({ id: `p${i}`, name: s.name, path: `/p/${i}`, color: s.color, policy: 'inherit', account: null, last: null, ...(s.hidden ? { dashboard_hidden: true } : {}) })) as never[];
const mc = { id: 'mc', name: 'Master Chief', path: '/p/mc', color: '#675', policy: 'inherit', account: null, last: null, kind: 'commander' } as never;
const workspaces = ['Work', 'Product', 'Personal'].map((name, i) => ({ id: `w${i}`, name, color: '#888', projects: spec.flatMap((s, j) => s.ws === name ? [`p${j}`] : []) }));
const titles = ['Fix the Stripe webhook retry so duplicate invoices are never created', 'Dashboard view options: columns and threads per project', 'Investigate slow startup on the relay after the 1.0.2 release', 'Write release notes', 'Refactor the connector trait', 'Audit onboarding emails', 'Migrate billing to usage-based pricing'];
const sessions = spec.flatMap((s, i) => Array.from({ length: s.n }, (_, j) => ({ id: `t${i}-${j}`, title: titles[(i + j) % titles.length], project: `p${i}`, account: 'a', status: j < s.run ? 'running' : 'done', pinned: j < s.pin, updated: NOW - (i * 7 + j * 3 + 1) * 60000, provider_id: null, messages: [], pending: null, error: null }))) as never[];
const account = { id: 'a', name: 'Luc', provider: 'claude', color: '#fff' } as never;
const db = { accounts: [account], projects, sessions: [], preferences: { last_selected: 'a' } } as never;
const boardsClient = createBoardsFixture({ thread: 't0-0', workspace: { id: 'w0', name: 'Work' }, project: { id: 'p0', name: 'LiveCase' } });
const widgetHtml = (title: string, rows: [string, string][]) => `<!doctype html><html><head><meta charset="utf-8"><style>body{font:14px -apple-system,system-ui,sans-serif;margin:0;padding:14px;color:#1c1c1e;background:#fff}h1{font-size:16px;margin:0 0 10px}.r{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #eee}.big{font-size:38px;font-weight:700}.b{height:8px;border-radius:4px;background:#eee;margin:8px 0}.b i{display:block;height:100%;border-radius:4px;background:#0a64c8}a{color:#0a64c8}</style></head><body><h1>${title}</h1>${rows.map(([a, b]) => `<div class="r"><span>${a}</span><b>${b}</b></div>`).join('')}<p><a href="freddai://thread/t0-0">Open the related thread</a></p></body></html>`;
const bodies: Record<string, string> = {
  'fx-board-global': `<!doctype html><html><body style="font:14px system-ui;margin:0;padding:14px"><div class="big" style="font-size:44px;font-weight:700">42</div><div>Open tasks across everything</div><div style="height:8px;border-radius:4px;background:#eee;margin:10px 0"><i style="display:block;width:60%;height:100%;border-radius:4px;background:#0a64c8"></i></div></body></html>`,
  'fx-board-workspace-3': widgetHtml('Inbox digest', [['Maria (Acme)', 'waiting 3d'], ['Tom (Lucy)', 'waiting 2d'], ['Priya', 'waiting 1d'], ['Dev team', 'waiting 1d'], ['Sam', 'waiting 5h'], ['Newsletter', 'waiting 2h'], ['Billing', 'waiting 1h'], ['Support', 'waiting 30m']]),
  'fx-board-project-2': widgetHtml('LiveCase roadmap', [['Q1 Stripe fixes', 'done'], ['Q1 Webhooks', 'in progress'], ['Q2 Billing', 'planned'], ['Q2 Onboarding', 'planned']]),
};
const realGet = boardsClient.get;
boardsClient.get = async (id, version) => { const r = await realGet(id, version); return bodies[id] ? { ...r, html: bodies[id] } : r; };
await boardsClient.pinToDashboard('fx-board-global', 'small');
await new Promise(r => setTimeout(r, 5));
await boardsClient.pinToDashboard('fx-board-workspace-3', 'large');
await new Promise(r => setTimeout(r, 5));
await boardsClient.pinToDashboard('fx-board-project-2', 'medium');

function App() {
  const state = useBoards(boardsClient, { active: true });
  return <HomeView boards={{ boards: state.boards, onOpen: () => {}, onOpenHub: () => {}, client: boardsClient, onChanged: state.reload }} fileDropProject={null} onTogglePin={() => {}} renderThread={(id: string) => <ChiefThread id={id} />} sessions={sessions} projects={[mc, ...projects]} workspaces={workspaces} accounts={[account]} now={NOW} canCreate native
    commander={{ onOpen: () => {}, onSend: async () => {} }}
    onNewThread={() => {}} onNewThreadAny={() => {}} onOpenThread={() => {}} resolveLaunch={(id: string) => resolveHomeLaunch(db, id, 'bypass')} onAddProject={() => {}} onCreateThread={async () => {}} onRespond={async () => {}} onSetProjectHidden={() => {}} onMoveProject={() => {}} onHomeAccount={() => {}} onHomeSelection={() => {}} />;
}
createRoot(document.getElementById('root')!).render(<div className="native-workspace dev-app" style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><App /></div>);
