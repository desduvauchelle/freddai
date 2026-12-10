// Offline fixture for desktop notification UI. ?view=toasts (default) | settings; ?theme=dark
import { createRoot } from 'react-dom/client';
import { ToastHost } from '../../src/desktop/notifications/ToastHost';
import { NotificationSettings } from '../../src/desktop/NotificationSettings';
import { DEFAULT_NOTIFICATION_SETTINGS, type AppNotification } from '../../src/desktop/notifications/notifications';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
document.documentElement.classList.toggle('dark', q.get('theme') === 'dark');
document.documentElement.dataset.freddaiAppearance = q.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
let settings = { ...DEFAULT_NOTIFICATION_SETTINGS };
// Synthetic UI boundary only.
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: { settings?: typeof settings }) => {
  if (command === 'notifications_settings') return { ...settings };
  if (command === 'notifications_set_settings') { settings = { ...settings, ...(args?.settings ?? args) }; return { ...settings }; }
  if (command.startsWith('plugin:')) return 0;
  throw new Error(`Unexpected command: ${command}`);
} } });

const at = Date.now();
const toasts: AppNotification[] = [
  { id: '1', kind: 'needsApproval', title: 'Fix login bug', body: 'Needs your approval: Bash', threadId: 't1', at },
  { id: '2', kind: 'threadDone', title: 'Write release notes', body: 'Finished: drafted the 1.0.3 notes and opened the PR for review.', threadId: 't2', at },
  { id: '3', kind: 'threadFailed', title: 'Deploy relay', body: 'Failed: ECONNREFUSED 127.0.0.1:8787 while connecting to the relay', threadId: 't3', at },
  { id: '4', kind: 'pairingRequest', title: 'Phone wants to pair', body: '"Denis\'s iPhone" is waiting for your approval', at },
];
const page = { minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif', padding: 24 } as const;
createRoot(document.getElementById('root')!).render(q.get('view') === 'settings'
  ? <div style={page}><main style={{ width: 720, margin: '0 auto' }}><h1 style={{ fontSize: 20, marginBottom: 12 }}>Settings</h1><NotificationSettings /></main></div>
  : <div style={page}><h1 style={{ fontSize: 20 }}>Fix login bug</h1><p style={{ opacity: 0.7 }}>Placeholder app content so toast contrast is judged against the page.</p>
      <div style={{ marginTop: 16, padding: 16, border: '1px solid var(--border)', borderRadius: 8, maxWidth: 600 }}>Conversation area, sidebar, and composer would live here.</div>
      <ToastHost toasts={toasts} duration="sticky" onDismiss={() => {}} onOpen={() => {}} /></div>);
