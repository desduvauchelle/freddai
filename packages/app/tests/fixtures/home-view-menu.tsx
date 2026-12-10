// Offline fixture for the dashboard Projects header + view options menu. ?theme=dark | ?columns=3 | ?menu=1
import { createRoot } from 'react-dom/client';
import { HomeView } from '../../src/desktop/HomeView';
import { resolveHomeLaunch } from '../../src/desktop/home-launch';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/show-and-tell/show-and-tell.css';

const q = new URLSearchParams(location.search);
document.documentElement.classList.toggle('dark', q.get('theme') === 'dark');
document.documentElement.dataset.freddaiAppearance = q.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
if (q.get('columns')) localStorage.setItem('freddai.home.columns', q.get('columns')!); else localStorage.removeItem('freddai.home.columns');
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => ({ summary: null, running: false, error: null, threads: 0 }) } });

const NOW = Date.now();
const colors = ['#c2410c', '#0369a1', '#15803d', '#a21caf', '#b45309', '#4338ca', '#be123c'];
const names = ['LiveCase', 'Lucy', 'AI Juicing', 'Freddai', 'Tucky', 'Growth Engine', 'Recursive'];
const projects = names.map((name, i) => ({ id: `p${i}`, name, path: `/p/${i}`, color: colors[i], policy: 'inherit', account: null, last: null, ...(i === 6 ? { dashboard_hidden: true } : {}) })) as never[];
const titles = ['Fix the Stripe webhook retry so duplicate invoices are never created', 'Dashboard view options: columns and threads per project', 'Investigate slow startup on the relay after the 1.0.2 release', 'Write release notes', 'Refactor the connector trait'];
const sessions = names.flatMap((_, i) => titles.slice(0, 2 + (i % 4)).map((title, j) => ({ id: `t${i}-${j}`, title, project: `p${i}`, account: 'a', status: 'done', updated: NOW - (i * 5 + j) * 60000, provider_id: null, messages: [], pending: null, error: null }))) as never[];
const account = { id: 'a', name: 'Luc', provider: 'claude', color: '#fff' } as never;
const db = { accounts: [account], projects, sessions: [], preferences: { last_selected: 'a' } } as never;
createRoot(document.getElementById('root')!).render(<div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}><HomeView sessions={sessions} projects={projects} accounts={[account]} now={NOW} canCreate native
  onNewThread={() => {}} onOpenThread={() => {}} resolveLaunch={(id: string) => resolveHomeLaunch(db, id, 'bypass')} onAddProject={() => {}} onCreateThread={async () => {}} onRespond={async () => {}} onSetProjectHidden={() => {}} onMoveProject={() => {}} onHomeAccount={() => {}} onHomeSelection={() => {}} /></div>);
