// Offline fixture: the shared companion dashboard with a Pinned group, for visual checks of Pin project.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/mobile/mobile.css';
import { CompanionDashboard } from '../../src/mobile/CompanionDashboard';
import type { CompanionSnapshot } from '../../src/mobile/companion';
function Fixture() {
  const [pinned, setPinned] = useState<string[]>(['b']);
  const snapshot: CompanionSnapshot = {
    projects: [['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma']].map(([id, name]) => ({ id: id!, name: name!, color: '#746ac7', canStart: true, dashboard_pinned: pinned.includes(id!) })),
    workspaces: [{ id: 'w', name: 'Work', color: '#112233', projects: ['a', 'b'] }], threads: [],
  };
  return <main style={{ padding: 16 }}><CompanionDashboard snapshot={snapshot} connected onOpen={() => {}} onNew={() => {}} onMoveProjectWorkspace={() => {}} onSetProjectHidden={() => {}} onSetProjectPinned={(id, p) => setPinned(old => p ? [...old, id] : old.filter(x => x !== id))} /></main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
