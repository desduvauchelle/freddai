// Offline fixture for Settings > Website logins. ?theme=dark
import { createRoot } from 'react-dom/client';
import { WebsiteLogins } from '../../src/desktop/settings/WebsiteLogins';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
document.documentElement.classList.toggle('dark', q.get('theme') === 'dark');
document.documentElement.dataset.freddaiAppearance = q.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const now = Date.now();
let creds: any[] = [
  { handle: 'cred-a1', label: 'Acme dashboard', origin: 'https://app.acme.com', username_hint: 'd…', has_password: true, selectors: {}, created_at: now, updated_at: now, last_used_at: now - 3600e3, use_count: 12 },
  { handle: 'cred-b2', label: 'Local dev', origin: 'http://localhost:3000', username_hint: '', has_password: false, selectors: {}, created_at: now, updated_at: now, last_used_at: null, use_count: 0 },
];
const ops = ['session_applied', 'submitted', 'origin_mismatch', 'filled', 'failed'].map((state, i) => ({ id: `op${i}`, handle: i % 2 ? 'cred-b2' : 'cred-a1', origin: i % 2 ? 'http://localhost:3000' : 'https://app.acme.com', submit: i !== 3, state, error: state === 'failed' ? 'password field not found' : null, created_at: now, updated_at: now - i * 600e3 }));
// Synthetic UI boundary only. ?empty=1 renders the empty state.
if (q.get('empty')) creds = [];
Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => 1, invoke: async (command: string, args: any) => {
  if (command === 'vault_list') return { credentials: creds };
  if (command === 'vault_operations') return { operations: ops };
  if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
  if (command === 'vault_login_window') return undefined;
  if (command === 'vault_save') { const c = { handle: args.handle ?? `cred-${creds.length + 1}`, label: args.label, origin: args.origin, username_hint: args.username ? args.username[0] + '…' : '', has_password: !!args.password, selectors: {}, created_at: now, updated_at: now, last_used_at: null, use_count: 0 }; creds = [...creds.filter(x => x.handle !== c.handle), c]; return c; }
  if (command === 'vault_delete') { creds = creds.filter(x => x.handle !== args.handle); return { deleted: true, cancelled_operations: 0 }; }
  throw new Error(`Unexpected command: ${command}`);
} } });
createRoot(document.getElementById('root')!).render(<main style={{ maxWidth: 760, margin: 'auto', padding: 24, background: 'var(--background)', color: 'var(--foreground)', minHeight: '100vh' }}><h2>Website logins</h2><WebsiteLogins /></main>);
