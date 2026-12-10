// Offline fixture for inline image/video thumbnails + Download/Share buttons. The Playwright script exposes window.readMediaChunk(href, offset, length).
import { createRoot } from 'react-dom/client';
import { GeneratedFileContext } from '../../src/conversation/GeneratedFile';
import { MessageMarkdown } from '../../src/conversation/MessageMarkdown';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const reader = (href: string, offset: number, length?: number) => (window as unknown as { readMediaChunk: (h: string, o: number, l?: number) => Promise<never> }).readMediaChunk(href, offset, length);
const text = 'Here is the capture:\n\n![Screen capture](</tmp/showandtell-1121/media/clip.mp4>)\n\nAnd a still:\n\n![Still frame](</tmp/showandtell-1121/media/pic.png>)\n';
createRoot(document.getElementById('root')!).render(
  <GeneratedFileContext.Provider value={reader}>
    <div style={{ width: 760, padding: 24, color: 'var(--foreground, #eee)' }}><MessageMarkdown text={text} /></div>
  </GeneratedFileContext.Provider>,
);
