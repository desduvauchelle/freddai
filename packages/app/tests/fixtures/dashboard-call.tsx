// Offline layout fixture. No microphone, connected account, or provider access.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DashboardCall } from '../../src/desktop/DashboardCall';
import type { CallEvent, CallIo } from '../../src/desktop/voiceCall';
let emit: (event: CallEvent) => void = () => {};
const io: CallIo = { start: async () => {}, stop: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, setListening: async () => {}, listen: async handler => { emit = handler; return () => {}; } };
function Fixture() {
  const [sent, setSent] = useState<string[]>([]);
  return <>
  <div id="content" style={{ height: 2400, padding: 16, color: '#ddd' }}>Page content that must stay scrollable during a call.</div>
  <button style={{ position: 'fixed', bottom: 10, left: 10 }} onClick={() => emit({ type: 'segment', text: 'Freddy, send a request to say hello to the project Freddy to see if this is working.' })}>Simulate spoken request</button>
  <output aria-label="Sent utterances" style={{ position: 'fixed', top: 60, left: 16, right: 16, overflowWrap: 'anywhere' }}>{sent.join('\n')}</output>
  <DashboardCall visible enabled io={io} sendText={async text => { setSent(previous => [...previous, text]); }} view={{ busy: true, messages: [] }}/>
</>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
