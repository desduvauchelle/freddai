// ?spoken=1 gives replies a spoken part, ?call=0 shows the plain text thread. ?variant=pane|screen renders the full call stage (transcript scrolls in .call-stage-chat). Offline desktop fixture: thread pane with an active call (stage + minimised strip). No microphone, account or provider.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/appearance/appearance.css';
import { useBubbleColor } from '../../src/appearance/use-bubble-color';
import { CallStage } from '../../src/desktop/CallStage';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import type { CallSnapshot, VoiceCallController } from '../../src/desktop/voiceCall';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.freddaiTheme = params.get('theme') || 'freddai';
document.documentElement.dataset.freddaiAppearance = params.get('appearance') || 'dark';
const messages: any[] = Array.from({ length: Number(params.get('n') || 14) }, (_, i) => i % 2
  ? { id: `m${i}`, role: 'assistant', text: `${params.get('spoken') === '1' ? `<spoken>The build works, reply ${i}.</spoken>\n\n` : ''}Sure. Here is reply ${i}: I checked the build and the tests pass, nothing else needs changing right now.` }
  : { id: `m${i}`, role: 'user', text: `Question ${i}: can you check whether the build still works?` });
const controller = { toggleMute() {}, end() {}, retryFailed() {}, dismissError() {}, stopSpeaking() {}, begin() {} } as unknown as VoiceCallController;
const snapshot: CallSnapshot = { active: true, engine: 'ready' as any, error: null, pending: 'and also run the linter', speaking: false, muted: false, speak: true, mode: 'auto' as any, startedAt: Date.now() - 83000, levels: Array.from({ length: 24 }, (_, i) => (Math.sin(i / 2) + 1) / 8) };

function Fixture() {
  const [muted, setMuted] = useState(false);
  const [inCall, setInCall] = useState(params.get('call') !== '0');
  useBubbleColor();
  const snap = { ...snapshot, muted, pending: undefined as any };
  const c = { ...controller, toggleMute: () => setMuted(m => !m) } as VoiceCallController;
  // The call replaces only the composer; the sidebar, header and transcript stay.
  return <div className="dev-app native-workspace" style={{ height: '100vh', display: 'flex' }}>
    <aside aria-label="Sidebar" style={{ width: 220, padding: 12, borderRight: '1px solid #3d3d48' }}>Sidebar: Master Chief, Fix the build</aside>
    <section className="thread-detail" style={{ flex: 1 }}>
      <h1 className="pane-title" style={{ margin: 0, padding: 12 }}>Master Chief</h1>
      <div className="chat-surface" style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: 1, overflow: 'auto', padding: 16 }}><ThreadTranscript messages={messages} active={params.get('busy') === '1'} /></div>
        {inCall && (params.get('variant') === 'pane' || params.get('variant') === 'screen')
          ? <CallStage variant={params.get('variant') as 'pane' | 'screen'} call={c} snapshot={snap} agentBusy={false} onEnd={() => setInCall(false)} onMinimise={() => {}} agentName="Master Chief" avatar={null}
              modelPicker={<button type="button" className="call-stage-button" aria-label="Model">Model</button>}><ThreadTranscript messages={messages} active={false} /></CallStage>
          : inCall
          ? <CallStage variant="composer" call={c} snapshot={snap} agentBusy={params.get('busy') === '1'} onEnd={() => setInCall(false)} onMinimise={() => {}} agentName="Master Chief" avatar={null}
              modelPicker={<button type="button" className="call-stage-button" aria-label="Model">Model</button>} />
          : <form className="chat-composer"><textarea aria-label="Message agent" placeholder="Message your agent..." /></form>}
      </div>
    </section>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
