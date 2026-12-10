import { createRoot } from 'react-dom/client';
import { HomeView } from '../../src/desktop/HomeView';
import '@freddai/ui/styles.css';
import '../../src/desktop/themes.css';
const workspaces = [
  { id: 'a', name: 'AI Juicing', color: '#888', projects: ['alpha', 'beta', 'old1', 'old2'] },
  { id: 'b', name: 'Play', color: '#888', projects: ['gamma', 'delta'] },
];
const projects = ['alpha', 'beta', 'old1', 'old2', 'gamma', 'delta'].map(id => ({ id, name: id, color: '#888', path: '/fixture/' + id, policy: 'inherit', account: null, last: null, dashboard_hidden: id.startsWith('old') }));
createRoot(document.getElementById('root')!).render(
  <HomeView workspaces={workspaces} projects={projects} sessions={[]} accounts={[]} canCreate={false} onSetProjectHidden={() => {}}
    resolveLaunch={() => ({ ok: false, reason: 'Offline fixture' })} onOpenThread={() => {}} onAddProject={() => {}} onCreateThread={async () => {}} onRespond={async () => {}} />);
