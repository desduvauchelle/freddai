import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { disconnectedClient, type CompanionProject, type CompanionThread } from '../../src/mobile/companion';
import '@freddai/ui/styles.css';

// Master Chief below a usage reserve, as the phone sees it. ?state=
//   notice    (default) the host sent the message anyway and left one line of advice;
//   legacy    what a host before the fix left behind: the message held under the long reserve text (iPhone, 2026-12-23 09:04);
//   exhausted every allowed agent is at its real limit: the one case that still waits.
// Synthetic data only: no accounts, no host, no provider.
const state = new URLSearchParams(location.search).get('state') ?? 'notice';
const NOTICE = 'Low usage: LC has 24% left with 20 points held for other work. Sent anyway.';
const TAIL = " It is sent automatically once an allowed agent has room. Resume sends it now on this thread's own agent.";
const LEGACY = `Waiting for usage: every allowed agent is below its reserve: LC has 24% left with 20 points held for other work.${TAIL}`;
const EXHAUSTED = `Waiting for usage: LC is used up until it resets in 3h.${TAIL}`;
const HELD = 'In Freddai, we added a better allocation of usage across agents. How does it decide where a message goes?';
const project: CompanionProject = {
  id: 'commander', name: 'Master Chief', kind: 'commander', color: '#999', canStart: true, provider: 'codex',
  assistants: [{ id: 'codex', name: 'LC', provider: 'codex' }],
};
const held = state !== 'notice';
const chief: CompanionThread = {
  id: 'chief', project: project.id, title: project.name, pinned: false, provider: 'codex', agent: 'codex',
  canReply: true, updated: Date.now(), status: 'done', error: null,
  queued: held ? 1 : 0, queue: held ? [{ id: 'phone:held', prompt: HELD, attachments: 0 }] : [],
  ...(held ? { queuePaused: true, queuePauseReason: 'usage_wait', queueError: state === 'legacy' ? LEGACY : EXHAUSTED } : { queueNotice: NOTICE }),
  messages: [
    { id: 'u1', role: 'user', text: 'Polish Stormhaven and get it ready for the Sky Lab update.' },
    { id: 'a1', role: 'assistant', text: 'Stormhaven polished in place and ready for the single Sky Lab update.' },
    ...(held ? [] : [{ id: 'u2', role: 'user' as const, text: HELD }, { id: 'a2', role: 'assistant' as const, text: 'It reads each allowed agent’s remaining usage and keeps a reserve for scheduled work.' }]),
  ],
};
const unavailable = async (): Promise<never> => { throw new Error('Outside the usage reserve fixture'); };
const sent: string[] = [];
(window as Window & { fixtureSent?: string[] }).fixtureSent = sent;

createRoot(document.getElementById('root')!).render(<MobileApp client={{
  ...disconnectedClient,
  async snapshot() { return structuredClone({ projects: [project], threads: [chief] }); },
  commander: {
    async state() { return { project: { id: project.id, name: project.name, objective: null, account: null, model: null }, thread_id: chief.id, status: { needs_you: 0, running: 0, done_today: 0 } }; },
    async proposals() { return []; },
    async todos() { return []; },
    async notes() { return []; },
    respond: unavailable, saveTodo: unavailable, readNote: unavailable, writeNote: unavailable, deleteNote: unavailable,
  },
  async voice() { return { enabled: false, ready: false }; },
  // The host since the fix: the message goes out at once and the advice stays.
  async reply({ prompt, requestId }) {
    sent.push(prompt);
    chief.messages.push({ id: requestId, role: 'user', text: prompt }, { id: `${requestId}-reply`, role: 'assistant', text: 'Sent on LC.' });
    chief.queueNotice = NOTICE; chief.updated++;
  },
  // Resume: the held message is sent once, on the thread's own agent.
  async queue({ action, message }) {
    const items = chief.queue ?? [];
    if (action === 'resume') { for (const m of items) { sent.push(m.prompt ?? ''); chief.messages.push({ id: m.id, role: 'user', text: m.prompt ?? '' }); } chief.messages.push({ id: 'resumed', role: 'assistant', text: 'Sent after Resume.' }); chief.queue = []; }
    else if (action === 'delete') chief.queue = items.filter(m => m.id !== message);
    chief.queued = chief.queue?.length ?? 0;
    if (!chief.queued) Object.assign(chief, { queuePaused: false, queuePauseReason: null, queueError: null });
    chief.updated++;
  },
}}/>);
