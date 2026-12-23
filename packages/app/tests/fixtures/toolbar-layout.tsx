// Offline native-like DesktopApp fixture for the top toolbar layout (home active, macOS traffic-light inset, long workspace + agent names).
// Query: ?long=0 swaps the long names for short ones.
import { createRoot } from 'react-dom/client';
import { empty, type Database } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
const q = new URLSearchParams(location.search);
const long = q.get('long') !== '0';
const WS = 'Recursive Solutions International Client Operations Workspace';
const AGENT = 'Recursive Solutions Senior Research Assistant Agent';
localStorage.setItem('freddai.theme', 'freddai');
localStorage.setItem('freddai.home.workspace', JSON.stringify('w1'));
const now = Date.now();
const thread = (id: string, project: string, title: string, ago: number, status = 'done') => ({
  id, project, account: 'a1', title, status, updated: now - ago, provider_id: 'offline', pending: null, error: null,
  messages: [], transcriptLoaded: false,
  summary: { message_count: 2, user_message_count: 1, first_user_text: title, last_assistant_text: 'Done.', last_message_at: now - ago },
});
const sessions = [
  ...Array.from({ length: 6 }, (_, i) => thread(`t${i}`, i % 2 ? 'p1' : 'p2', `Thread number ${i + 1}`, 60_000 * (i + 1), i === 1 ? 'running' : 'done')),
  ...Array.from({ length: 140 }, (_, i) => thread(`o${i}`, i % 2 ? 'p1' : 'p2', `Older thread ${i}`, 86_400_000 * (2 + i % 30))),
];
const db: Database = { ...empty,
  accounts: [{ id: 'a1', name: long ? AGENT : 'Claude', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p1', name: 'Freddai app', path: '/offline/app', color: '#567', policy: 'fixed', account: 'a1', last: null },
    { id: 'p2', name: 'Relay service', path: '/offline/relay', color: '#765', policy: 'fixed', account: 'a1', last: null },
    { id: 'mc', name: 'Master Chief', path: '/offline/mc', color: '#675', policy: 'fixed', account: 'a1', last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: sessions as Database['sessions'],
  preferences: { ...empty.preferences, last_selected: 'a1', workspaces: [{ id: 'w1', name: long ? WS : 'Work', color: '#888', projects: ['p1', 'p2'] }] } as Database['preferences'] };
let callback = 0;
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++callback, unregisterCallback: () => {},
  invoke: async (command: string, args: Record<string, any> = {}) => {
    switch (command) {
      case 'snapshot_since': return { ...db, revision: 1, full: true, hostId: 'offline-fixture' };
      case 'commander_state': return { project: { id: 'mc', name: 'Master Chief' }, thread_id: null, status: { needs_you: 0, running: 0, done_today: 0 } };
      case 'list_slash_commands': case 'list_project_files': return [];
      case 'updater_state': return { state: 'idle' };
      case 'voice_status': return { ready: true };
      case 'day_summary': return { date: args.date, summary: null, running: false, threads: 0 };
      case 'plugin:event|listen': return ++callback;
      default: return null;
    }
  },
} });
const { DesktopApp } = await import('../../src/desktop/DesktopApp');
createRoot(document.getElementById('root')!).render(<DesktopApp />);
