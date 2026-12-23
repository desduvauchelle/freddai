// Offline shared transcript, including a legacy status-only reply and image proof.
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { ThreadLinksContext } from '../../src/conversation/ThreadLinksContext';
import { applyPublishedShowRoutine } from '../../src/conversation/chiefDisplay';

applyPublishedShowRoutine(true);
const root = document.documentElement;
const compact = matchMedia('(max-width: 600px)').matches;
root.dataset.freddaiTheme = 'freddai';
root.dataset.freddaiAppearance = compact ? 'dark' : 'light';
root.classList.toggle('dark', compact);
root.style.colorScheme = root.dataset.freddaiAppearance;
const report = (id: string, title: string, text: string, subject?: string, excerpt?: string) => ({
  id, role: 'assistant', text, callback: { id, targets: [{ thread: id, title, state: 'done', subject,
    trigger: excerpt ? { id: 'request-' + id, author: 'You', excerpt } : undefined }] },
});
const messages = [
  report('venue', 'Compare workshop venues for the January design retreat in San Francisco and Oakland',
    `**STATUS: DONE**\n**RESULT:** Harbor Hall is the least expensive option.\n**PROOF:** Quotes for 30 guests, including lunch.\n![Venue prices](${new URL('./venue-prices.svg', import.meta.url).href})`,
    'Compare the three venues on total cost.', 'Please include catering and parking for all 30 guests, and check which venues are available on January 14.'),
  report('booking', 'Hold the workshop date', '**STATUS: DECISION NEEDED**\n**RESULT:** The free hold expires at noon.\n**PROOF:** The venue confirmed availability.\n**DECIDE:** Reserve Harbor Hall for January 14?',
    'Check the booking deadline.'),
  report('agenda', 'Review the opening session', '**STATUS: NEEDS YOUR CHECK**\n**YOU CHECK:** Play the introduction and check the volume.'),
  report('notes', 'Collect speaker notes', '**STATUS: BLOCKED**'),
];
createRoot(document.getElementById('root')!).render(
  <ThreadLinksContext.Provider value={{ openThread: id => { root.dataset.opened = id; }, threadInfo: () => undefined }}>
    <div className="native-workspace" style={{ background: 'var(--background)', color: 'var(--foreground)', minHeight: '100vh', padding: 16 }}>
      <main style={{ display: 'grid', gap: 12, maxWidth: 680, marginInline: 'auto', gridTemplateColumns: 'minmax(0,1fr)' }}>
        <ThreadTranscript messages={messages} density={compact ? 'compact' : 'comfortable'} masterChief />
      </main>
    </div>
  </ThreadLinksContext.Provider>);
