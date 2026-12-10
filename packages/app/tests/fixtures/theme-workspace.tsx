// Offline full-workspace fixture for theme screenshots. ?appearance=dark|light&theme=<id>
import { createRoot } from 'react-dom/client';
import { empty, type Database } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
const q = new URLSearchParams(location.search);
localStorage.setItem('freddai.theme', q.get('theme') ?? 'freddai');
const now = Date.now();
const msg = (id: string, role: string, text: string) => ({ id, role, text });
const db: Database = { ...empty, accounts: [{ id: 'fixture-agent', name: 'Offline fixture', provider: 'claude', color: '#777' }],
  projects: [{ id: 'fixture-project', name: 'Offline project', path: '/offline-fixture', color: '#567', policy: 'fixed', account: 'fixture-agent', last: null }],
  sessions: [
    { id: 's1', project: 'fixture-project', account: 'fixture-agent', title: 'Fix the login redirect bug', status: 'done', updated: now - 60000, provider_id: 'offline', pending: null, error: null, messages: [msg('m1', 'user', 'The login page redirects in a loop after sign-in. Can you find out why?'), msg('m2', 'assistant', 'The redirect guard reads the stale session cookie. I changed it to check the fresh token first and added a regression test. All 14 tests pass.')] },
    { id: 's2', project: 'fixture-project', account: 'fixture-agent', title: 'Write release notes', status: 'running', updated: now - 120000, provider_id: 'offline', pending: null, error: null, messages: [msg('m3', 'user', 'Draft the 1.0.3 release notes.')] },
    { id: 's3', project: 'fixture-project', account: 'fixture-agent', title: 'Deploy relay', status: 'failed', updated: now - 900000, provider_id: 'offline', pending: null, error: 'ECONNREFUSED', messages: [msg('m4', 'user', 'Deploy the relay.')] },
  ], preferences: { ...empty.preferences, last_selected: 'fixture-agent' } };
let callback = 0;
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++callback, unregisterCallback: () => {},
  invoke: async (command: string, args: Record<string, any> = {}) => {
    if (command === 'snapshot_since') return { ...db, revision: 1, full: true, hostId: 'offline-fixture' };
    if (command === 'list_slash_commands' || command === 'list_project_files') return [];
    if (command === 'updater_state') return { state: 'idle' };
    if (command === 'day_summary') return { date: args.date, summary: null, running: false, threads: 0 };
    if (command === 'plugin:event|listen') return ++callback;
    return null;
  },
} });
const { DesktopApp } = await import('../../src/desktop/DesktopApp');
createRoot(document.getElementById('root')!).render(<DesktopApp />);
