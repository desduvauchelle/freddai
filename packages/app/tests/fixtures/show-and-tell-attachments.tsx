// Offline fixture: a show-and-tell style user message whose text references its own attachments (`![alt](attachment:NN.png)`).
// The browser script stubs the Tauri `preview_attachment` command with generated PNGs.
import { createRoot } from 'react-dom/client';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { AttachmentLabel } from '../../src/desktop/AttachmentLabel';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
document.documentElement.dataset.freddaiAppearance = new URLSearchParams(location.search).get('appearance') === 'light' ? 'light' : 'dark';
document.documentElement.dataset.freddaiTheme = 'neutral';
const scenario = new URLSearchParams(location.search).get('scenario') ?? 'mega';
const file = (n: number) => ({ id: `att-0${n}`, name: `0${n}.png`, mime: 'image/png', bytes: 48_000, sha256: `sha-${n}` });
const mega = {
  id: 'mega', role: 'user' as const, attachments: [1, 2, 3, 4].map(file),
  text: `Show and tell: 4 issues found while walking the Dashboard.\n\n1. Sidebar badge overlaps the project name.\n![item 1](attachment:01.png)\n\n2. Composer loses focus after sending.\n![item 2](attachment:02.png)\n\n3. Settings dialog is clipped at 1280px wide.\n![item 3](attachment:03.png)\n\n4. Empty state shows the wrong illustration.\n![item 4](attachment:04.png)\n\nPlease fix all four and add regression tests.`,
};
const one = {
  id: 'one', role: 'user' as const, attachments: [1, 2].map(file),
  text: `Show and tell item 4: the thread list jumps when a new thread arrives.\n\nBefore the update:\n![item 4](attachment:01.png)\n\nAfter the update:\n![item 4 end](attachment:02.png)`,
};
const missing = {
  id: 'missing', role: 'user' as const, attachments: [file(2)],
  text: `Show and tell item 4: the badge is cut off.\n\n![item 4](attachment:01.png)\n\nThe second screenshot is fine:\n![item 4 end](attachment:02.png)`,
};
const message = scenario === 'one' ? one : scenario === 'missing' ? missing : mega;
createRoot(document.getElementById('root')!).render(<div className="native-workspace" style={{ height: '100vh' }}><ScrollArea style={{ height: '100%' }} viewportProps={{ className: 'chat-transcript' }}>
  <ThreadTranscript messages={[message]} renderAttachment={f => <AttachmentLabel file={f} />} renderAttachmentImage={(f, alt, compact) => <AttachmentLabel file={f} inline={{ alt, compact }} />} />
</ScrollArea></div>);
