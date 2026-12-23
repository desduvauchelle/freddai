// Offline fixture: the Send show and tell sheet opened from a thread (destination choice). ?theme=dark
import { createRoot } from 'react-dom/client';
import { createShowAndTell } from '../../src/desktop/show-and-tell/showAndTell';
import { SendSheet } from '../../src/desktop/show-and-tell/SendSheet';
import { createVoice } from '../../src/desktop/voice';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/show-and-tell/show-and-tell.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';

document.documentElement.classList.add('dark');
document.documentElement.dataset.freddaiAppearance = 'dark';
document.documentElement.dataset.freddaiTheme = 'neutral';
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => null } });
const store = createShowAndTell((async () => undefined) as never, (async () => () => {}) as never);
store.seed({ id: 'w1', startedAt: 0, phase: 'stopped' });
const status = { enabled: true, activeModel: null, shortcut: 'AltRight', language: 'auto', removeFillerWords: true, ready: false, recording: false, models: [{ id: 'm', name: 'Base', description: '', languageLabel: '', sizeBytes: 1, recommended: true, installed: true, download: null }] };
const voiceController = createVoice((async () => status) as never);
const db = {
  accounts: [{ id: 'a1', name: 'Work', provider: 'claude', color: '#fff' }, { id: 'a2', name: 'Home', provider: 'codex', color: '#000' }],
  projects: [{ id: 'p1', name: 'Alpha', path: '/a', color: '#fff', policy: 'inherit', account: null, last: null }, { id: 'p2', name: 'Beta', path: '/b', color: '#fff', policy: 'inherit', account: null, last: null }],
  sessions: [{ id: 't1', project: 'p2', account: 'a2', title: 'Fix header overlap on narrow windows', status: 'done', updated: 1, provider_id: null, pending: null, error: null, messages: [], options: { permission_mode: 'ask', model: 'gpt-x', effort: 'high' } }],
  preferences: { last_selected: 'a1', last: null },
} as never;
const walk = { id: 'w1', phase: 'stopped', elapsed: 83, startedAt: null, level: 0, region: { x: 0, y: 0, width: 640, height: 400, scale: 2 }, origin: { thread: 't1', project: 'p2' } } as never;
createRoot(document.getElementById('root')!).render(<div className="dev-app native-workspace" style={{ minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)' }}>
  <SendSheet walk={walk} db={db} store={store} voiceController={voiceController} />
</div>);
