// Real DesktopApp with a mocked Tauri boundary: two pending approvals + the host-update Sonner notice. Invokes logged on window.__invokes.
import { createRoot } from 'react-dom/client';
import { empty } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
const now = Date.now();
const CMD = 'cd /Users/x/Documents/code/recursive-engine; f=packages/brain/skills/social-media-generation/SKILL.md; sed -n 50,90p $f; sed -n 340,366p $f; sed -n 505,530p $f; sed -n 560,625p $f; git diff --stat -- $f; git diff -U0 -- $f | head -150';
const ASSIST = 'The skill file changed in three places, so I am reviewing the diff before touching the hook section. Next I need to read the relevant line ranges and compare them with the staged diff.';
const mk = (id: string, title: string, project: string, asked: number, pending: unknown, text: string) => ({
  id, title, project, account: 'acc', status: 'waiting', updated: now - asked * 1000, provider_id: 'offline', error: null, pending,
  messages: [{ id: id + 'm1', role: 'user', text: 'Review the skill file' }, { id: id + 'm2', role: 'assistant', text }], transcriptLoaded: false,
  summary: { message_count: 2, user_message_count: 1, first_user_text: 'Review the skill file', last_assistant_text: text, last_message_at: now },
});
const sessions = [
  mk('t1', 'Approval UI test scratch file', 'gamer', 60, { id: 1, request_id: 'r1', request: { tool_name: 'Bash', input: { command: CMD, description: 'Inspect the SKILL.md diff before editing' } }, freddai: { asked_at: now - 60000 } }, ASSIST),
  mk('t2', 'Fix pricing page copy', 'app', 30, { id: 2, request_id: 'r2', request: { tool_name: 'Edit', input: { file_path: '/Users/x/app/pricing.tsx', description: 'Replace the headline on the pricing page' } }, freddai: { asked_at: now - 30000 } }, 'Updating the pricing headline now. The new copy is shorter and matches the brand voice.'),
  { id: 't3', title: 'Write release notes', project: 'app', account: 'acc', status: 'running', updated: now - 5000, provider_id: 'offline', error: null, pending: null, messages: [], transcriptLoaded: false },
];
const db = { ...empty, accounts: [{ id: 'acc', name: 'Offline', provider: 'claude', color: '#777' }],
  projects: [{ id: 'gamer', name: 'gamer-one', path: '/offline/g', color: '#567', policy: 'fixed', account: 'acc', last: null }, { id: 'app', name: 'Freddai app', path: '/offline/a', color: '#765', policy: 'fixed', account: 'acc', last: null }],
  sessions, host_update_pending: true, preferences: { ...empty.preferences, last_selected: 'acc' } };
let cb = 0;
(window as any).__invokes = [];
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: () => ++cb, unregisterCallback: () => {},
  invoke: async (command: string, args: Record<string, any> = {}) => {
    (window as any).__invokes.push({ command, args });
    switch (command) {
      case 'snapshot_since': return { ...db, revision: 1, full: true, hostId: 'offline' };
      case 'updater_state': return { state: 'idle' };
      case 'voice_status': return { ready: true };
      case 'plugin:event|listen': return ++cb;
      case 'respond': return null;
      default: return null;
    }
  },
} });
const { DesktopApp } = await import('../../src/desktop/DesktopApp');
createRoot(document.getElementById('root')!).render(<DesktopApp />);
