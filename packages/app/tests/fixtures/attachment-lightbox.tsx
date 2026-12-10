// Offline fixture: a user-attached image thumbnail that opens the AttachmentLabel preview dialog. The Playwright script mocks preview_attachment.
import { createRoot } from 'react-dom/client';
import { AttachmentLabel } from '../../src/desktop/AttachmentLabel';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/desktop.css';

createRoot(document.getElementById('root')!).render(
  <div style={{ padding: 40, color: 'var(--foreground, #eee)' }}>
    <AttachmentLabel file={{ id: 'a1', name: 'shot.png', mime: 'image/png', bytes: 2048 } as never} />
  </div>,
);
