// Offline Master Chief transcript replaying the 2026-12-22 handoff: two Claude threads were stopped and their work restarted on Codex LC threads.
// ?case=refused (two `accepted` reviews the host refused: one red line, the Blocked cards stay) | superseded (the host took `superseded`: no red line,
// no card for the stopped threads). ?appearance=light|dark. Synthetic content only; thread ids are the real ones.
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { ThreadLinksProvider } from '../../src/conversation/ThreadLinksContext';

const params = new URLSearchParams(location.search);
const appearance = params.get('appearance') === 'dark' ? 'dark' : 'light';
const superseded = params.get('case') === 'superseded';
const root = document.documentElement;
root.dataset.freddaiAppearance = appearance;
root.dataset.freddaiTheme = 'freddai';
root.classList.toggle('dark', appearance === 'dark');
root.style.colorScheme = appearance;

const PAIRS = [
  { old: '3d3156e1-c071-4b95-af96-d9a93f455310', next: '65a0e3cc-0094-4875-89d1-87079b0a0f0b', todo: '12748332-d6d4-4aaf-80c5-d9b036311873', title: 'Sky Lab and Sky Between Us builds', subject: 'Build Sky Lab alongside the playable game', line: 'Claude stopped and Codex LC took over Ari and Sky Lab work.', tldr: 'Stopped with nothing changed; the cause of the different face is not yet proven or fixed.' },
  { old: '95ecd77b-e385-44b1-bca4-1255d0369835', next: 'daff0e5b-cba9-4d02-b337-7bb9c5923aa0', todo: '8eb6d742-5de3-495d-98e6-0b7afe2929fa', title: 'Unity objective guidance wind gust', subject: 'Guide players to active objectives with wind', line: 'Claude stopped and Codex LC took over wind guidance work.', tldr: 'Stopped cleanly with no changes this round; the twirl timing is not implemented.' },
];
const at = 1797959330000;
const callback = { id: `commander-wake-batch-${PAIRS[0].old}:2026-12-22T17:08:07.830Z,${PAIRS[1].old}:2026-12-22T17:08:08.537Z`,
  targets: PAIRS.map(p => ({ thread: p.old, title: p.title, state: 'done', subject: p.subject, card: { status: 'BLOCKED', decide: 'None from me; the work is reassigned to Codex LC.', tldr: p.tldr } })) };
let n = 0;
const tool = (name: string, args: object, body: object) => ({ id: `tool-${++n}`, role: 'tool', at: at + n, callback, text: JSON.stringify({ type: 'mcpToolCall', id: `call-${n}`, server: 'freddai', tool: name, status: 'completed', arguments: args,
  result: { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, _meta: null }, error: null, durationMs: 54 }) });
const read = (thread: string) => tool('freddai_read_thread', { thread, limit: 20 }, { id: thread, messages: { items: [], total: 20, next_offset: null } });
const REFUSAL = "Cannot accept: the thread's final status card says BLOCKED. Use needs_user and put the question in user_question.";
const review = (p: typeof PAIRS[number]) => superseded
  ? tool('freddai_review_result', { id: p.todo, outcome: 'superseded', superseded_by: p.next, outcome_line: p.line }, { ok: true, outcome: 'superseded', superseded_by: p.next, todo: { id: p.todo, thread: p.old, status: 'dropped' }, report_carried: false })
  : tool('freddai_review_result', { id: p.todo, outcome: 'accepted', outcome_line: p.line, verification: [{ requirement: 'Stop Claude work', status: 'met', evidence: 'Claude reported a clean stop.' }] }, { ok: false, error: REFUSAL });
const messages = [
  { id: 'm1', role: 'user', origin: 'user', at: at - 90_000, text: 'Move the Ari and wind work to Codex LC. Stop the Claude threads.' },
  { id: 'm2', role: 'assistant', at: at - 60_000, text: `Both Claude threads are stopping. Codex LC has [Match Ari in Sky Lab](freddai://thread/${PAIRS[0].next}) and [Restore the Gamer One wind twirl](freddai://thread/${PAIRS[1].next}).` },
  { id: 'wake', role: 'user', origin: 'host', at, callback, text: `Delegated notice (not a user message): these threads finished. Review policy: auto.\n${PAIRS.map(p => `- ${p.title} (thread ${p.old}): done`).join('\n')}` },
  ...PAIRS.flatMap(p => [read(p.old), read(p.next)]),
  ...PAIRS.map(review),
  { id: 'reply', role: 'assistant', at: at + 100, callback, text: superseded ? '' : 'Both Claude threads stopped cleanly and Codex LC has the work.' },
];
const threads = PAIRS.flatMap(p => [{ id: p.old, title: p.title, project: 'p1', status: 'done' }, { id: p.next, title: `${p.subject} (Codex LC)`, project: 'p1', status: 'running' }]);
createRoot(document.getElementById('root')!).render(
  <ThreadLinksProvider threads={threads} projects={[{ id: 'p1', name: 'The Sky Between Us' }]} onOpen={() => {}}>
    <div className="native-workspace" style={{ background: 'var(--background)', color: 'var(--foreground)', minHeight: '100vh', padding: '16px 0' }}>
      <ThreadTranscript messages={messages as never} agentName="Master Chief" masterChief />
    </div>
  </ThreadLinksProvider>);
