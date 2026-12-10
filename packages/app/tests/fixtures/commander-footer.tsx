import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { disconnectedClient, type CompanionProject, type CompanionThread } from '../../src/mobile/companion';
import '@freddai/ui/styles.css';
import type { ProactiveReview } from '../../src/conversation/ProactiveReviewCards';
const review = (window as Window & { reviewFixture?: ProactiveReview }).reviewFixture;

const idle = new URLSearchParams(location.search).has('idle');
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
const projectThread: CompanionThread = {
  id: 'delegated', project: 'work', title: 'Review the draft', updated: Date.now(), status: 'running',
  messages: [], canReply: true, queued: 0, error: null, origin: { kind: 'commander', thread: commander.id },
};
const sourceThreads: CompanionThread[] = (review?.cards ?? []).map(card => ({
  ...projectThread, id: card.proof.thread, title: 'Source conversation', status: 'done',
  messages: [{ id: card.proof.message, role: 'user', text: card.proof.quote }],
}));
const unavailable = async (): Promise<never> => { throw new Error('Outside Commander footer fixture'); };

createRoot(document.getElementById('root')!).render(<MobileApp client={{
  ...disconnectedClient,
  async snapshot() {
    return structuredClone({
      projects: [project, { id: 'work', name: 'Work', color: '#aaa', canStart: false }],
      threads: [commander, ...(idle ? [] : [projectThread]), ...sourceThreads],
    });
  },
  commander: {
    async state() {
      return {
        project: { id: project.id, name: project.name, objective: null, account: null, model: null },
        thread_id: commander.id, status: { needs_you: 0, running: idle ? 0 : 1, done_today: 0 },
        proactive_review: review ? structuredClone(review) : undefined,
      };
    },
    reviewAction: review ? async (id, action) => {
      const card = review.cards.find(c => c.id === id);
      if (!card) throw new Error('Unknown fixture suggestion');
      if (action === 'explore') {
        const thread = `explore-${id}`;
        if (!sourceThreads.some(t => t.id === thread)) sourceThreads.push({
          ...commander, id: thread, title: 'Explore suggestion',
          messages: [{ id: 'context', role: 'user', text: `Explore with evidence: ${card.proof.quote}` }],
        });
        return { thread };
      }
      review.cards = review.cards.filter(c => c.id !== id);
      return action === 'create_task' ? { task: id } : {};
    } : undefined,
    async proposals() { return []; },
    async todos() { return []; },
    async notes() { return []; },
    respond: unavailable, saveTodo: unavailable, readNote: unavailable, writeNote: unavailable, deleteNote: unavailable,
  },
  async voice() { return { enabled: true, ready: true }; },
  async transcribeAudio() { return { text: '' }; },
  async attach(file) { return { id: 'file', name: file.name, bytes: file.size, mime: file.type, sha256: 'fixture' }; },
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
