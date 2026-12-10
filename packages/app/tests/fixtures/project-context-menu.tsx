// Offline fixture for the actual shared desktop/browser companion project card.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import { ProjectTile } from '../../src/desktop/ProjectTile';
function Fixture() {
  const [hidden, setHidden] = useState(false);
  return <main style={{ padding: 16, position: 'relative', zIndex: 2 }}>
    <ProjectTile project={{ name: 'Menu fixture', color: '#746ac7', dashboard_hidden: hidden }} hasThreads recent={[{ id: 'fixture', title: 'Surrounding content', status: 'done' }]} actions={null} onOpen={() => {}} onOpenThread={() => {}} onSetHidden={setHidden} />
    <output>{hidden ? 'Project hidden' : 'Project visible'}</output>
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
