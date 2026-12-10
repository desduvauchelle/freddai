import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { HomeView } from '../../src/desktop/HomeView';
import { moveProjectToWorkspace } from '../../src/desktop/workspace-order';
import '@freddai/ui/styles.css';
import '../../src/desktop/themes.css';
const initial = [
  { id: 'a', name: 'Work', color: '#888', projects: ['alpha', 'beta'] },
  { id: 'b', name: 'Play', color: '#888', projects: ['alpha', 'gamma'] },
  { id: 'c', name: 'Third', color: '#888', projects: ['alpha'] },
  { id: 'd', name: 'Empty', color: '#888', projects: [] },
];
function Fixture() {
  const [workspaces, setWorkspaces] = useState(initial);
  const projects = ['alpha', 'beta', 'gamma'].map(id => ({ id, name: id, color: '#888', path: '/fixture/' + id, policy: 'inherit', account: null, last: null }));
  return <><button onClick={() => setWorkspaces(initial)}>Reset fixture</button><output data-testid="memberships">{JSON.stringify(workspaces.map(w => w.projects))}</output>
    <HomeView workspaces={workspaces} projects={projects} sessions={[]} accounts={[]} canCreate={false}
      onMoveProjectToWorkspace={(id, target, position, source) => setWorkspaces(old => moveProjectToWorkspace(old, id, target, position, source))}
      resolveLaunch={() => ({ ok: false, reason: 'Offline fixture' })} onOpenThread={() => {}} onAddProject={() => {}} onCreateThread={async () => {}} onRespond={async () => {}} />
  </>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
