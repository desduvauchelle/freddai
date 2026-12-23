// Disposable fixture: the real Token Maxing panel over an in-memory host (RS Luc 24% left / 1 hour, LC 38% left / 2 days).
// Touches no real host, account or to-do. `?state=running` shows a task in flight.
import { createRoot } from 'react-dom/client';
import { TokenMaxing } from '../../src/desktop/commander/TokenMaxing';
import { SAMPLE_NOW, sampleTokenMaxing } from '../../src/desktop/commander/TokenMaxing.sample';
import type { TokenMaxingSettings, TokenMaxingStatus } from '../../src/desktop/commander/api';
import '@freddai/ui/styles.css';
import '../../src/desktop/desktop.css';
import '../../src/desktop/commander/commander.css';

const query = new URLSearchParams(location.search);
let settings: Partial<TokenMaxingSettings> = query.get('state') === 'running' ? { enabled: true, dryRun: false } : {};
const saves: TokenMaxingSettings[] = [];
(window as unknown as { tokenMaxingSaves: TokenMaxingSettings[] }).tokenMaxingSaves = saves;
const status = (): TokenMaxingStatus => {
  const s = sampleTokenMaxing(settings);
  if (query.get('state') !== 'running' || s.settings.paused) return s;
  return { ...s, running: { todo: 't1', title: 'Port the save system', project: 'sky', account: 'luc', thread: 'th', startedAt: SAMPLE_NOW - 720, resetAt: SAMPLE_NOW + 3_600, remainingAtStart: 24 },
    plan: { ...s.plan, next: null, idle: 'One task at a time: "Port the save system" is running.', items: s.plan.items.map(i => i.todo === 't1' ? { ...i, eligible: false, code: 'running', reason: 'Running now.' } : i) },
    log: [{ at: SAMPLE_NOW - 720, event: 'started', text: 'Started "Port the save system" on RS Luc (24% left, resets in 1h).' }, ...s.log] };
};
const api = { getTokenMaxing: async () => status(), saveTokenMaxing: async (next: TokenMaxingSettings) => { saves.push(next); settings = next; return status(); } };
createRoot(document.getElementById('root')!).render(<main className="bg-background text-foreground" style={{ minHeight: '100vh' }}><div style={{ maxWidth: 800, margin: 'auto', padding: 16 }}><TokenMaxing api={api} /></div></main>);
