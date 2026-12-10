// Offline fixture: HomeView with seeded multi-day activity so the vanity stats are non-empty. ?theme=dark|light, ?empty=1
import { createRoot } from 'react-dom/client';
import { HomeView } from '../../src/desktop/HomeView';
import { resolveHomeLaunch } from '../../src/desktop/home-launch';
import { type Account, type Project, type Session } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
import '../../src/desktop/desktop.css';
import '../../src/workspace.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/home.css';

localStorage.setItem('freddai.office.recent-only.v1', 'false');
const q = new URLSearchParams(location.search);
document.documentElement.dataset.freddaiAppearance = q.get('theme') === 'dark' ? 'dark' : 'light'; document.documentElement.dataset.freddaiTheme = 'freddai';
const NOW = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate(), 17, 30).getTime();
const account: Account = { id: 'a', name: 'Main', provider: 'claude', color: '#d99573' };
const codex: Account = { id: 'c', name: 'Main', provider: 'codex', color: '#59b99a' };
const colors = ['#5b7fd1', '#d15b7f', '#4cae7e'];
const projects: Project[] = ['Freddai', 'Landing page', 'Billing API'].map((name, i) => ({ id: `p${i}`, name, path: `/p/${i}`, color: colors[i], policy: 'inherit', account: null, last: null }) as Project);
const statuses = ['done', 'done', 'running', 'waiting', 'idle'];
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const sessions: Session[] = [];
if (!q.get('empty')) for (let day = 0; day < 180; day++) {
  const weekend = [0, 6].includes(new Date(NOW - day * 86_400_000).getDay());
  const n = day === 0 ? 5 : rnd() < (weekend ? 0.45 : 0.15) ? 0 : Math.floor(rnd() * (day === 0 ? 7 : 6)) + (weekend ? 0 : 1);
  for (let i = 0; i < n; i++) {
    const at = new Date(NOW - day * 86_400_000); at.setHours(day === 0 ? 8 + Math.floor(rnd() * 9) : 8 + Math.floor(rnd() * 14), Math.floor(rnd() * 60));
    sessions.push({ id: `t${day}-${i}`, title: `Thread ${day}-${i}`, project: `p${Math.floor(rnd() * 3)}`, account: 'a', status: statuses[Math.floor(rnd() * 5)], updated: Math.min(at.getTime(), NOW - 60_000), last_user_message_at: rnd() < 0.7 ? Math.min(at.getTime(), NOW - 60_000) : null, provider_id: null, messages: [], pending: null, error: null } as unknown as Session);
  }
}
// Stub the stats command with realistic seeded data (anything else resolves to null).
// Realistic usage: two Claude models with costs, one Codex model without a known cost.
const usage = (m: number) => {
  const mk = (provider: string, model: string, k: number, rate: number | null) => ({ provider, model, input_tokens: Math.round(m * 900 * k), output_tokens: Math.round(m * 2200 * k), cache_read_tokens: Math.round(m * 61000 * k), cache_write_tokens: Math.round(m * 5200 * k), cost_usd: rate === null ? null : +(m * rate * k).toFixed(4) });
  const models = m ? [mk('claude', 'claude-opus-4-1-20250805', 0.75, 0.31), mk('claude', 'claude-haiku-4-5-20251001', 0.18, 0.04), mk('codex', 'gpt-5-codex', 0.07, null)] : [];
  const sum = (k: 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens') => models.reduce((a, x) => a + x[k], 0);
  return { input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), cache_read_tokens: sum('cache_read_tokens'), cache_write_tokens: sum('cache_write_tokens'), cost_usd: +models.reduce((a, x) => a + (x.cost_usd ?? 0), 0).toFixed(4), models };
};
const bump = (starts: number[], f: (i: number, weekend: boolean) => number) => starts.slice(0, -1).map((t, i) => f(i, [0, 6].includes(new Date(t).getDay())));
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { transformCallback: () => 0, invoke: async (cmd: string, args: { dayStarts: number[]; hourStarts?: number[] }) => {
  if (cmd === 'vanity_stats') {
    if (q.get('empty')) return { days: bump(args.dayStarts, () => 0).map(() => ({ threads_started: 0, owner_messages: 0, owner_words: 0, turns_completed: 0, project_ids: [], ...usage(0) })), hours_today: new Array(args.hourStarts!.length - 1).fill(0), undated_threads: 0, undated_owner_messages: 0, inferred_threads: 0, inferred_messages: 0 };
    const days = bump(args.dayStarts, (i, weekend) => { const last = i === args.dayStarts.length - 2; const m = last ? 31 : rnd() < (weekend ? 0.5 : 0.1) ? 0 : Math.floor(rnd() * (weekend ? 10 : 45)) + 2; return m; }).map((m, i, all) => ({ threads_started: m ? Math.max(1, Math.round(m / 7)) : 0, owner_messages: m, owner_words: m * (18 + Math.floor(rnd() * 30)), turns_completed: m ? Math.round(m * 0.8) : 0, project_ids: m ? ['p0', 'p1', 'p2'].slice(0, 1 + (m % 3)) : [], ...usage(m) }));
    const hours = args.hourStarts!.slice(0, -1).map(() => 0);
    for (const [offset, day] of days.slice(-hours.length / 24).entries()) {
      for (let i = 0; i < day.owner_messages; i++) hours[offset * 24 + 8 + Math.floor((rnd() + rnd()) * 5)]++;
    }
    return { days, hours_today: hours, undated_threads: 412, undated_owner_messages: 2873, inferred_threads: 96, inferred_messages: 640 };
  }
  return null;
} };
const db = { accounts: [account, codex], projects, sessions: [], preferences: { last_selected: 'a' } } as never;
createRoot(document.getElementById('root')!).render(<main className="native-workspace" style={{ height: '100dvh', background: 'var(--background)', overflow: 'auto' }}>
  <div className="home-pane"><HomeView sessions={sessions} projects={projects} accounts={[account, codex]} now={NOW} canCreate native={false}
    onOpenThread={() => {}} onAddProject={() => {}} resolveLaunch={id => resolveHomeLaunch(db, id, 'bypass')} onCreateThread={async () => {}} onRespond={async () => {}} /></div>
</main>);
