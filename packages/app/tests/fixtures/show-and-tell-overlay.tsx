// Offline repro: show-and-tell processing (titlebar chip + popover) and notice toasts next to an open right-hand side panel.
// ?panel=board|thread|project|none ; ?theme=dark ; ?stage=transcribing|analyzing|done|error ; ?midopen=1 (seed the job first, open the panel after a tick) ; ?startError=1
import { createRoot } from 'react-dom/client';
import { createShowAndTell } from '../../src/desktop/show-and-tell/showAndTell';
import { ShowAndTellHost, ShowAndTellToaster } from '../../src/desktop/show-and-tell/ShowAndTellHost';
import { TitlebarProcessing } from '../../src/desktop/show-and-tell/TitlebarProcessing';
import { useEffect, useState } from 'react';
import { ThreadSheet } from '../../src/desktop/ThreadSheet';
import { Toaster } from '@freddai/ui/components/sonner';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/show-and-tell/show-and-tell.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/desktop/home.css';
import '../../src/desktop/studio-home.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => null } });
localStorage.removeItem('freddai.thread-sheet.width.v1');

const store = createShowAndTell((async () => []) as never, (async () => () => {}) as never);
const stage = q.get('stage') ?? 'transcribing';
store.applyState({ id: 'j1', phase: stage as never, ...(stage === 'done' ? { session_id: 's1' } : {}), ...(stage === 'error' ? { error: 'Analysis failed: empty response' } : {}) });
if (q.get('startError')) store.applyState({ id: '', phase: 'error', error: 'Show and tell is unavailable.' });
const panel = q.get('panel') ?? 'board';
const db = { accounts: [], projects: [], sessions: [], preferences: {} } as never;
const midopen = q.get('midopen') === '1';

// Same header + body shape as the real board sheet: title, "Chat" button, icon buttons, then clickable content.
function PanelBody() {
  return <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
    <header className="board-view-header" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', height: 52, borderBottom: '1px solid var(--border)' }}>
      <strong style={{ flex: 1 }}>{panel === 'thread' ? 'Fix login bug' : panel === 'project' ? 'Project settings' : 'Focus'}</strong>
      <button className="button button-outline" aria-label="Chat about this board">Chat</button>
      <button aria-label="Open in window">&#x2197;</button><button aria-label="Close panel">&#x2715;</button>
    </header>
    <div style={{ padding: 16, display: 'grid', gap: 10, overflow: 'auto' }}>
      {Array.from({ length: 8 }, (_, i) => <button key={i} className="button button-outline" style={{ justifyContent: 'flex-start', padding: 12 }} data-testid={`panel-row-${i}`}>Panel item {i + 1}: clickable content</button>)}
    </div>
  </div>;
}

function App() {
  // Mid-flow mode: the job exists first, the panel opens after a tick.
  const [panelOpen, setPanelOpen] = useState(!midopen);
  useEffect(() => { if (midopen) { const t = setTimeout(() => setPanelOpen(true), 600); return () => clearTimeout(t); } }, []);
  return <div className="dev-app native-workspace native-macos" style={{ minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)' }}>
    {/* Faithful copy of DesktopApp's titlebar: leading brand, chip slot, then titlebar-actions with the Everything filter, agent pill, stats and quick-action cluster. */}
    <header className="app-titlebar workbench-toolbar native-titlebar" data-testid="titlebar">
      <div className="titlebar-leading">
        <button type="button" className="titlebar-brand titlebar-brand-button" aria-label="Dashboard"><span>fredd<span className="titlebar-brand-a">a</span>i</span></button>
      </div>
      {/* Same slot as DesktopApp: right after TitlebarRecording */}
      <TitlebarProcessing enabled db={db} onOpenThread={() => {}} store={store} />
      <div className="titlebar-actions">
        <div className="titlebar-model-picker">
          <div className="studio-filters" role="group" aria-label="Filter">
            <button type="button" className="studio-select" data-testid="filter-pill" title="Filter by workspace or project">Everything</button>
            <div className="studio-model-picker"><button type="button" className="composer-agent-trigger" data-testid="agent-pill" style={{ width: 190 }}>Claude &middot; RS Luc &middot; Normal</button></div>
          </div>
        </div>
        <span data-testid="intake" style={{ whiteSpace: 'nowrap', padding: '0 8px' }}>Intake</span>
        <span data-testid="stats" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>38 today | 1,844 lifetime</span>
        <button className="button" data-slot="button" data-size="icon" aria-label="Global search">&#x1F50D;</button>
        <div className="titlebar-cluster" role="group" aria-label="Quick actions">
          <button data-slot="button" data-size="icon" aria-label="Call">C</button>
          <button data-slot="button" data-size="icon" aria-label="Record">R</button>
          <button data-slot="button" data-size="icon" aria-label="New thread">+</button>
        </div>
        <button data-slot="button" data-size="icon" aria-label="Settings">S</button>
      </div>
    </header>
    <main style={{ padding: 24 }}><h1 style={{ fontSize: 20 }}>Fix login bug</h1><p style={{ opacity: 0.7 }}>Main content underneath the panel.</p></main>
    {panel !== 'none' && panelOpen && <ThreadSheet kind={panel === 'thread' ? 'thread' : panel === 'project' ? 'project' : 'board'} threadId={panel} onClose={() => {}}>{() => <PanelBody />}</ThreadSheet>}
    {/* Same as DesktopApp: app-wide Toaster plus the dedicated show-and-tell Toaster */}
    <Toaster position="top-right" offset={{ top: 'calc(var(--bar-h, 52px) + 12px)', right: 16 }} />
    <ShowAndTellToaster />
    <ShowAndTellHost enabled db={db} defaultPermission={'ask' as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} />
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
