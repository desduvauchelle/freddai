// Offline layout fixture: a user bubble sent by voice next to a typed one. No accounts or provider calls.
import { createRoot } from 'react-dom/client';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { VOICE_CALL_SUFFIX } from '../../src/conversation/voiceCallMarkup';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/mobile/mobile.css';
const compact = new URLSearchParams(location.search).has('mobile');
createRoot(document.getElementById('root')!).render(<div className={compact ? '' : 'native-workspace'} style={{height:'100vh'}}><ScrollArea className={compact ? 'companion-body' : undefined} style={{height:'100%'}} viewportProps={{className:'chat-transcript'}}><ThreadTranscript density={compact ? 'compact' : 'comfortable'} messages={[
  {id:'a',role:'user',text:'Typed message, no icon here.'},
  {id:'b',role:'user',text:'Can you check my calendar for tomorrow and tell me if anything clashes?' + VOICE_CALL_SUFFIX},
  {id:'c',role:'assistant',text:'Nothing clashes.'},
]} /></ScrollArea></div>);
