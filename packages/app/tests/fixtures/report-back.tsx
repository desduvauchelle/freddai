// Offline Master Chief transcript with host report-back messages and hidden host notices. Synthetic content only.
// ?appearance=light|dark
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { ThreadLinksProvider } from '../../src/conversation/ThreadLinksContext';

const appearance = new URLSearchParams(location.search).get('appearance') === 'dark' ? 'dark' : 'light';
const root = document.documentElement;
root.dataset.freddaiAppearance = appearance;
root.dataset.freddaiTheme = 'freddai';
root.classList.toggle('dark', appearance === 'dark');
root.style.colorScheme = appearance;

const at = 1797391859926;
const report = (id: string, thread: string, mode: string, state: string, text: string) => ({ id: `report-back-${id}:${at}`, role: 'assistant', origin: 'host', at, text, report_back: { kind: 'report_back' as const, thread, todo: id, mode, state } });
const messages = [
  { id: 'm1', role: 'user', origin: 'user', text: 'Draft a reply to the supplier and show it to me here' },
  { id: 'm2', role: 'assistant', text: "On it, I'll report back here when the draft is ready." },
  { id: 'wake1', role: 'user', origin: 'host', text: 'Delegated notice (not a user message): these threads finished. Review policy: auto.\n- Supplier reply draft (thread w-supplier): done' },
  report('t1', 'w-supplier', 'result', 'done', 'Supplier reply draft finished.\nHi team, thanks for the quote. We can accept the revised delivery date of 12 January if the unit price stays as quoted. Could you confirm by Friday?\nfreddai://thread/w-supplier'),
  { id: 'm3', role: 'user', origin: 'user', text: "Check the landing page flow, don't paste details here" },
  { id: 'm4', role: 'assistant', text: "Understood, I'll only tell you when it's ready." },
  { id: 'check1', role: 'user', origin: 'host', text: 'Report-back check (host notice, not a user message): "Landing page flow check" (thread w-landing) is still running 12 minutes after you asked it for the user. Tell the user in ONE short line.' },
  report('t2', 'w-landing', 'status', 'done', 'Landing page flow check is ready in its thread.\nfreddai://thread/w-landing'),
  report('t3', 'w-pricing', 'result', 'interrupted', 'Pricing page review is interrupted; no result yet.\nfreddai://thread/w-pricing'),
];
const threads = [
  { id: 'w-supplier', title: 'Supplier reply draft', project: 'p1', status: 'done' },
  { id: 'w-landing', title: 'Landing page flow check', project: 'p1', status: 'done' },
  { id: 'w-pricing', title: 'Pricing page review', project: 'p1', status: 'interrupted' },
];
createRoot(document.getElementById('root')!).render(
  <ThreadLinksProvider threads={threads} projects={[{ id: 'p1', name: 'Demo project' }]} onOpen={() => {}}>
    <div className="native-workspace" style={{ background: 'var(--background)', color: 'var(--foreground)', minHeight: '100vh', padding: '16px 0' }}>
      <ThreadTranscript messages={messages as never} agentName="Master Chief" />
    </div>
  </ThreadLinksProvider>);
