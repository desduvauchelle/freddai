// Offline fixture: a thread with running sub-agents and the per-row Stop button. ?theme=dark &state=stopping
import { createRoot } from 'react-dom/client';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import '@freddai/ui/styles.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
document.documentElement.classList.toggle('dark', q.get('theme') === 'dark');
document.documentElement.dataset.freddaiAppearance = q.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const messages = [
  { id: 'u1', role: 'user', text: 'Review the PR with three agents' },
  { id: 'launch', role: 'tool', text: JSON.stringify({ type: 'tool_use', id: 'tu1', name: 'Agent', input: { description: 'Audit auth' } }) },
];
const tasks = [
  { id: 'a1', tool_use_id: 'tu1', description: 'Audit the auth middleware', kind: 'general-purpose', status: 'running' },
  { id: 'a2', description: 'Write migration tests', kind: 'general-purpose', status: 'running' },
  { id: 'a3', description: 'Summarise the diff', status: 'stopped', summary: 'Stopped by you.' },
  { id: 'a4', description: 'Lint the workspace', status: 'completed' },
];
const stop = () => new Promise<void>(() => {});
createRoot(document.getElementById('root')!).render(<div style={{ width: 760, padding: 24, background: 'var(--background, #fff)', color: 'var(--foreground, #111)' }}><ThreadTranscript messages={messages as never} tasks={tasks as never} onStopTask={stop} /></div>);
