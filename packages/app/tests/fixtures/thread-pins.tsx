import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConversationActivity } from '../../src/desktop/MascotScenes';
import { ThreadActivity } from '../../src/mobile/ThreadActivity';
import { ProjectThreadList } from '../../src/mobile/ProjectThreadList';
import type { Session } from '../../src/desktop/types';
import type { CompanionThread } from '../../src/mobile/companion';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/mobile/mobile.css';
function Fixture() {
  const [pinned, setPinned] = useState(true);
  const [opened, setOpened] = useState(false);
  const thread = { id: 'proof', project: 'p', title: 'Running thread — pin regression fixture', status: 'running', pinned, updated: 1, messages: [], canReply: true, queued: 0, error: null };
  return <main style={{ padding: 24, maxWidth: 800, margin: 'auto' }}>
    <h1>Thread pin regression proof</h1><p>Real application components. Turn controls disabled; thread running.</p>
    <section aria-label="Desktop"><h2>Desktop conversation</h2><ConversationActivity thread={thread as Session} disabled onTogglePin={setPinned} onStop={() => { throw Error('Unexpected turn action'); }} /></section>
    <section aria-label="Companion"><h2>Companion conversation</h2><ThreadActivity thread={thread as CompanionThread} connection="ok" disabled pending="stop" onTogglePin={setPinned} /></section>
    <section aria-label="Project"><h2>Companion project list</h2><ProjectThreadList project="p" snapshot={{ projects: [], threads: [thread] }} connected onOpen={() => setOpened(true)} onNew={() => {}} onTogglePin={(_, value) => setPinned(value)} /></section>
    <output>{pinned ? 'Pinned' : 'Unpinned'} · {opened ? 'Thread opened' : 'Selection unchanged'}</output>
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
