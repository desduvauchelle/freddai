// Offline fixture for the Intake open animation. A recognisable fake dashboard sits behind the real ScoutIntake overlay;
// a stand-in Inflow page is portalled into the overlay's Scout slot. ?theme=dark
import { useRef, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { IntakeButton, ScoutIntake } from '../../src/desktop/intakeDemo/ScoutIntake';
import { InflowCheck } from '../../src/desktop/scout/inflow/InflowCheck';
import { NOW, testCheck, testState } from '../../src/desktop/scout/inflow/test-state';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const dark = new URLSearchParams(location.search).get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const noop = () => {};
const hues = [210, 150, 30, 280, 340, 60];

function App() {
  const [open, setOpen] = useState(false);
  const [draining, setDraining] = useState(false);
  const slot = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => { setHost(slot.current); });
  return <div style={{ minHeight: '100vh', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui' }}>
    <header id="dash-top" style={{ height: 50, display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 20px 0 88px', borderBottom: '1px solid var(--border)' }}>
      <b>Dashboard</b><IntakeButton onOpen={() => { setDraining(false); setOpen(true); }} />
    </header>
    <div id="dash-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 16, padding: 24 }}>
      {Array.from({ length: 16 }, (_, i) => <div key={i} style={{ height: 150, borderRadius: 12, background: `hsl(${hues[i % 6]} 70% 55%)`, color: '#fff', padding: 16, fontWeight: 600 }}>Project card {i + 1}</div>)}
    </div>
    {open && <ScoutIntake slot={slot} draining={draining} close={() => setOpen(false)} />}
    {open && host && createPortal(<div id="fake-inflow" style={{ background: 'var(--background)', height: '100%', overflow: 'auto' }}><InflowCheck state={testState} now={NOW} check={testCheck} onOpenItem={noop} onDecision={noop} onGroupAction={noop} onToggleFollowThrough={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={() => setDraining(true)} /></div>, host)}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
