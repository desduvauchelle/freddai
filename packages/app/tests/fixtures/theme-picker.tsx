// Offline fixture for the Appearance theme picker. ?appearance=dark|light&theme=<id>&width=<px>
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { AppearanceSettings } from '../../src/desktop/AppearanceSettings';
import { isTheme, type Theme } from '../../src/desktop/themes';
import { useBubbleColor } from '../../src/appearance/use-bubble-color';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/desktop.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/themes-tweakcn.css';

const q = new URLSearchParams(location.search);
const appearance = q.get('appearance') === 'light' ? 'light' : 'dark';
const initial = q.get('theme');
document.documentElement.dataset.freddaiAppearance = appearance;
document.documentElement.classList.toggle('dark', appearance === 'dark');
const fontSizes = { sizes: { threads: 13, chat: 14 }, setSize() {}, saved: true } as never;

function Fixture() {
  const [theme, setTheme] = useState<Theme>(isTheme(initial) ? initial : 'freddai');
  const bubble = useBubbleColor();
  document.documentElement.dataset.freddaiTheme = theme;
  return <div style={{ width: Number(q.get('width') ?? 1100), padding: 24, margin: '0 auto', background: 'var(--background)' }}>
    <AppearanceSettings bubble={bubble} fontSizes={fontSizes} appearance={appearance} theme={theme} onChange={setTheme} saved />
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
