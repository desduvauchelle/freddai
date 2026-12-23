import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { disconnectedClient, type CompanionProject, type CompanionThread } from '../../src/mobile/companion';
import '@freddai/ui/styles.css';

const idle = new URLSearchParams(location.search).has('idle');
const legacyChiefState = (window as Window & { legacyChiefState?: Record<string, unknown> }).legacyChiefState;
const project: CompanionProject = {
  id: 'commander', name: 'Master Chief', kind: 'commander', color: '#999', canStart: true, provider: 'codex',
  assistants: [{ id: 'codex', name: 'Codex', provider: 'codex' }],
};
const commander: CompanionThread = {
  id: 'chief', project: project.id, title: project.name, pinned: false, provider: 'codex', agent: 'codex',
  canReply: true, updated: Date.now(), status: idle ? 'done' : 'running', error: null,
  queued: idle ? 0 : 1, queue: idle ? [] : [{ id: 'q1', prompt: 'Hey, can you check the latest thread?', attachments: 0 }],
  messages: [
    { id: 'u1', role: 'user', text: 'Can you check on the draft from yesterday?' },
    { id: 'a1', role: 'assistant', text: 'I’ll check the draft and confirm where we left off.' },
    { id: 'u2', role: 'user', text: 'Continue' },
    { id: 'a2', role: 'assistant', text: 'I found the latest version. I’ll have the project thread check it against the earlier draft and flag any missing changes.' },
  ],
};
if (legacyChiefState) {
  commander.pending = { id: 7, method: 'item/commandExecution/requestApproval', params: { command: 'ls', cwd: '/tmp' } };
}
const projectThread: CompanionThread = {
  id: 'delegated', project: 'work', title: 'Review the draft', updated: Date.now(), status: 'running',
  messages: [], canReply: true, queued: 0, error: null, origin: { kind: 'commander', thread: commander.id },
};
const unavailable = async (): Promise<never> => { throw new Error('Outside Commander footer fixture'); };

createRoot(document.getElementById('root')!).render(<MobileApp client={{
  ...disconnectedClient,
  async snapshot() {
    return structuredClone({
      projects: [project, { id: 'work', name: 'Work', color: '#aaa', canStart: false }],
      threads: [commander, ...(idle ? [] : [projectThread])],
    });
  },
  commander: {
    async state() {
      return {
        project: { id: project.id, name: project.name, objective: null, account: null, model: null },
        thread_id: commander.id, status: { needs_you: 0, running: idle ? 0 : 1, done_today: 0 },
        ...legacyChiefState,
      };
    },
    async proposals() { return []; },
    async todos() { return []; },
    async notes() { return []; },
    respond: unavailable, saveTodo: unavailable, readNote: unavailable, writeNote: unavailable, deleteNote: unavailable,
  },
  async voice() { return { enabled: true, ready: true }; },
  async transcribeAudio() { return { text: '' }; },
  async attach(file) { return { id: 'file', name: file.name, bytes: file.size, mime: file.type, sha256: 'fixture' }; },
  async respond({ allow }) {
    commander.pending = null;
    commander.messages.push({ id: 'approved', role: 'assistant', text: allow ? 'The command was approved.' : 'The command was declined.' });
    commander.updated++;
  },
  async reply({ prompt, requestId }) {
    commander.messages.push({ id: requestId, role: 'user', text: prompt },
      { id: requestId + '-reply', role: 'assistant', text: 'Here is the next ordinary reply.' });
    commander.updated++;
  },
  async action({ action }) {
    if (action === 'pin' || action === 'unpin') commander.pinned = action === 'pin';
    if (action === 'stop') { commander.status = 'interrupted'; commander.queuePaused = true; }
    commander.updated++;
  },
  async queue({ action, message, prompt }) {
    const item = commander.queue?.find(item => item.id === message);
    if (action === 'edit' && item && prompt) item.prompt = prompt;
    if (action === 'delete' || action === 'steer') commander.queue = commander.queue?.filter(item => item.id !== message);
    commander.queued = commander.queue?.length ?? 0;
    commander.updated++;
  },
}} />);
