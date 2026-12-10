// Offline fixture for the show-and-tell toasts (shown in the app's bottom-left Toaster). ?scenario=a|b|c|d|r ; ?theme=dark ; ?plain=1 adds an ordinary toast
import { createRoot } from 'react-dom/client';
import { createShowAndTell } from '../../src/desktop/show-and-tell/showAndTell';
import { ShowAndTellHost } from '../../src/desktop/show-and-tell/ShowAndTellHost';
import { ShowAndTellButton } from '../../src/desktop/show-and-tell/ShowAndTellButton';
import { Toaster, toast } from '@freddai/ui/components/sonner';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => null } });

const store = createShowAndTell((async () => []) as never, (async () => () => {}) as never);
const err = 'Analysis failed: the model returned an empty response after 3 attempts (HTTP 529 overloaded).';
const scenarios: Record<string, Parameters<typeof store.applyState>[0][]> = {
  a: [{ id: 'j1', phase: 'analyzing' }],
  b: [{ id: 'j1', phase: 'launching', launched: 1, total: 3 }, { id: 'j2', phase: 'analyzing' }, { id: 'j3', phase: 'transcribing' }],
  c: [{ id: 'j1', phase: 'done', session_id: 's1' }, { id: 'j2', phase: 'error', error: err, transcript: 'the sidebar badge is wrong' }, { id: 'j3', phase: 'analyzing' }],
  d: ['transcribing', 'analyzing', 'framing', 'launching', 'done', 'analyzing'].map((phase, i) => ({ id: `j${i}`, phase, ...(phase === 'done' ? { session_id: 's' } : {}) }) as never),
};
if (q.get('scenario') === 'r') store.seed({ id: 'rec1', startedAt: Date.now() - 83000, level: 0.55, region: { x: 0, y: 0, width: 900, height: 600, scale: 2, kind: 'window', app_name: 'Freddai', title: 'Fix login bug' } });
else for (const ev of scenarios[q.get('scenario') ?? 'a']) store.applyState(ev);
if (q.get('plain')) setTimeout(() => toast('Saved'), 50);
const db = { accounts: [], projects: [], sessions: [], preferences: {} } as never;
createRoot(document.getElementById('root')!).render(
  <div style={{ minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif', padding: 24 }}>
    <h1 style={{ fontSize: 20 }}>Fix login bug</h1>
    <p style={{ opacity: 0.7 }}>Placeholder app content.</p>
    <div style={{ position: 'fixed', left: 24, bottom: 24, display: 'flex', alignItems: 'center', gap: 8 }}><ShowAndTellButton store={store} /><span>composer button</span></div>
    <Toaster position="bottom-left" offset={{ bottom: 56, left: 16 }} />
    <ShowAndTellHost enabled db={db} defaultPermission={'ask' as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} />
  </div>);
