// Real DesktopApp with a mocked Tauri boundary and two projects, for the dashboard project-settings sheet screenshots.
import { createRoot } from 'react-dom/client';
import { empty } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
const db = { ...empty, accounts: [{ id: 'acc', name: 'Offline', provider: 'claude', color: '#777' }],
  projects: [{ id: 'app', name: 'Freddai app', path: '/offline/a', color: '#776655', policy: 'inherit', account: null, last: null, ship_prompt: 'Review the diff, then commit and push.\nKeep it small.', dev_server: { command: 'pnpm dev', port: 1420 } }, { id: 'gamer', name: 'gamer-one', path: '/offline/g', color: '#556677', policy: 'inherit', account: null, last: null }],
  sessions: [], preferences: { ...empty.preferences, last_selected: 'acc' } };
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
