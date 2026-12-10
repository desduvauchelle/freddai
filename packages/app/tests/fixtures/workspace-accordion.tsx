import { createRoot } from 'react-dom/client';
import { WorkspaceSettings } from '../../src/desktop/WorkspaceSettings';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
document.documentElement.classList.add('dark');
document.documentElement.dataset.freddaiAppearance = 'dark';
document.documentElement.dataset.freddaiTheme = 'neutral';
const names = ['freddai', 'app-factory', 'lucy-site', 'tally', 'billing', 'relay', 'docs', 'mobile'];
const projects = names.map((n, i) => ({ id: `p${i}`, name: n, color: '#888' }));
const workspaces = [
  { id: 'w1', name: 'Freddai', color: '#b59ae9', projects: ['p0', 'p4', 'p5', 'p7'] },
  { id: 'w2', name: 'Clients', color: '#6ec1a0', projects: ['p2', 'p3'] },
  { id: 'w3', name: 'Personal', color: '#e9b36e', projects: ['p6'] },
];
createRoot(document.getElementById('root')!).render(<div style={{ maxWidth: 760, margin: '24px auto', padding: 24 }}><WorkspaceSettings projects={projects} workspaces={workspaces} disabled={false} onSave={async () => true}/></div>);
