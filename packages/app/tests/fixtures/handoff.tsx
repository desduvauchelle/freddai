// Offline fixture for the agent handoff card. ?theme=dark&view=desktop|mobile&reason=captcha|two_factor|login|other
import { createRoot } from 'react-dom/client';
import { ThreadHandoffCard } from '../../src/conversation/ThreadHandoffCard';
import { HandoffChip } from '../../src/conversation/HandoffCard';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const reason = (q.get('reason') || 'captcha') as 'captcha';
const handoff = { id: 'h1', thread: 't1', reason, url: 'https://accounts.example.com/login?next=/billing', created_at: Date.now() - 2 * 60_000, state: 'waiting' as const, note: 'The login page is showing a CAPTCHA I cannot solve. Solve it, then tell me and I will carry on.' };
const width = q.get('view') === 'mobile' ? 390 : 760;
createRoot(document.getElementById('root')!).render(
  <div style={{ width, margin: '0 auto', padding: 16, background: 'var(--background)', color: 'var(--foreground)', minHeight: '100vh', boxSizing: 'border-box', font: '14px system-ui' }}>
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}><strong>Renew the billing plan</strong><HandoffChip /></div>
    <ThreadHandoffCard threadId="t1" handoffs={[handoff]} resolve={async () => {}} />
    <p style={{ opacity: .7 }}>I opened the billing page and started signing in…</p>
  </div>);
