// Real CallbackCard (via ThreadTranscript, Master Chief) above the real CallStage composer variant with a failed-speech notice and a call error. Offline, no accounts. ?theme=freddai&appearance=light|dark
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/appearance/appearance.css';
import { CallStage } from '../../src/desktop/CallStage';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { ThreadLinksContext } from '../../src/conversation/ThreadLinksContext';
import type { CallSnapshot, VoiceCallController } from '../../src/desktop/voiceCall';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.freddaiTheme = params.get('theme') || 'freddai';
document.documentElement.dataset.freddaiAppearance = params.get('appearance') || 'dark';
const title = 'Read-only lookup. Denis explicitly requests Pipedrive for this check. Use Ardia profile LIVECASE to verify George booked a meeting with Tony';
const filler: any[] = Array.from({ length: 10 }, (_, i) => ({ id: `f${i}`, role: i % 2 ? 'assistant' : 'user', text: i % 2 ? 'Checked, nothing else changed.' : 'Anything else to run?' }));
const messages: any[] = [...filler,
  { id: 'c1', role: 'assistant', origin: 'host', text: "George's meeting with Tony remains unverified. Ardia couldn't access Pipedrive.",
    callback: { id: 'wake-1', targets: [{ thread: 'work-1', title, subject: 'Check whether George booked a meeting with Tony', state: 'done',
      card: { status: 'BLOCKED', you_check: "Can you open Pipedrive in Ardia's LIVECASE profile and confirm you're signed in?" } }] } }];
const controller = { toggleMute() {}, end() {}, retryFailed() {}, dismissError() {}, stopSpeaking() {}, begin() {} } as unknown as VoiceCallController;
const snapshot = { active: true, engine: 'ready' as any, error: 'Could not send speech: Queue this message to change agents after the current turn.',
  failed: 'For the LiveCase block oversized image thread, can you tell it to give me a screenshot to make sure that the images are loading? I only need like three or four images',
  speaking: false, muted: true, speak: true, mode: 'auto' as any, startedAt: Date.now() - 83000, levels: Array.from({ length: 24 }, () => 0.05) } as unknown as CallSnapshot;
createRoot(document.getElementById('root')!).render(
  <div className="dev-app native-workspace" style={{ height: '100vh', display: 'flex' }}>
    <section className="thread-detail" style={{ flex: 1, minWidth: 0 }}>
      <div className="chat-surface" style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div id="scroller" style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 12 }}>
          <ThreadLinksContext.Provider value={{ openThread() {}, threadInfo: () => undefined }}><ThreadTranscript masterChief messages={messages} active={false} /></ThreadLinksContext.Provider>
        </div>
        <CallStage variant="composer" call={controller} snapshot={snapshot} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Master Chief" avatar={null} />
      </div>
    </section>
  </div>);
