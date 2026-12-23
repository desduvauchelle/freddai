// Offline fixture for the "this one" call-focus chip. ?mode=stage|pill|screen &state=thread|locked|none|inactive|unavailable &appearance=dark|light. No mic, account or provider.
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/appearance/appearance.css';
import { CallStage } from '../../src/desktop/CallStage';
import { DashboardCall } from '../../src/desktop/DashboardCall';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { noFocus, type CallFocus } from '../../src/conversation/callFocus';
import type { CallEvent, CallIo, CallSnapshot, VoiceCallController } from '../../src/desktop/voiceCall';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.freddaiTheme = 'freddai';
document.documentElement.dataset.freddaiAppearance = params.get('appearance') || 'dark';
const mode = params.get('mode') || 'stage', state = params.get('state') || 'thread';
const thread: CallFocus = { ...noFocus('home'), state: 'thread', reason: null, threadId: 't1', threadTitle: 'Fix the login redirect on Safari', projectId: 'p', projectName: 'Website' };
const live: CallFocus | null = state === 'none' ? noFocus('home') : state === 'inactive' ? noFocus('app_inactive') : state === 'unavailable' ? null : thread;
const view = { focus: live, locked: state === 'locked' ? thread : null, unavailable: state === 'unavailable' };
const messages: any[] = [{ id: 'u', role: 'user', text: 'Can you check the build?' }, { id: 'a', role: 'assistant', text: 'Sure. The build passes and the tests are green.' }];
const controller = { toggleMute() {}, toggleListenOnly() {}, setSpeak() {}, end() {}, retryFailed() {}, dismissError() {}, stopSpeaking() {}, begin() {} } as unknown as VoiceCallController;
const snapshot = { windowSharing: params.has('sharing') ? { enabled: params.get('sharing') === 'on' } : undefined, active: true, engine: state === 'locked' ? 'speech' : 'listening', error: null, pending: '', speaking: false, muted: false, speak: true, mode: 'queue', startedAt: Date.now() - 83000, levels: Array.from({ length: 24 }, (_, i) => 0.2 + 0.5 * Math.abs(Math.sin(i))) } as unknown as CallSnapshot;
const picker = <button type="button" className="call-stage-button" aria-label="Model" style={{ width: 'auto', borderRadius: 18, padding: '0 14px', height: 36 }}>Codex GPT 6.2</button>;
let emit: (event: CallEvent) => void = () => {};
const io: CallIo = { start: async () => {}, stop: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, setListening: async () => {}, listen: async handler => { emit = handler; return () => {}; } };
(window as unknown as { emit: (e: CallEvent) => void }).emit = e => emit(e);

function Fixture() {
  if (mode === 'pill') return <>
    <div style={{ padding: 16, color: '#ddd' }}>Dashboard content.</div>
    <DashboardCall visible enabled io={io} sendText={async () => {}} view={{ busy: false, messages: [] }}
      callFocus={{ get: () => thread, focus: live, unavailable: state === 'unavailable' }} />
  </>;
  if (mode === 'screen') return <div className="dev-app native-workspace" style={{ height: '100vh' }}>
    <CallStage variant="screen" density="compact" call={controller} snapshot={snapshot} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Master Chief" avatar={null} focus={view}><ThreadTranscript density="compact" messages={messages} /></CallStage>
  </div>;
  return <div className="dev-app native-workspace" style={{ height: '100vh', display: 'flex' }}>
    <section className="thread-detail" style={{ flex: 1 }}>
      <div className="chat-surface" style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div style={{ flex: 1, overflow: 'auto', padding: 16 }}><ThreadTranscript messages={messages} /></div>
        <CallStage variant="composer" call={controller} snapshot={snapshot} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Master Chief" avatar={null} modelPicker={picker} focus={view} />
      </div>
    </section>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
