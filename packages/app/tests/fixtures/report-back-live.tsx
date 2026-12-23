// Renders REAL stored Master Chief messages (fetched from /__chief.json, which the Playwright script routes to a scratch file) through the real ThreadTranscript,
// wrapped like DesktopApp's thread view (.native-workspace > .chat-surface > .chat-transcript-viewport > ScrollArea.chat-transcript) or, with ?mobile, MobileApp's (.companion-body-wrap > ScrollArea.companion-body, density compact).
// ?appearance=light|dark  ?mobile
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/desktop.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/themes-tweakcn.css';
import '../../src/mobile/mobile.css';
import '../../src/mobile/mobile-wide.css';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { ThreadLinksProvider } from '../../src/conversation/ThreadLinksContext';

const q = new URLSearchParams(location.search);
const appearance = q.get('appearance') === 'dark' ? 'dark' : 'light';
const mobile = q.has('mobile');
const root = document.documentElement;
root.dataset.freddaiAppearance = appearance;
root.dataset.freddaiTheme = 'freddai';
root.classList.toggle('dark', appearance === 'dark');
root.style.colorScheme = appearance;

const messages = await (await fetch('/__chief.json')).json();
// Thread chips need the thread list: derive it from the `[title](freddai://thread/<id>)` links in the chief's own messages.
const seen = new Map<string, string>();
for (const m of messages) for (const [, title, id] of String(m.text).matchAll(/\[([^\]]+)\]\(freddai:\/\/thread\/([\w-]+)\)/g)) seen.set(id, title);
const threads = [...seen].map(([id, title]) => ({ id, title, project: 'p1', status: 'done' }));
(window as any).__live = { total: messages.length, hostNotices: messages.filter((m: any) => m.role === 'user' && m.origin === 'host').length, reportBack: messages.filter((m: any) => m.report_back).length };

const transcript = (
  <ThreadLinksProvider threads={threads} projects={[{ id: 'p1', name: 'project' }]} onOpen={() => {}}>
    <ThreadTranscript messages={messages} agentName="Master Chief" density={mobile ? 'compact' : undefined} />
  </ThreadLinksProvider>);
createRoot(document.getElementById('root')!).render(mobile
  ? <div className="companion-body-wrap" style={{ background: 'var(--background)', color: 'var(--foreground)' }}>
      <ScrollArea className="companion-body" viewportProps={{ role: 'region', 'aria-label': 'Conversation messages' }}>{transcript}</ScrollArea></div>
  : <div className="native-workspace" style={{ background: 'var(--background)', color: 'var(--foreground)', minHeight: '100vh', display: 'flex' }}>
      <div className="chat-surface" style={{ flex: 1 }}><div className="chat-transcript-viewport" style={{ flex: 'none' }}>
        <ScrollArea className="min-h-0 flex-1" viewportProps={{ className: 'chat-transcript', role: 'region', 'aria-label': 'Conversation messages' }}>{transcript}</ScrollArea></div></div></div>);
