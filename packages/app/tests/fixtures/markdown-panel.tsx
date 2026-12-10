// Offline layout fixture for the Markdown side panel: mocked Tauri invoke, no accounts or providers.
import { createRoot } from 'react-dom/client';
import { MarkdownPanel } from '../../src/desktop/MarkdownPanel';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/desktop/browser.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/desktop/themes-tweakcn.css';
const params = new URLSearchParams(location.search);
const dark = params.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
Object.assign(document.documentElement.dataset, { freddaiAppearance: dark ? 'dark' : 'light', freddaiTheme: 'neutral' });
Object.assign(window, { isTauri: true });
const PATH = '/Users/someone/Library/Mobile Documents/com~apple~CloudDocs/Documents/livecase/deliverables/LiveCase Authoring Source of Truth.md';
const text = `# Source of Truth

A paragraph with a long unbroken URL https://example.com/${'segment/'.repeat(30)}end and a path /Users/someone/Library/Mobile${'Documents'.repeat(12)}/file.md that must wrap.

| Dimension | Claude Code | Hermes | OpenClaw | Today |
| --- | --- | --- | --- | --- |
| Context continuity | Saved sessions, context management and persistent instructions across many runs. | Saved tool-call history with compression and recent exchanges kept verbatim. | Persistent session transcript with serialized ownership and replay. | Main chat reloads messages and bounded details on open. |
| Unbroken | ${'x'.repeat(90)} | b | c | d |

\`\`\`ts
const veryWideLine = "${'0123456789'.repeat(20)}";
\`\`\`

Closing paragraph.
`;
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { transformCallback: () => 0, invoke: async (cmd: string) => cmd === 'markdown_file_read' ? { path: PATH, text, mtime: 1, size: text.length } : null };
createRoot(document.getElementById('root')!).render(<div id="frame" className="dev-app" style={{ background: 'var(--adaptive-background, var(--background))', color: 'var(--adaptive-text, var(--foreground))',  width: 700, height: 760, display: 'flex', flexDirection: 'column', border: '1px solid #888' }}><MarkdownPanel threadId="t" href="deliverables/a.md" onClose={() => {}} /></div>);
