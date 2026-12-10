// Offline fixture for the approval toasts over a fake transcript. ?theme=dark. Buttons: "More requests", "Open details".
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import type { Session } from '../../src/desktop/types';
import { ApprovalToasts, approvalRequests } from '../../src/desktop/notifications/ApprovalToasts';
import { Permission } from '../../src/desktop/AgentRequest';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@freddai/ui/components/dialog';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/desktop.css';

const q = new URLSearchParams(location.search);
document.documentElement.classList.toggle('dark', q.get('theme') === 'dark');
document.documentElement.dataset.freddaiAppearance = q.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';

const base = { project: 'p', account: 'a', status: 'waiting', updated: 1, provider_id: null, messages: [], error: null } as const;
const LONG = 'cd /Users/denisduvauchelle/Documents/code/freddai && pnpm --filter @freddai/app exec vitest run src/desktop/DesktopApp.pending-actions.test.tsx --reporter=verbose && git status --short';
const sessions: Session[] = [
  { ...base, id: 's1', title: 'Fix login bug on the settings page', pending: { id: 1, request_id: 'r1', method: 'item/commandExecution/requestApproval', params: { command: LONG, reason: 'Run the tests', cwd: '/Users/denisduvauchelle/Documents/code/freddai' }, freddai: { asked_at: 1 } } },
  { ...base, id: 's2', title: 'Plan the release', pending: { id: 2, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'b', question: 'Which branch should the release be cut from?', options: [{ label: 'main' }, { label: 'release/1.0' }] }] }, freddai: { asked_at: 2 } } },
];
const extra: Session[] = [3, 4].map(n => ({ ...base, id: `s${n}`, title: `Extra thread ${n}`, pending: { id: n, request_id: `r${n}`, method: 'item/fileChange/requestApproval', params: { reason: 'Write the changelog' }, freddai: { asked_at: n } } }));

function Fixture() {
  const [more, setMore] = useState(false);
  const [details, setDetails] = useState<string | null>(null);
  const [log, setLog] = useState('');
  const all = more ? [...sessions, ...extra] : sessions;
  const open = all.find(s => s.id === details);
  return <div style={{ minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif' }}>
    <header style={{ height: 52, borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', padding: '0 16px', gap: 8 }}>
      <button onClick={() => setMore(m => !m)}>More requests</button>
      <button onClick={() => setDetails('s1')}>Open details</button>
      <span style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '2px 8px' }}>Toolbar button</span>
    </header>
    <main style={{ maxWidth: 720, margin: '0 auto', padding: 24 }}>
      <h1 style={{ fontSize: 20 }}>Fix login bug on the settings page</h1>
      {Array.from({ length: 8 }, (_, i) => <p key={i} style={{ opacity: 0.8, margin: '12px 0' }}>Transcript message {i + 1}: the agent explains what it found and what it plans to change next, long enough to wrap across the full width of the column.</p>)}
      <p data-testid="log">{log}</p>
    </main>
    <ApprovalToasts requests={approvalRequests(all, () => 'codex')} detailsSessionId={details}
      onReply={async (s, allow) => { setLog(`${allow ? 'allowed' : 'declined'} ${s.id}`); }} onDetails={setDetails} onOpenThread={id => setLog(`open ${id}`)} onShowAll={() => setLog('home')} />
    <Dialog open={!!open} onOpenChange={o => { if (!o) setDetails(null); }}>
      <DialogContent className="capture-panel native-dialog" style={{ maxHeight: '80vh', overflowY: 'auto' }}>
        <DialogHeader><DialogTitle>{open?.title}</DialogTitle><DialogDescription className="sr-only">Review and answer this request</DialogDescription></DialogHeader>
        {open?.pending && <Permission pending={open.pending} provider="codex" onReply={async () => { setDetails(null); }} />}
      </DialogContent>
    </Dialog>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
