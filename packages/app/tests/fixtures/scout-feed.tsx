// Offline fixture for the Scout Feed page. ?view=feed (default) | overview | inflow | rules (bucket editor with a Feed step); ?theme=dark; ?w=1100&h=800
import { createRoot } from 'react-dom/client';
import { ScoutApp } from '../../src/desktop/scout/ScoutApp';
import { FIXTURE_NOW, fixtureState } from '../../src/desktop/scout/fixture';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const addr = (name: string, email: string) => ({ name, email });
const me = addr('Denis', 'denis@livecase.example');
// Synthetic UI boundary only: the host answers one archived thread; everything else is empty.
(window as any).__TAURI_INTERNALS__ = { invoke: async (cmd: string, args?: any) => {
  if (cmd === 'scout_mail_thread') {
    const id = args?.params?.message_id ?? 'msg-2';
    return { thread_id: args?.params?.thread_id ?? 'thread-2', subject: 'Your November statement is ready', messages: [{
      id, thread_id: 'thread-2', from: addr('Northwind Bank', 'statements@northwind-bank.example'), to: [me], cc: [], bcc: [], date: Date.now() - 2 * 3600_000,
      subject: 'Your November statement is ready', snippet: 'Your statement closed at $4,218.60', labels: ['INBOX'], attachments: [],
      text: 'Hello Denis,\n\nYour November statement is ready. The closing balance is $4,218.60.\n\nNew recurring charge: CloudNotes, $19.99 per month.\n\nThanks,\nNorthwind Bank',
    }] };
  }
  return '{}';
}, transformCallback: () => 0, metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } }, plugins: {} };

const state = fixtureState();
if (q.get('view') === 'rules') {
  const b = state.buckets.buckets.find(x => x.id === 'b-news')!;
  b.steps = [{ id: 'f1', kind: 'feed', label: 'Show in Feed', tool: 'Scout', detail: 'amounts due, deadlines, anything I need to reply to' }];
}
const w = Number(q.get('w') ?? 1100), h = Number(q.get('h') ?? 800);
createRoot(document.getElementById('root')!).render(
  <div id="host" style={{ width: w, height: h, position: 'relative', display: 'flex', flexDirection: 'column', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif' }}>
    <ScoutApp state={state} now={FIXTURE_NOW} initialView={q.get('view') === 'rules' ? { kind: 'rules', id: 'b-news' } : q.get('view') === 'overview' ? { kind: 'overview' } : q.get('view') === 'inflow' ? { kind: 'inflow_inbox' } : { kind: 'feed' }} />
  </div>);
