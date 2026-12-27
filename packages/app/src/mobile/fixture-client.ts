import { CHIEF_START_MESSAGES, CHIEF_START_THREADS } from './fixture-chief-start';
import { chiefSchedule, chiefScheduleScenario } from './fixture-chief-schedule';
import { fixtureCallProbe, installFixtureCallScript, isFixtureCallScenario } from './fixture-call-script';
import { sampleTokenMaxing } from '../desktop/commander/TokenMaxing.sample';
import type { Attachment, Message } from '../desktop/types';
import { navDiagnostics } from './nav-diagnostics';
import type { Model } from '../desktop/agent-selection';
import type { CompanionClient, CompanionSnapshot, CompanionThread, CommanderClient } from './companion';
import type { ActivityEntry, Proposal, Todo, NoteSummary } from '../desktop/commander/api';
import { normalizeEmailAccounts } from '../desktop/EmailAccountsField';
import { createMockGoogleHost, mockAccounts, mockTriggers } from '../desktop/google-mocks';
import { applyRealShape } from './fixture-real-shape';
import { applyFlickerPopulated } from './fixture-flicker-populated';
import { createScheduleCommand, fixtureSchedules } from './fixture-schedules';
import { createBoardsFixture } from '../boards/boards-fixture';
import { readFixturePdf } from './fixture-pdfs';
import { showAndTellCleanup, showAndTellDelete } from './native-client';
import { clearSnapshotCache } from './snapshot-cache';
import { clearAllViewCaches } from '../cache';
import { nativeViewCacheInvoke } from './local-data';
import { createScoutFixture, SCOUT_FIXTURE_WORKSPACES } from './scout/scout-fixture';
import { stripVoiceCall } from '../conversation/voiceCallMarkup';
import { silentWake } from '../conversation/chiefFixtures';

/**
 * Offline fake Mac for simulator screenshots and UI work. Never imported by device builds:
 * apps/native/src/mobile.tsx loads it only when VITE_COMPANION_FIXTURE === '1'.
 * No network, no accounts, no pairing; start/reply append fake messages locally.
 */
const now = Date.now();
const min = 60_000, hour = 3_600_000, day = 24 * hour;
let seq = 0;
const walks = new Map<string, number>();
/** no-commander: the fake Mac has no Master Chief project, so the Master Chief tab must snap back to Overview with an alert (iOS UnifiedHeaderUITests). */
const noCommanderScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'no-commander';
if (isFixtureCallScenario(import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO)) installFixtureCallScript();
const offlineWalkScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'showandtell-offline';
const OFFLINE_WALK_START = 'fixture.showandtell.offlineStart', OFFLINE_WALK_HELD = 'fixture.showandtell.held', OFFLINE_WALK_MS = 25_000;
const msg = (role: string, text: string): Message => ({ id: `fx-${++seq}`, role, text });

/** Simulator layout checks (`VITE_COMPANION_FIXTURE_LONG_MODEL=1`): Master Chief runs on the catalogue-backed provider with long model names (Claude keeps fixed short aliases, so only a catalogue provider can show a long label). */
/** FAIL_SEND=1: every call-turn submission is rejected with a non-retryable error (the outbox blocks it and the call shows its delivery issue). */
const FAIL_SEND = import.meta.env.VITE_COMPANION_FIXTURE_FAIL_SEND === '1';
const failSend = (): never => { fixtureCallProbe.recordSubmitFailed(); throw new Error('Fixture send rejected: invalid request (VITE_COMPANION_FIXTURE_FAIL_SEND)'); };
const RESPOND_AFTER_MS = Number(import.meta.env.VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS || 0);
const LONG_MODEL_LABELS = import.meta.env.VITE_COMPANION_FIXTURE_LONG_MODEL === '1';
const TRANSCRIBE_MS = Number(import.meta.env.VITE_COMPANION_FIXTURE_TRANSCRIBE_MS || 0);
const TRANSCRIBE_FAIL = import.meta.env.VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL === '1';
const TRANSCRIBE_EMPTY = import.meta.env.VITE_COMPANION_FIXTURE_TRANSCRIBE_EMPTY === '1';
const assistants = [{ id: 'claude-personal', name: 'Personal', provider: 'claude' }, { id: 'codex-work', name: 'Work', provider: 'codex' }];
const projects: CompanionSnapshot['projects'] = [
  { id: 'commander', name: 'Master Chief', color: '#d98a3d', canStart: true, provider: LONG_MODEL_LABELS ? 'codex' : 'claude', resolvedAssistant: LONG_MODEL_LABELS ? 'codex-work' : 'claude-personal', assistants, kind: 'commander', objective: 'Chief of staff: routes work to projects, tracks to-dos and checks results.' },
  { id: 'freddai', name: 'Freddai', color: '#7c6cf0', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants },
  { id: 'lucy-web', name: 'Lucy Web', color: '#2fa37a', canStart: true, provider: 'codex', resolvedAssistant: 'codex-work', assistants },
  { id: 'dormouse-rive', name: 'Dormouse Rive', color: '#e0803c', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants },
  // Freddai has a manager (hidden project, its own chat thread `mgr1`, delegated threads, to-dos, a pending approval and an activity log); Lucy Web and Dormouse Rive have none.
  { id: 'freddai-manager', name: 'Freddai manager', color: '#7c6cf0', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants, kind: 'manager', manages: 'freddai' },
];

const markdown = `I traced the unread badge to the companion snapshot. Here is what I found.

## Root cause

\`readCursor\` is stored per device, but the Mac only reports \`updated\` for threads it has *rendered*. A thread that finished while the window was closed never got a cursor, so it stays unread forever.

### Fix

1. Seed the cursor from \`updated\` when a thread first appears in a snapshot.
2. Persist the cursor after \`respond()\` succeeds, not before.
3. Keep the badge logic pure so it can be unit tested.

\`\`\`ts
export function threadListStatus(
  thread: Pick<Session, 'id' | 'status' | 'updated'>,
  read: Record<string, number>,
): string {
  const seen = read[thread.id] ?? -1;
  return thread.status === 'done' && seen < thread.updated ? 'unread' : thread.status;
}
\`\`\`

And the host side:

\`\`\`rust
fn mark_read(state: &mut ReadState, thread: &str, updated: i64) {
    let entry = state.cursors.entry(thread.to_owned()).or_insert(0);
    *entry = (*entry).max(updated);
}
\`\`\`

| Case | Before | After |
| --- | --- | --- |
| Finished while closed | unread forever | unread once |
| Opened on phone | unread | read |
| Opened on Mac | unread on phone | read everywhere |

> Note: this changes behavior for threads older than a week, which were previously never badged.

- Tests: \`pnpm --filter @freddai/app test\` passes (214 tests)
- Typecheck is clean
- Remaining: confirm on a real device`;

const longTranscript: Message[] = [
  msg('user', 'The unread badge on my phone never clears for threads that finished while my Mac was asleep. Can you find out why?'),
  msg('assistant', 'I will start by finding where the badge is computed and how the read cursor is stored.'),
  msg('tool', 'Grep  threadListStatus  in packages/app/src'),
  msg('tool', 'Read  packages/app/src/desktop/types.ts  (lines 100-140)'),
  msg('tool', 'Read  packages/app/src/mobile/MobileApp.tsx  (lines 30-120)'),
  msg('assistant', 'The status rule is simple and correct. The issue must be what feeds `read`. Checking the host snapshot code.'),
  msg('tool', 'Bash  cargo test -p freddai-host read_state -- --nocapture'),
  msg('tool', 'Edit  crates/host/src/read_state.rs'),
  msg('user', 'Great, go ahead and fix it. Keep the change small.'),
  msg('assistant', markdown),
];

const t = (id: string, project: string, title: string, status: string, ago: number, extra: Partial<CompanionThread> = {}): CompanionThread => ({
  id, project, title, status, updated: now - ago, last_user_message_at: now - ago - 2 * min,
  messages: [msg('user', title), msg('assistant', status === 'running' ? 'Working on it. Reading the relevant files first.' : 'Done. Summary of the change is above.')],
  canReply: true, queued: 0, error: null, provider: projects.find(p => p.id === project)?.provider, ...extra,
});

const threads: CompanionThread[] = [
  t('cmd1', 'commander', 'Commander chat', 'done', 6 * min, { messages: [msg('user', 'What is blocked today?'), msg('assistant', 'Two things need you: the Lucy Web pricing change and the iOS install. Everything else is moving.'),
    msg('user', 'Start with the pricing change. What exactly is waiting on me?'), msg('assistant', 'The dark mode pricing page needs a review. The plan cards look right, but contrast on the Pro card is still unchecked.'),
    msg('user', 'Okay, queue the contrast check and tell me when the iOS install is done.'), msg('assistant', 'Queued. I will say so as soon as the install finishes on your phone.')] }),
  t('mgr1', 'freddai-manager', 'Freddai manager chat', 'done', 9 * min, { messages: [msg('user', 'Give me a status of this project'), msg('assistant', 'Two things are moving and one needs you: the iOS install approval. The read-state fix is running and the dependency audit finished yesterday.')] }),
  t('m1', 'freddai', 'Fix flaky unread badge test', 'running', 2 * min, { origin: { kind: 'commander', thread: 'mgr1' } }),
  // The manager has a thread waiting on the owner: drives the attention dot on the dashboard Manager button (managerWaiting).
  t('mgr2', 'freddai-manager', 'Freddai manager approval', 'waiting', 6 * min, { pending: { request_id: 'req-mgr', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pnpm ios:install' } } } }),
  t('m2', 'freddai', 'Weekly dependency and vulnerability check', 'done', day, { origin: { kind: 'commander', thread: 'mgr1' } }),
  t('c1', 'lucy-web', 'Check the pricing page copy', 'done', 3 * hour, { origin: { kind: 'commander', thread: 'cmd1' } }),
  t('t1', 'freddai', 'Sync read state between Mac and iPhone', 'done', 4 * min, { messages: longTranscript }),
  t('t2', 'freddai', 'Native drawer for thread list', 'running', 20_000, { messages: [msg('user', 'Build a native iOS drawer for the thread list.'), msg('tool', 'Read  MobileApp.tsx'), msg('tool', 'Edit  native-shell.ts'), msg('assistant', 'Wiring the drawer rows to the existing thread model now.')] }),
  t('t3', 'freddai', 'Run the iOS install script on device', 'waiting', 3 * min, {
    pending: { request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pnpm ios:install', description: 'Build, sign and install the companion on the paired iPhone' } } },
    messages: [msg('user', 'Install the latest build on my iPhone.'), msg('assistant', 'I need to run the install script. This builds and installs on your paired device.')],
  }),
  t('t4', 'lucy-web', 'Fix flaky checkout test on Safari', 'failed', 35 * min, { error: 'Agent exited with code 1: test runner timed out after 120s', messages: [msg('user', 'The checkout e2e test fails on Safari about one run in five.'), msg('tool', 'Bash  pnpm test:e2e --project=webkit'), msg('assistant', 'The run stopped before I could finish.')] }),
  // PDF viewer verification: links to the fixture PDFs served by fixture-pdfs.ts.
  t('pdf1', 'freddai', 'PDF viewer samples', 'done', 7 * min, { messages: [msg('user', 'Show me the PDFs'), msg('assistant', 'Here are the files:\n\n- [Quarterly report (12 pages)](/Users/alex/Documents/report-letter-12p.pdf)\n- [Slide deck (6 pages)](/Users/alex/Documents/slides-landscape-6p.pdf)\n- [Broken file](/Users/alex/Documents/corrupt.pdf)')] }),
  t('t5', 'lucy-web', 'Add dark mode to the pricing page', 'done', 2 * hour),
  t('t6', 'lucy-web', 'Audit unused dependencies', 'done', 5 * hour),
  t('t7', 'lucy-web', 'Draft release notes for 2.4', 'done', 26 * hour),
  t('t8', 'dormouse-rive', 'Tune sleeping animation timing', 'running', 90_000),
  t('t9', 'dormouse-rive', 'Export mascot states as Rive file', 'done', 2 * day),
  t('t10', 'dormouse-rive', 'Add confetti on first completed thread', 'done', 3 * day),
  t('t11', 'freddai', 'Queue follow-ups while agent is running', 'running', 8 * min, { queued: 2, queue: [{ id: 'q1', prompt: 'Also update the spec', attachments: 0 }, { id: 'q2', prompt: 'Then run typecheck', attachments: 0 }] }),
  t('t12', 'freddai', 'Refactor settings panel into tabs', 'done', 4 * day),
  // Its connection was removed from the Mac: the host sends the old account id, no provider, canReply false and canSwitchAgent true.
  t('gone1', 'freddai', 'Apple app submission issue', 'done', 5 * day, { agent: 'removed-account', provider: undefined, canReply: false, canSwitchAgent: true, options: { model: 'freddai-level:smart', permission_mode: 'bypass' },
    messages: [msg('user', 'Apple says there is an issue with my submission. Can you check?'), msg('assistant', 'Apple asks for a screen recording captured on a physical device.')] }),
  // A first turn that failed before the thread ever got a provider session (no assistant message, canReply false).
  t('fail1', 'freddai', 'Deep research: failed first turn', 'failed', 6 * day, { agent: 'codex-work', provider: 'codex', canReply: false,
    error: "No available model at this level on this account (it has: gpt-6-luna, gpt-5.6-luna). Pick another level or connection, or choose Custom.",
    options: { model: 'freddai-level:smart', permission_mode: 'bypass' }, messages: [msg('user', 'Deep research: identify likely buyers')] }),
  // A later turn failed after earlier ones succeeded.
  t('fail2', 'freddai', 'Follow-up that failed', 'failed', 6 * day, { agent: 'claude-personal', provider: 'claude', canReply: true, error: 'Agent exited with code 1',
    messages: [msg('user', 'First question'), msg('assistant', 'First answer'), msg('user', 'Second question')] }),
];

// Quote replies (Master Chief): an old long voice-call message, a few exchanges, then a reply that stored BOTH the stale voice-call quote (raw tag in the excerpt)
// and a relevant later quote of a non-adjacent user message. A second reply quotes an id the thread does not have (missing source). The reply shows ONE quote line.
{
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  const VOICE_TAG = '<voice-call>Live voice call. Use Freddy for any spoken self-reference by name, keep replies short and speakable.</voice-call>';
  const voiceText = `Tell the iPhone thread I am back on the network and it can try the reinstall again. ${'Also keep the install log short and only report failures, never the full output. '.repeat(5)}\n\n${VOICE_TAG}`;
  const faqText = 'Please make Lucy follow my existing examples and the verified links instead of inventing a FAQ section. Every demo reply I have is plain, short and has no FAQ at all.';
  const msgId = (id: string, role: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role, text, ...extra });
  chief.messages.push(
    msgId('fx-quote-voice', 'user', voiceText),
    msgId('fx-quote-a1', 'assistant', 'I will tell the iPhone thread to retry the reinstall.'),
    msgId('fx-quote-u2', 'user', 'What is the status of the invoice run?'),
    msgId('fx-quote-a2', 'assistant', 'Checked. The invoice run is fine and nothing needs your attention.'),
    msgId('fx-quote-faq', 'user', faqText),
    msgId('fx-quote-a3', 'assistant', 'I will send the correction to LC Agent and save it for future demo requests.'),
    msgId('fx-quote-u3', 'user', 'Anything else pending on my side?'),
    msgId('fx-quote-a4', 'assistant', 'Only the pricing review.'),
    msgId('fx-quote-tool', 'tool', JSON.stringify({ type: 'tool_use', id: 'use-fx-quote-tool', name: 'Bash', input: { command: 'pnpm test --filter lucy' } }, null, 2)),
    msgId('fx-quote-reply', 'assistant', 'Saved that guidance in LC Agent\u2019s memory and requested a rewrite using your existing examples and verified links.\n\n[Review Latest Lucy Email Reply](freddai://thread/c1)\n\nNothing has been sent.', { quotes: [
      { id: 'fx-quote-voice', author: 'user', excerpt: `${voiceText.slice(0, 120)} ${VOICE_TAG.slice(0, 60)}…` },
      { id: 'fx-quote-faq', author: 'user', excerpt: faqText },
    ] }),
    msgId('fx-quote-gone-reply', 'assistant', 'Following your earlier rule, I left the FAQ out of the draft.', { quotes: [{ id: 'fx-quote-gone', author: 'user', excerpt: 'Please remember that demo replies must never include a FAQ section.' }] }),
  );
}

const threadSheetStackScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'thread-sheet-stack';
if (threadSheetStackScenario) {
  const links = [
    ['t1', 't5', 'Open linked conversation'],
    ['t5', 't6', 'Open third conversation'],
    ['t6', 't7', 'Open fourth conversation'],
    ['cmd1', 'c1', 'Open Chief task'],
    ['mgr1', 'm1', 'Open manager task'],
  ];
  for (const [from, to, label] of links) {
    const thread = threads.find(thread => thread.id === from)!;
    thread.messages = [...thread.messages, msg('assistant', `[${label}](freddai://thread/${to})`)];
  }
  // Workspace pane Threads cards (split view): one delegated thread per status colour, with a long "working on now" line that must truncate.
  // Transcripts are not shipped for unopened threads in this scenario, so the line comes from the host's row summary, like on a real phone.
  const delegated = { origin: { kind: 'commander', thread: 'cmd1' } };
  const row = (replies: number, last: string, first: string) => ({ message_count: replies * 2, user_message_count: replies, first_user_text: first, last_assistant_text: last, last_message_at: now });
  threads.push(
    t('pc1', 'lucy-web', 'Redesign the pricing page', 'running', 20_000, { ...delegated, summary: row(3, 'Adding the annual billing toggle to all three plan cards and rechecking the contrast of the Pro card in dark mode before the copy review starts', 'Redesign the pricing page') }),
    t('pc2', 'freddai', 'Ship the iOS build', 'waiting', 3 * min, { ...delegated, summary: row(2, 'Which signing team should the new device be registered under?', 'Ship the iOS build') }),
    t('pc3', 'lucy-web', 'Import the old blog posts', 'failed', 12 * min, { ...delegated, error: 'The agent stopped: usage limit reached', summary: row(2, 'Stopped at post 41 of 120: the usage limit was reached.', 'Import the old blog posts') }),
  );
  threads.find(thread => thread.id === 'c1')!.summary = row(1, 'Done. Summary of the change is above.', 'Check the pricing page copy');
  // Keep the parent link mid-transcript so the swipe test can measure a real scroll offset.
  const parent = threads.find(thread => thread.id === 't1')!;
  parent.pinned = true;
  parent.messages.push(msg('assistant', Array.from({ length: 22 }, (_, index) => `Review item ${index + 1}`).join('\n\n')));
  // Master Chief gets enough history after its thread link that the chat must be scrolled up to reach it (RootThreadSheetDismissUITests).
  const chiefFx = threads.find(thread => thread.id === 'cmd1')!;
  for (let i = 1; i <= 24; i++) chiefFx.messages.push(msg(i % 2 ? 'user' : 'assistant', `Master Chief history line ${i}. ${'Lorem ipsum dolor sit amet. '.repeat(3)}`));
}

/** board-return (BoardReturnUITests): a board link in the middle of a long Master Chief chat and of thread t1, so closing the board must bring back a real scroll offset. */
if (import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'board-return') {
  for (const [id, label] of [['cmd1', 'Chief board link'], ['t1', 'Thread board link']]) {
    const thread = threads.find(thread => thread.id === id)!;
    thread.pinned = true;
    thread.messages = [...thread.messages, msg('assistant', `[${label}](freddai://board/fx-board-global)`)];
    for (let i = 1; i <= 24; i++) thread.messages.push(msg(i % 2 ? 'user' : 'assistant', `${label} history line ${i}. ${'Lorem ipsum dolor sit amet. '.repeat(3)}`));
  }
}

/**
 * chief-hidden-burst (the blank Master Chief of 2026-12-21): Master Chief holds 120 lines of real conversation, then three silent wake turns (a hidden host
 * notice, a hundred tool rows and an empty reply each). The fake Mac behaves like the real one for it: an open thread carries only its newest 40 messages
 * with a `historyBefore` cursor, and `history` pages the rest 60 at a time. Before the fix the chat opened blank over "Load older messages".
 */
const chiefHiddenBurstScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-hidden-burst';
const OPEN_WINDOW = 40, HISTORY_PAGE = 60;
if (chiefHiddenBurstScenario) {
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  chief.messages = [];
  for (let i = 1; i <= 120; i++) chief.messages.push(i % 2 ? { ...msg('user', `Burst history line ${i}, asked by the owner.`), origin: 'user' } : msg('assistant', `Burst history line ${i}. ${'The answer stays in the chat. '.repeat(3)}`));
  for (const target of ['c1', 't1', 't5']) chief.messages.push(...silentWake(target));
}
/**
 * long-history (repeated "Load older messages", 2026-12-24): Master Chief holds 25 blocks of 20 conversation lines and one silent wake turn (~100 rows the chat
 * never draws), about 3,000 messages, and the project thread t1 holds 900 plain lines, so neither runs out while a test scrolls. Master Chief pages answer
 * in 250 ms, t1 pages in 2.5 s (a slow relay). A one-line counter on screen carries what the UI test reads: requests, most in flight at once, scroll events.
 */
const longHistoryScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'long-history';
if (longHistoryScenario) {
  const line = (kind: string, i: number) => i % 2 ? { ...msg('user', `${kind} line ${i}, asked by the owner.`), origin: 'user' as const } : msg('assistant', `${kind} line ${i}. ${'The answer stays in the chat. '.repeat(3)}`);
  const chief = threads.find(thread => thread.id === 'cmd1')!, plain = threads.find(thread => thread.id === 't1')!;
  chief.messages = [];
  for (let i = 1; i <= 500; i++) { chief.messages.push(line('Long history', i)); if (i % 20 === 0 && i < 500) chief.messages.push(...silentWake('c1')); }
  plain.messages = Array.from({ length: 900 }, (_, i) => line('Thread history', i + 1));
}
const historyCount = { requests: 0, inFlight: 0, overlap: 0, scrolls: 0 };
const showHistoryCount = () => {
  let el = document.getElementById('fixture-history-count');
  if (!el) {
    el = document.createElement('div'); el.id = 'fixture-history-count';
    el.style.cssText = 'position:fixed;left:4px;top:45%;z-index:99999;font:9px monospace;pointer-events:none;background:#000;color:#fff';
    document.body.append(el);
    window.addEventListener('scroll', () => { historyCount.scrolls++; }, { capture: true, passive: true });
    setInterval(showHistoryCount, 250);
  }
  // Distance from the end of the conversation: a page landing above the reader must not change it.
  const view = [...document.querySelectorAll('[data-slot="scroll-area-viewport"], .thread-conversation-scroll')].find(v => v.querySelector('.companion-history-load'));
  const text = `history requests=${historyCount.requests} overlap=${historyCount.overlap} scrolls=${historyCount.scrolls} bottom=${view ? Math.round(view.scrollHeight - view.scrollTop) : 0}`;
  if (el.textContent !== text) el.textContent = text;
};
if (longHistoryScenario) { if (document.body) showHistoryCount(); else document.addEventListener('DOMContentLoaded', showHistoryCount); }
const pagedScenario = chiefHiddenBurstScenario || longHistoryScenario;
/** What the Mac sends for an open thread: everything, or (chief-hidden-burst, long-history) the newest window plus the cursor older pages start from. */
const openWindow = (thread: CompanionThread): Pick<CompanionThread, 'messages' | 'historyBefore'> => {
  if (!pagedScenario || thread.messages.length <= OPEN_WINDOW) return { messages: [...thread.messages] };
  const start = thread.messages.length - OPEN_WINDOW;
  return { messages: thread.messages.slice(start), historyBefore: thread.messages[start].id };
};

/**
 * chief-connector-outage (iPhone, 2026-12-21 21:36): an internal Master Chief review turn failed because the connected-services provider
 * answered HTTP 500 while the turn was being launched. `=raw` keeps the host's old raw error text (the screenshot); the default is what the
 * host stores since the fix: the turn runs without the services and the chat carries one plain notice.
 */
const connectorOutageScenario = (import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO || '').startsWith('chief-connector-outage');
let outageRetried = false;
export const RAW_CONNECTOR_ERROR = 'Service connectors (composio) unavailable: composio: GET /connected_accounts -> HTTP 500: {"error":{"message":"Failed to fetch API key information from DB","code":809,"slug":"APIKey_InternalServerError","status":500,"request_id":"93480f4d-07a6-45f5-ba0d-62be20ae6f5a","suggested_fix":"Please retry the request. If the issue persists, contact support."}}';
if (connectorOutageScenario) {
  const raw = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-connector-outage=raw';
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  for (let i = 1; i <= 14; i++) chief.messages.push(i % 2 ? { ...msg('user', `Outage history line ${i}, asked by the owner.`), origin: 'user' } : msg('assistant', `Outage history line ${i}. ${'The answer stays in the chat. '.repeat(3)}`));
  chief.messages.push({ ...msg('user', 'Freddai is showing me a blank screen when I load the master chief'), origin: 'user' }, msg('assistant', 'Investigating now. [Master Chief blank screen fix](freddai://thread/t1)'));
  const wake = silentWake('c1', 2);
  if (raw) {
    // The launch failed before the model ran: only the hidden wake input was stored.
    chief.messages.push(wake[0]);
    Object.assign(chief, { status: 'failed', agent: 'codex-work', provider: 'codex', error: RAW_CONNECTOR_ERROR, options: { model: 'freddai-level:fast', permission_mode: 'ask' } });
  } else {
    chief.messages.push(...wake, { ...msg('user', 'Game status update please'), origin: 'user' },
      { id: 'fx-outage-notice', role: 'notice', text: 'Connected services are temporarily unavailable (Composio, HTTP 500). This chat still works. Anything that needs mail, calendar or another connected service will fail until the service recovers.' },
      msg('assistant', 'Three of four builds have succeeded. Mail and calendar are unreachable right now, so I left the inbox check out.'));
    Object.assign(chief, { status: 'done', agent: 'codex-work', provider: 'codex', options: { model: 'freddai-level:fast', permission_mode: 'ask' } });
  }
}

/**
 * chief-usage-reserve (iPhone, 2026-12-23 09:04): the owner's message to Master Chief sat in a paused queue ("Waiting for usage: every allowed
 * agent is below its reserve: LC has 23% left with 25 points held for other work") under a panel that pushed the queued message out of view.
 * The fake Mac answers like the host since the fix: a message goes out at once and the thread carries one line of advice (`queueNotice`).
 * A message containing "used up" plays the one case that still waits: every allowed agent at its real limit. Resume then sends it.
 */
const usageReserveScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-usage-reserve';
export const USAGE_NOTICE = 'Low usage: LC has 23% left with 25 points held for other work. Sent anyway.';
export const USAGE_EXHAUSTED = "Waiting for usage: LC is used up until it resets in 3h. It is sent automatically once an allowed agent has room. Resume sends it now on this thread's own agent.";
if (usageReserveScenario) {
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  chief.messages.push({ ...msg('user', 'In Freddai, we added a better allocation of usage across agents. How does it decide where a message goes?'), origin: 'user' },
    msg('assistant', 'It reads each allowed agent\u2019s remaining usage and keeps a reserve for scheduled work. Your own messages to me go out anyway; the reserve only holds back automatic work.'));
  Object.assign(chief, { status: 'done', agent: 'codex-work', provider: 'codex', options: { model: 'freddai-level:fast', permission_mode: 'ask' }, queueNotice: USAGE_NOTICE });
}

/**
 * chief-launch-retry (iPhone, 2026-12-24 08:57): one project launch that Master Chief had to try three times (a usage refusal, a
 * request-id conflict, then the start) showed two "Task did not start" cards above the started one. Placeholder text only.
 * The transcript also carries a different task that never started: that one must keep its card and reason.
 */
const launchRetryScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-launch-retry';
export const LAUNCH_REFUSED = 'Not started: no allowed agent has a recent usage reading above its reserve';
if (launchRetryScenario) {
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  const start = (id: string, input: Record<string, unknown>, payload: Record<string, unknown>) => [
    { id: `fx-launch-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_use', id: `launch-${id}`, name: 'mcp__freddai__freddai_start_task', input }) },
    { id: `fx-launch-${id}-result`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: `launch-${id}`, is_error: payload.ok === false, content: [{ type: 'text', text: JSON.stringify(payload) }] }) },
  ] as Message[];
  const prompt = 'Keep the scroll position when older history loads in a thread.';
  chief.messages.push({ ...msg('user', 'Start a task to fix history scrolling, and one to rebuild the docs site.'), origin: 'user' },
    ...start('a', { project: 'p1', prompt, request_id: 'history-scroll' }, { ok: false, error: LAUNCH_REFUSED }),
    msg('assistant', 'Automatic routing found no agent with room. Trying a named account.'),
    ...start('b', { project: 'p1', prompt, request_id: 'history-scroll', account: 'codex-work' }, { ok: false, error: 'request_id was already used with different arguments' }),
    msg('assistant', 'That request id was taken. Sending it once more.'),
    ...start('c', { project: 'p1', prompt, request_id: 'history-scroll-2', account: 'codex-work' }, { thread: 't1', project: 'p1', title: 'Fix history scrolling' }),
    ...start('d', { project: 'p1', prompt: 'Rebuild the docs site from the new landing design.' }, { ok: false, error: LAUNCH_REFUSED }),
    msg('assistant', 'History scrolling is started: [Fix history scrolling](freddai://thread/t1). The docs rebuild did not start, because no allowed agent has room right now.'));
  Object.assign(chief, { status: 'done' });
}

/**
 * chief-start (2026-12-26): the recorded end-to-end run of scripts/tests/chief-start. A start without a project lands in Freddai on the
 * first call, a reused request id is retried once by the host, and a start on a removed agent fails twice and keeps its card.
 */
if (import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-start') {
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  threads.push(...CHIEF_START_THREADS.map(started => t(started.id, 'freddai', started.title, 'running', 1000)));
  Object.assign(chief, { status: 'done', messages: [...CHIEF_START_MESSAGES] });
}

/**
 * chief-access-mode (iPhone, 2026-12-23): Full access the owner picked for Master Chief kept going back to "Ask for approval".
 * The fake Mac answers like the host since the fix, and keeps its state in localStorage because the real Mac outlives a phone relaunch:
 * a pick is stored at once (`setPermissionMode`); every message moves Master Chief to the other agent, as usage routing does
 * (Claude, Codex, Claude, ...); on Codex a chief only asks, so Full access is held and comes back on Claude; an explicit Ask stays Ask.
 * Each answer names the agent, the mode it ran in and the mode the reply carried ("no access mode" = the phone did not echo one).
 * A message "reset access fixture" puts the Mac back on Claude with Ask.
 */
/**
 * settings-usage: Settings > Usage with every kind of account reading the Mac can publish. Placeholder accounts only.
 * The failing account's raw error carries a fake token on purpose: the section must never show raw provider errors.
 */
const settingsUsageScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'settings-usage';
export const SETTINGS_USAGE_FAKE_SECRET = 'sk-fixture-NOT-A-REAL-TOKEN';
export function settingsUsageFixture(now = Date.now()): Pick<CompanionSnapshot, 'accounts' | 'productUsage'> {
  // The real Mac re-reads every 120 s; stepping the clock the same way keeps the snapshot revision still in between.
  const checked = Math.floor(now / 120000) * 120000, hour = 3600, at = Math.floor(checked / 1000);
  const rows: (NonNullable<CompanionSnapshot['productUsage']>[number] & { disabled?: boolean })[] = [
    { id: 'claude-personal', name: 'Personal', provider: 'claude', color: '#d97757', usage: { checked_at: checked, windows: [
      { label: 'Session', window: 'session', used_percent: 39, resets_at: at + 3 * hour },
      { label: 'All models', window: 'weekly', used_percent: 12, resets_at: at + 4 * 24 * hour },
      { label: 'Fable only', window: 'weekly', used_percent: 60, resets_at: at + 4 * 24 * hour }] } },
    { id: 'codex-work', name: 'Work', provider: 'codex', color: '#10a37f', error: 'usage request timed out', usage: { checked_at: checked - 3 * hour * 1000, windows: [
      { label: 'Session', window: 'session', used_percent: 77, resets_at: at + 2 * hour },
      { label: 'Weekly', window: 'weekly', used_percent: 88, resets_at: at + 2 * 24 * hour }] } },
    { id: 'claude-team', name: 'Team', provider: 'claude', color: '#b4543a', error: 'Sign-in expired. Sign in again on this Mac.', usage: null },
    { id: 'copilot-side', name: 'Side projects', provider: 'copilot', color: '#6e7781', error: `usage request failed: HTTP 500 {"authorization":"Bearer ${SETTINGS_USAGE_FAKE_SECRET}"}`, usage: null },
    { id: 'antigravity-lab', name: 'Lab', provider: 'antigravity', color: '#4285f4', usage: null, error: null },
    { id: 'codex-old', name: 'Old plan', provider: 'codex', color: '#0b7a5e', disabled: true, usage: { checked_at: checked, windows: [
      { label: 'Session', window: 'session', used_percent: 100, resets_at: at + hour },
      { label: 'Weekly', window: 'weekly', used_percent: null as unknown as number, resets_at: null }] } },
    { id: 'ollama-local', name: 'Local', provider: 'ollama', color: '#8a8a8a', usage: null },
    { id: 'openrouter-main', name: 'Router', provider: 'openrouter', color: '#6467f2', usage: null },
  ];
  return { accounts: rows.map(({ id, name, provider, disabled }) => ({ id, name, provider, disabled })), productUsage: rows.map(({ disabled: _disabled, ...row }) => row) };
}

// finished-card: thread t2 is a finished thread whose card has no request line. As in a long turn, the user message is outside the window and the host sends it as `request`.
if (import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'finished-card') Object.assign(threads.find(thread => thread.id === 't2')!, { status: 'done', messages: [
  { ...msg('assistant', 'The badge now clears on both devices as soon as the thread is opened.\n\n- **Cause:** the Mac re-sent the old unread count after a reconnect.\n- **Fix:** the newest read time wins.\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** Opening a thread on the phone clears its badge everywhere, and it stays cleared.'), request: 'Stop the read badge from coming back after I open a thread on my phone.' },
] });
if (chiefScheduleScenario) Object.assign(threads.find(thread => thread.id === 'cmd1')!, { status: 'done', messages: chiefSchedule.launch() });

/** agent-picker: "Choose assistant" with every kind of row: current, 2h old, session used up, signed out, no reading yet, unlimited. Placeholder accounts only. */
const agentPickerScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'agent-picker';
export function agentPickerFixture(now = Date.now()): NonNullable<CompanionSnapshot['productUsage']> {
  const checked = Math.floor(now / 120000) * 120000, hour = 3600, at = Math.floor(checked / 1000);
  const week = (used: number, hours: number) => ({ label: 'All models', window: 'weekly' as const, used_percent: used, resets_at: at + hours * hour });
  return [
    { id: 'claude-personal', name: 'Personal', provider: 'claude', color: '#d97757', usage: { checked_at: checked, windows: [week(12, 98)] } },
    { id: 'claude-studio', name: 'Studio', provider: 'claude', color: '#c2527a', error: 'usage request timed out', usage: { checked_at: checked - 2 * hour * 1000 - 60000, windows: [week(43, 50)] } },
    { id: 'claude-team', name: 'Team', provider: 'claude', color: '#8a63d2', usage: { checked_at: checked, windows: [{ label: 'Session', window: 'session', used_percent: 100, resets_at: at + 2 * hour }, week(35, 74)] } },
    { id: 'codex-work', name: 'Work', provider: 'codex', color: '#10a37f', usage: { checked_at: checked, windows: [week(94, 20)] } },
    { id: 'codex-side', name: 'Side projects', provider: 'codex', color: '#3b82c4', error: 'Sign-in expired. Sign in again on this Mac.', usage: null },
    { id: 'antigravity-lab', name: 'Lab', provider: 'antigravity', color: '#4285f4', usage: null, error: null },
    { id: 'ollama-local', name: 'Local', provider: 'ollama', color: '#8a8a8a', usage: null },
  ];
}

const accessScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-access-mode';
const ACCESS_KEY = 'freddai.fixture.chief-access';
type AccessState = { agent: 'claude-personal' | 'codex-work'; mode: 'ask' | 'bypass'; held: boolean };
export const accessFixture = {
  load(): AccessState { try { const v = JSON.parse(localStorage.getItem(ACCESS_KEY) || 'null'); if (v && (v.agent === 'claude-personal' || v.agent === 'codex-work')) return v; } catch { /* fresh state */ } return { agent: 'claude-personal', mode: 'ask', held: false }; },
  save(state: AccessState) { localStorage.setItem(ACCESS_KEY, JSON.stringify(state)); },
  /** The host's rule (`settle_full_access_hold`): a held choice returns on Claude; Full access on a Codex chief is held and the thread asks. */
  settle(state: AccessState): AccessState {
    if (state.held && state.agent === 'claude-personal') return { ...state, mode: 'bypass', held: false };
    if (state.agent === 'codex-work' && state.mode === 'bypass') return { ...state, mode: 'ask', held: true };
    return state;
  },
  /** The owner's switch (`set_permission_mode`): Full access on Codex is held, not refused; any explicit pick replaces a held choice. */
  pick(state: AccessState, mode: 'ask' | 'bypass'): AccessState { return accessFixture.settle({ ...state, mode, held: false }); },
  /** A reply: a carried Full access replaces a held choice, a carried Ask while held is an echo and changes nothing; then the agent switches. */
  reply(state: AccessState, carried: 'ask' | 'bypass' | null | undefined): AccessState {
    const chosen = carried === 'bypass' ? { ...state, mode: 'bypass' as const, held: false } : carried === 'ask' && !state.held ? { ...state, mode: 'ask' as const } : state;
    return accessFixture.settle({ ...chosen, agent: chosen.agent === 'claude-personal' ? 'codex-work' : 'claude-personal' });
  },
  apply(th: CompanionThread, state: AccessState) {
    Object.assign(th, { agent: state.agent, provider: state.agent === 'codex-work' ? 'codex' : 'claude', options: { model: 'freddai-level:fast', permission_mode: state.mode, full_access_held: state.held } });
  },
};
if (accessScenario) {
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  Object.assign(chief, { status: 'done' });
  accessFixture.apply(chief, accessFixture.load());
}

/**
 * chief-context: a long Master Chief conversation whose context Freddai manages quietly. The stored history still holds the
 * "Conversation compacted automatically." notices older hosts wrote (never shown) and one compaction that failed (shown). The fake Mac
 * answers like the host since the change: every message goes out at once; every third turn starts a fresh provider session seeded with
 * the open to-dos and the last messages, which shows as nothing at all. Each answer names the previous message (a recent reference) and
 * the open to-do. Sent turns are kept in localStorage because the real Mac outlives a phone relaunch; "reset context fixture" clears them.
 */
const contextScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-context';
const CONTEXT_KEY = 'freddai.fixture.chief-context';
export const ROUTINE_COMPACTION = 'Conversation compacted automatically.';
export const FAILED_COMPACTION = 'Codex did not confirm automatic context compaction.';
export const contextFixture = {
  load(): string[] { try { const v = JSON.parse(localStorage.getItem(CONTEXT_KEY) || '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string') : []; } catch { return []; } },
  save(turns: string[]) { localStorage.setItem(CONTEXT_KEY, JSON.stringify(turns)); },
  /** The answer to turn `n` (1-based): at once, on a fresh session every third turn, with the previous message and the open to-do carried over. */
  answer(turns: readonly string[], n: number): string {
    const previous = n > 1 ? `Before this you said "${turns[n - 2]}".` : 'This is the first new message.';
    return `Turn ${n} answered at once${n % 3 === 0 ? ' on a fresh session' : ''}. ${previous} Still open: Plan the 2.4 release notes.`;
  },
  history(): Message[] {
    const out: Message[] = [];
    for (let i = 1; i <= 160; i++) {
      // Stable ids: the phone's cached transcript and a relaunched fake Mac must agree on which message is which.
      out.push(i % 2 ? { id: `fx-ctx-${i}`, role: 'user', text: `Context history line ${i}, asked by the owner.`, origin: 'user' } : { id: `fx-ctx-${i}`, role: 'assistant', text: `Context history line ${i}. ${'The answer stays in the chat. '.repeat(2)}` });
      if (i % 30 === 0) out.push({ id: `fx-compact-${i}`, role: 'notice', text: ROUTINE_COMPACTION });
    }
    out.push({ id: 'fx-compact-failed', role: 'notice', text: FAILED_COMPACTION }, { id: 'fx-compact-last', role: 'notice', text: ROUTINE_COMPACTION });
    return out;
  },
  turn(turns: readonly string[], n: number): Message[] {
    return [{ id: `fx-ctx-turn-${n}-user`, role: 'user', text: turns[n - 1], origin: 'user' }, ...(n % 3 === 0 ? [{ id: `fx-compact-turn-${n}`, role: 'notice' as const, text: ROUTINE_COMPACTION }] : []), { id: `fx-ctx-turn-${n}-reply`, role: 'assistant', text: contextFixture.answer(turns, n) }];
  },
};
if (contextScenario) {
  const chief = threads.find(thread => thread.id === 'cmd1')!;
  const turns = contextFixture.load();
  chief.messages = [...contextFixture.history(), ...turns.flatMap((_, i) => contextFixture.turn(turns, i + 1))];
  Object.assign(chief, { status: 'done', agent: 'codex-work', provider: 'codex', options: { model: 'freddai-level:fast', permission_mode: 'ask' } });
}

const longName = (m: Model, name: string, levels: Model['callLevels']): Model => LONG_MODEL_LABELS ? { ...m, displayName: name, callLevels: levels } : m;
const models: Model[] = [
  longName({ model: 'claude-opus-4-7', displayName: 'Opus', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })) }, 'Claude Opus 5.5 (extended thinking, 1M context)', { normal: 'opus' }),
  longName({ model: 'claude-sonnet-5-5', displayName: 'Sonnet', supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })) }, 'Claude Sonnet 5.5 (extended thinking, fast)', { fast: 'sonnet' }),
  longName({ model: 'claude-haiku-4-5', displayName: 'Haiku', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }, 'Claude Haiku 4.5 (extended thinking, fast)', {}),
];

/** Screenshot aid only (`VITE_COMPANION_FIXTURE_MANY=1`): older finished threads that exercise the 25-row Recent view. */
const manyThreads = (): CompanionThread[] => Array.from({ length: 30 }, (_, i) => t(`many${i}`, i % 3 === 0 ? 'lucy-web' : 'freddai', `Archive task ${String(i + 1).padStart(2, '0')}`, 'done', (3 + i) * hour));

const codexModels: Model[] = [
  longName({ model: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })) }, 'Claude Opus 5.5 (extended thinking, 1M context)', { normal: 'sol' }),
  longName({ model: 'gpt-5.5-mini', displayName: 'GPT-5.5 Mini', supportedReasoningEfforts: ['low', 'medium'].map(reasoningEffort => ({ reasoningEffort })) }, 'Claude Haiku 4.5 (extended thinking, fast)', {}),
];

const iso = (ago: number) => new Date(now - ago).toISOString();
const baseTodo = (id: string, title: string, project: string | null, owner: Todo['owner'], status: Todo['status'], extra: Partial<Todo> = {}): Todo => ({
  id, title, description: null, project, owner, thread: null, status, due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: iso(day), updated_at: iso(hour), history: [], ...extra,
});
type ChiefStore = { proposals: Proposal[]; todos: Todo[]; notes: (NoteSummary & { body: string })[]; activity: ActivityEntry[] };
const entry = (ago: number, tool: string, args_summary: string, decision: ActivityEntry['decision'], ok = true, error: string | null = null): ActivityEntry => ({ at: iso(ago), tool, args_summary, decision, ok, error });
function createCommanderFixture(getThreads: () => CompanionThread[], getProjects: () => CompanionSnapshot['projects'], chiefProposals?: Proposal[]): CommanderClient & { stores: Map<string, ChiefStore> } {
  // One store per chief, keyed by the MANAGED project id ('' is Master Chief).
  const stores = new Map<string, ChiefStore>();
  stores.set('', {
    proposals: [{
      id: 'fx-prop-1', tool: 'freddai_start_task', summary: 'Start a task in Lucy Web: add a pricing FAQ', project: 'lucy-web',
      arguments: { project: 'lucy-web', prompt: 'Add a pricing FAQ section below the plans table.' }, status: 'pending', result: null, error: null,
      thread: null, created_at: iso(5 * min), decided_at: null,
    }],
    todos: [
      baseTodo('fx-todo-1', 'Review the dark mode pricing page', 'lucy-web', 'me', 'needs_review', {
        thread: 't5', verification: [{ requirement: 'Dark mode applies to all plan cards', status: 'met', evidence: 'Screenshot in the thread' }, { requirement: 'Contrast checked', status: 'unclear', evidence: null }] }),
      baseTodo('fx-todo-2', 'Tune sleeping animation timing', 'dormouse-rive', 'thread', 'in_progress', { thread: 't8' }),
      baseTodo('fx-todo-3', 'Plan the 2.4 release notes', 'freddai', 'commander', 'open', { due: iso(-day) }),
      baseTodo('fx-todo-4', 'Check the pricing page copy', 'lucy-web', 'commander', 'done', { thread: 'c1', updated_at: iso(3 * hour) }),
    ],
    notes: [{ name: 'weekly-focus', title: 'Weekly focus', updated_at: iso(2 * hour), preview: 'Ship companion Commander.', body: '# Weekly focus\n\nShip companion Commander.' }],
    activity: [
      entry(20 * min, 'freddai_start_task', 'lucy-web: Check the pricing page copy', 'executed'),
      entry(50 * min, 'freddai_propose', 'Start a task in Lucy Web: add a pricing FAQ', 'held'),
      entry(day + hour, 'freddai_todo_add', 'Plan the 2.4 release notes', 'executed'),
    ],
  });
  let chiefBoardRows: ((scope: string) => Todo[]) | undefined;
  // VITE_COMPANION_FIXTURE_SCENARIO=chief-board: a full Master Chief Board for layout checks. Long prompts as descriptions, long and unbreakable titles, every state, and enough rows that the list must scroll under the composer.
  if (import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-board') {
    const prompt = "Investigate and fix the selected permission mode repeatedly reverting from Full Access to Request for Approval. Trace actual persisted, displayed and effective modes on iPhone, Mac and host, including relaunch, reconnect, thread resume and usage-based agent switches. Prove cause first with redacted evidence. Persist and respect the explicit choice in both directions within its intended scope using existing permission mechanisms. Preserve provider constraints, explicit approval gates, pending prompts, and other threads and schedules. No hardcoded bypass. Verify with regression tests and the iPhone Simulator across restarts and switches. Report root cause, proof and installed versus tested status.";
    const board = (scope: string) => [
      baseTodo(`fx-board-${scope}1`, 'Keep the selected permission mode across sessions', 'freddai', 'commander', 'in_progress', { description: prompt, thread: 't8', updated_at: iso(4 * min) }),
      baseTodo(`fx-board-${scope}2`, 'Connect Willowbend to all three towns in the main game', 'dormouse-rive', 'commander', 'in_progress', { description: 'Carry out the approved plan for bringing the three towns into the main game. Own the scene wiring, the travel map and the save migration.', updated_at: iso(22 * min) }),
      baseTodo(`fx-board-${scope}3`, 'Polish Stormhaven in place for the Sky Lab update', 'lucy-web', 'commander', 'in_progress', { review_requested_at: iso(2 * min), updated_at: iso(2 * min) }),
      baseTodo(`fx-board-${scope}4`, 'Supercalifragilisticexpialidocious_configuration_migration_for_the_international_onboarding_programme_v2', 'lucy-web', 'commander', 'in_progress', { description: 'https://example.test/a/very/long/url/that/cannot/wrap/anywhere/unless/the/card/lets/it/'.repeat(3), updated_at: iso(3 * hour) }),
      baseTodo(`fx-board-${scope}5`, 'Plan the announcement post for the newsletter, the blog and the in-app banner', 'freddai', 'commander', 'open', { description: prompt, updated_at: iso(5 * hour) }),
      baseTodo(`fx-board-${scope}6`, 'Call the bank', null, 'me', 'open', { updated_at: iso(2 * day) }),
      baseTodo(`fx-board-${scope}7`, 'Rotate the staging API key', 'freddai', 'commander', 'done', { completion_note: 'Key rotated and the old one revoked; both services restarted cleanly.', completion_basis: 'user_confirmed', updated_at: iso(6 * hour) }),
      baseTodo(`fx-board-${scope}8`, 'Write the January investor update from the metrics board', 'lucy-web', 'commander', 'done', { completion_note: 'Draft is in the thread; numbers match the board as of Monday.', auto_accepted: true, updated_at: iso(day) }),
      baseTodo(`fx-board-${scope}9`, 'Confirm the unread badge fix on device, on the phone and on the small tablet', 'freddai', 'me', 'needs_review', { updated_at: iso(30 * min) }),
    ];
    stores.get('')!.todos.push(...board(''));
    chiefBoardRows = board;
  }
  stores.set('freddai', {
    proposals: [{
      id: 'fx-mprop-1', tool: 'freddai_start_task', summary: 'Install the latest build on the paired iPhone', project: 'freddai',
      arguments: { project: 'freddai', prompt: 'Run pnpm ios:install for the paired iPhone and report the result.' }, status: 'pending', result: null, error: null,
      thread: null, created_at: iso(12 * min), decided_at: null,
    }],
    todos: [
      baseTodo('fx-mtodo-1', 'Confirm the unread badge fix on device', 'freddai', 'me', 'needs_review', { thread: 'm1', updated_at: iso(30 * min) }),
      baseTodo('fx-mtodo-2', 'Fix flaky unread badge test', 'freddai', 'thread', 'in_progress', { thread: 'm1', updated_at: iso(2 * min) }),
      baseTodo('fx-mtodo-3', 'Plan the 2.4 release notes', 'freddai', 'commander', 'open', { due: iso(-day), updated_at: iso(4 * hour) }),
      baseTodo('fx-mtodo-4', 'Weekly dependency and vulnerability check', 'freddai', 'thread', 'done', { thread: 'm2', updated_at: iso(day) }),
    ],
    notes: [{ name: 'project-rules', title: 'Project rules', updated_at: iso(3 * hour), preview: 'Never ship without a device run.', body: '# Project rules\n\nNever ship without a device run.' }],
    activity: [
      entry(2 * min, 'freddai_start_task', 'freddai: Fix flaky unread badge test', 'executed'),
      entry(12 * min, 'freddai_propose', 'Install the latest build on the paired iPhone', 'held'),
      entry(40 * min, 'freddai_note_write', 'project-rules', 'auto_allowed'),
      entry(5 * hour, 'freddai_send_message', 'Queue a follow-up in "Sync read state"', 'denied', false, 'The thread is archived.'),
      entry(day, 'freddai_start_task', 'freddai: Weekly dependency and vulnerability check', 'executed'),
      entry(day + 2 * hour, 'wake', 'Heartbeat: nothing needed attention', 'auto_allowed'),
    ],
  });
  // The same rows for the Freddai manager, whose Board opens inside the native thread sheet (nested panel).
  if (chiefBoardRows) stores.get('freddai')!.todos.push(...chiefBoardRows('m').map(t => ({ ...t, project: 'freddai', thread: null })));
  if (chiefProposals) stores.get('')!.proposals = chiefProposals.map(p => ({ ...p }));
  const scopeKey = (project?: string | null) => project || '';
  const storeFor = (project?: string | null) => {
    const store = stores.get(scopeKey(project));
    if (!store) throw new Error('No manager for this project yet');
    return store;
  };
  const managerOf = (project: string) => getProjects().find(p => p.kind === 'manager' && p.manages === project);
  const threadOf = (project: string | null | undefined) => getThreads().find(x => x.project === (project ? managerOf(project)?.id : 'commander'))?.id ?? null;
  const counts = (project: string | null | undefined) => {
    const store = stores.get(scopeKey(project))!;
    const owner = threadOf(project);
    return {
      needs_you: 0, // the host keeps the key but no longer aggregates anything into it
      running: getThreads().filter(x => x.origin?.kind === 'commander' && x.origin.thread === owner && x.status === 'running').length || (project ? 0 : 1),
      done_today: project ? 1 : 2,
    };
  };
  const stateOf = (project: string | null | undefined) => {
    const manager = project ? managerOf(project) : undefined;
    return { project: { id: manager?.id ?? 'commander', name: manager?.name ?? 'Master Chief', objective: null, account: null, model: 'latest' }, thread_id: threadOf(project), manages: project ?? null, status: counts(project) };
  };
  return {
    stores,
    state: (async (project?: string | null) => (!project || stores.has(project)) ? stateOf(project) : null) as CommanderClient['state'],
    ensureManager: async project => {
      if (!stores.has(project)) {
        const target = getProjects().find(p => p.id === project);
        if (!target) throw new Error('Project not found');
        getProjects().push({ ...target, id: `${project}-manager`, name: `${target.name} manager`, kind: 'manager', manages: project, dashboard_hidden: undefined, dashboard_pinned: undefined });
        stores.set(project, { proposals: [], todos: [], notes: [], activity: [] });
      }
      return stateOf(project);
    },
    activity: async (input = {}) => storeFor(input.project).activity.slice(0, input.limit ?? 200).map(x => ({ ...x })),
    proposals: async project => chiefScheduleScenario && !project ? chiefSchedule.proposals() : !project || stores.has(project) ? storeFor(project).proposals.map(p => ({ ...p })) : [],
    respond: async ({ id, approve, prompt, permission_mode, project }) => {
      if (chiefScheduleScenario && !project) return chiefSchedule.respond(id, approve);
      const p = storeFor(project).proposals.find(x => x.id === id); if (!p) throw new Error('Proposal not found');
      Object.assign(p, approve ? { status: 'approved', result: `Started a task${prompt ? ' (edited)' : ''}${permission_mode === 'ask' ? ' with Ask for approval' : ''}.`, thread: project ? 'm1' : 't8' } : { status: 'declined' }, { decided_at: new Date().toISOString() });
      return { ...p };
    },
    todos: async project => !project || stores.has(project) ? storeFor(project).todos.map(x => ({ ...x })) : [],
    saveTodo: async (patch, project) => {
      const todos = storeFor(project).todos;
      const existing = todos.find(x => x.id === patch.id);
      if (existing) { Object.assign(existing, patch, { updated_at: new Date().toISOString() }); return { ...existing }; }
      const created = baseTodo(`fx-todo-${todos.length + 1}-${scopeKey(project) || 'mc'}`, patch.title ?? 'Untitled', patch.project ?? project ?? null, patch.owner ?? 'me', patch.status ?? 'open', patch);
      todos.push(created); return { ...created };
    },
    notes: async project => !project || stores.has(project) ? storeFor(project).notes.map(({ body: _body, ...n }) => n) : [],
    deleteNote: async (name, project) => { const store = storeFor(project); const i = store.notes.findIndex(x => x.name === name); if (i < 0) throw new Error(`Note "${name}" not found`); store.notes.splice(i, 1); return { name, deleted: true }; },
    readNote: async (name, project) => ({ name, body: storeFor(project).notes.find(n => n.name === name)?.body ?? '' }),
    writeNote: async (name, body, project) => { const n = storeFor(project).notes.find(x => x.name === name); if (n) n.body = body; return { name, title: name, updated_at: new Date().toISOString(), preview: body.slice(0, 80) }; },
    getTokenMaxing: async () => sampleTokenMaxing(tokenMaxing.settings),
    saveTokenMaxing: async settings => { tokenMaxing.settings = settings; return sampleTokenMaxing(settings); },
  };
}
/** In-memory Token Maxing settings (fixtures only): off, dry run, until the fixture changes them. */
const tokenMaxing: { settings: Parameters<typeof sampleTokenMaxing>[0] } = { settings: {} };

/** In-memory stand-in for the Mac's Call debug preference (fixtures only). */
const fixtureDebug = { on: false, session: '' };

/** Names the fixture's methods like the real Mac's composer operations so the loop detector counts them the same way. */
const FIXTURE_OPERATIONS: Record<string, string> = { 'commander.state': 'commander_state', 'commander.proposals': 'commander_proposals', 'commander.todos': 'commander_todos', 'commander.notes': 'commander_notes', 'commander.ensureManager': 'manager_ensure', 'summaries.get': 'day_summary', stats: 'vanity_stats', snapshot: 'snapshot' };
/**
 * Makes every async call of a fake client behave like the relay: a random delay in [min, max] ms before the call runs
 * (the real phone-over-relay round trip is 300-1500 ms), and each call counted by the nav diagnostics like the native client does.
 */
export function withLatency<T extends object>(client: T, [min, max]: readonly [number, number], path = ''): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(client)) {
    const name = path ? `${path}.${key}` : key;
    if (typeof value === 'function' && key !== 'log') {
      wrapped[key] = async (...args: unknown[]) => {
        navDiagnostics.request(FIXTURE_OPERATIONS[name] ?? name);
        await new Promise(resolve => setTimeout(resolve, min + Math.random() * Math.max(0, max - min)));
        return (value as (...a: unknown[]) => unknown).apply(client, args);
      };
    } else if (value && typeof value === 'object' && (key === 'commander' || key === 'summaries')) wrapped[key] = withLatency(value as object, [min, max], name);
    else wrapped[key] = value;
  }
  return wrapped as T;
}

export function createFixtureClient(options: { many?: boolean; stallReplies?: boolean; handoff?: boolean; latencyMs?: readonly [number, number]; realShape?: boolean; /** Replaces Master Chief's proposals (tests and previews). */ commanderProposals?: Proposal[] } = {}): CompanionClient {
  const own = createFixtureClientNow(options);
  // `realShape`: a heavy real account's data shape (fixture-real-shape.ts), for the manager first-run freeze investigation.
  // VITE_COMPANION_FIXTURE_SCENARIO=flicker-populated: REAL_SHAPE plus lazily fetched transcripts, Master Chief / manager state (fixture-flicker-populated.ts).
  const shaped = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'flicker-populated' ? applyFlickerPopulated(own) : options.realShape ? applyRealShape(own) : own;
  const client = options.latencyMs ? withLatency(shaped, options.latencyMs) : shaped;
  return withOfflineKnobs(import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'offline-cycle' ? offlineCycle(client) : client);
}
/**
 * VITE_COMPANION_FIXTURE_OFFLINE=1: every snapshot call rejects like an unreachable Mac. VITE_COMPANION_FIXTURE_OFFLINE_AFTER=<n>: the first n snapshot calls succeed,
 * later ones reject. Offline states (cached content with the connection down, a never-loaded thread) can then be exercised on the simulator.
 */
function withOfflineKnobs(client: CompanionClient): CompanionClient {
  const always = import.meta.env.VITE_COMPANION_FIXTURE_OFFLINE === '1';
  const afterRaw = import.meta.env.VITE_COMPANION_FIXTURE_OFFLINE_AFTER;
  const after = afterRaw !== undefined && afterRaw !== '' ? Number(afterRaw) : null;
  if (!always && (after === null || !Number.isFinite(after))) return client;
  let calls = 0;
  const inner = client.snapshot.bind(client);
  return { ...client, snapshot: (...args) => {
    calls++;
    if (always || (after !== null && calls > after)) return Promise.reject(new Error('Your Mac did not respond (fixture offline)'));
    return inner(...args);
  } };
}
/**
 * offline-cycle (native empty-state screenshots): launch 1 is a normal online run that fills the snapshot cache; launch 2 and later cannot reach the
 * fake Mac (every snapshot fails like a timeout, so the connection goes down after the 60 s grace); launch 3 and later also start with the cache
 * wiped, i.e. "offline with nothing cached". The launch counter lives in localStorage, so `simctl uninstall` resets it.
 */
function offlineCycle(client: CompanionClient): CompanionClient {
  const COUNT = 'fixture.offlineCycle.launch';
  const launch = Number(localStorage.getItem(COUNT) || 0) + 1;
  localStorage.setItem(COUNT, String(launch));
  if (launch >= 3) { clearSnapshotCache(); void clearAllViewCaches(nativeViewCacheInvoke); }
  console.info(`[fixture-scenario] offline-cycle launch=${launch} ${launch === 1 ? 'online' : launch === 2 ? 'offline, cache kept' : 'offline, cache wiped'}`);
  return launch === 1 ? client : { ...client, snapshot: async () => { throw new Error('Your Mac did not respond (fixture offline-cycle)'); } };
}
function createFixtureClientNow(options: { many?: boolean; stallReplies?: boolean; handoff?: boolean; commanderProposals?: Proposal[] } = {}): CompanionClient {
  let handoffs = options.handoff ? [{ id: 'fx-handoff-1', thread: threads[0]?.id ?? '', reason: 'captcha' as const, url: 'https://accounts.example.com/login', created_at: Date.now() - 2 * 60_000, state: 'waiting' as const, note: 'The login page is showing a CAPTCHA I cannot solve.' }] : [];
  // The fake Mac's host-wide thread to-do card setting. Persisted under a fixture-only key so a relaunch keeps it like the real Mac would (the real value lives on the Mac, never in this app's own storage).
  const syncHost = { hostId: 'fixture-host', revision: 0, key: '', history: new Map<number, Map<string, { meta: string; messages: string }>>() };
  const state: CompanionSnapshot = { canReorderProjects: true, threadList: { projectOrder: projects.map(p => p.id) }, projects: projects.filter(p => !(noCommanderScenario && p.kind === 'commander')).map(p => ({ ...p })), threads: [...threads, ...(options.many ? manyThreads() : [])].map(x => ({ ...x, messages: [...x.messages] })) };
  /** Files the fake Mac "received" through `attachPath`, by id, so a reply that names them can show them in the thread. */
  const uploadedFiles = new Map<string, Attachment>();
  const touch = (id: string, fn: (th: CompanionThread) => void) => {
    const th = state.threads.find(x => x.id === id); if (!th) return;
    fn(th); th.updated = Date.now(); th.last_user_message_at = th.updated;
  };
  const schedules = fixtureSchedules();
  const folders = new Map<string, string[]>([['/Users/alex', ['Documents', 'Downloads', 'Projects', 'Sites']], ['/Users/alex/Projects', ['api-gateway', 'mobile-app', 'notes']]]);
  const scoutFixture = createScoutFixture();
  const commander = createCommanderFixture(() => state.threads, () => state.projects, options.commanderProposals);
  const google = createMockGoogleHost({ accounts: mockAccounts, followups: [{ account: 'alex@example.com', projects: ['freddai'], last_checked_at: '2026-12-07T09:00:00Z', last_suggested_at: null, pending: 3, last_error: 'Email follow-ups need a connected Claude account to review new mail safely (Codex is not used for this because its tools cannot be switched off).' }], triggers: mockTriggers.map(t => ({ ...t, project: 'freddai', account: 'claude-personal' })) });
  return {
    commander,
    // Fake Mac folder tree so the Add project sheet has something to browse.
    projectFolders: async (operation, input) => {
      const path = input.path || '/Users/alex';
      if (operation === 'create_folder' && input.name) folders.set(`${path}/${input.name}`, []);
      const children = folders.get(path) ?? [];
      const names = operation === 'create_folder' && input.name && !children.includes(input.name) ? (children.push(input.name), children) : children;
      return { path, parent: path === '/Users/alex' ? '/Users' : path.slice(0, path.lastIndexOf('/')) || null, folders: names.map(name => ({ name, path: `${path}/${name}` })) };
    },
    addProject: async path => {
      const name = path.split('/').pop() || 'Project';
      const id = `fx-project-${++seq}`;
      state.projects.push({ id, name, color: '#5b8def', canStart: true, provider: 'claude', resolvedAssistant: 'claude-personal', assistants });
      return { id };
    },
    scheduleCommand: createScheduleCommand(schedules, () => state.threads.map(x => x.id)),
    // No Mac to report to: diagnostics go to console.warn, which the iOS debug JS bridge copies to os_log (category "js").
    log: (event, detail) => console.warn('[client_log]', event, JSON.stringify(detail ?? {})),
    googleCommand: google.command,
    boards: createBoardsFixture({ thread: threads[2]?.id ?? 'm1', workspace: { id: 'ws-work', name: 'Work' }, project: { id: 'freddai', name: 'Freddai' } }),
    updateProjectEmailAccounts: async (id, emailAccounts) => {
      const project = state.projects.find(p => p.id === id);
      if (!project || project.kind === 'commander' || project.kind === 'manager') throw new Error('Project unavailable');
      project.email_accounts = normalizeEmailAccounts(emailAccounts);
      return { ...project };
    },
    moveProject: async (project, target, after) => {
      const order = (state.threadList?.projectOrder || state.projects.map(p => p.id)).filter(id => id !== project);
      order.splice(order.indexOf(target) + (after ? 1 : 0), 0, project);
      state.threadList = { ...state.threadList, projectOrder: order };
      return order;
    },
    summaries: {
      get: async date => ({ date, running: false, error: null, threads: 3,
        summary: { date, markdown: 'Completed the dashboard layout and reviewed project activity. All summaries stay in the same scrolling page as your projects.', generated_at: now, provider: 'fixture', account: '', model: '', threads: 3 } }),
      generate: async () => { throw new Error('Summary generation is disabled in the offline layout fixture.'); },
    },
    scout: <T,>(operation: import('./scout/types').ScoutOperation, input?: unknown) => scoutFixture.call(operation, input) as Promise<T>,
    // Without `sync`: the full snapshot, as ever. With `sync`: the same `sync` envelope the Mac sends. The fixture is its own tiny host
    // (one boot id, a revision that moves whenever the payload does), so an unchanged poll answers `unchanged` like the real Mac.
    snapshot: async (_signal, activeThread, sync?: import('./companion-sync').SnapshotSyncRequest) => {
      // thread-sheet-stack: only the threads the phone says are open carry messages (like the real Mac); every other scenario ships every transcript.
      const open = new Set(sync?.openThreads ?? (activeThread ? [activeThread] : []));
      const shaped = (thread: CompanionThread): CompanionThread => threadSheetStackScenario && !open.has(thread.id) ? { ...thread, messages: [], messagesLoaded: false, canReply: false } : { ...(agentPickerScenario && !thread.agent ? { agent: 'claude-personal' } : {}), ...thread, ...openWindow(thread), messagesLoaded: true };
      const ambient = () => ({ schedules: schedules.map(x => ({ ...x, runs: [...x.runs] })), hostCapabilities: { scout: true, boards: true, quotes: true, retry_failed: true }, workspaces: SCOUT_FIXTURE_WORKSPACES, vault_handoffs: handoffs, canReorderProjects: true, threadList: state.threadList, projects: state.projects, ...(settingsUsageScenario ? settingsUsageFixture() : {}), ...(agentPickerScenario ? { productUsage: agentPickerFixture(), projects: state.projects.map(p => p.assistants ? { ...p, assistants: agentPickerFixture().map(({ id, name, provider, color }) => ({ id, name, provider, color })) } : p) } : {}) });
      const payload = { ...ambient(), threads: state.threads.map(shaped) };
      if (!sync) return payload;
      // The fixture is its own tiny host: one boot id, a revision that moves whenever the payload (or the open set) does, and a short history of per-thread digests
      // so a phone on an older revision gets a real delta (only the threads that changed, or that it is newly asked to carry) instead of everything.
      const digests = new Map(state.threads.map(t => [t.id, { meta: JSON.stringify({ ...t, messages: t.messages.length }), messages: JSON.stringify(t.messages) }] as const));
      const key = JSON.stringify([payload, [...open]]);
      if (key !== syncHost.key) { syncHost.key = key; syncHost.revision++; syncHost.history.set(syncHost.revision, digests); for (const rev of syncHost.history.keys()) if (rev < syncHost.revision - 24) syncHost.history.delete(rev); }
      const envelope = { kind: 'full' as const, revision: syncHost.revision, hostId: syncHost.hostId, accountsKey: 'fixture' };
      const sameHost = sync.hostId === syncHost.hostId;
      if (sameHost && sync.revision === syncHost.revision) return { sync: { ...envelope, kind: 'unchanged' as const } } as unknown as CompanionSnapshot;
      const base = sameHost ? syncHost.history.get(sync.revision) : undefined;
      if (!base || !threadSheetStackScenario) return { ...payload, threadIds: payload.threads.map(t => t.id), sync: envelope };
      const held = new Set(sync.loadedThreads ?? []);
      const changed = state.threads.filter(t => {
        const before = base.get(t.id), now = digests.get(t.id)!;
        return !before || before.meta !== now.meta || (open.has(t.id) && (!held.has(t.id) || before.messages !== now.messages));
      });
      return { ...ambient(), threads: changed.map(shaped), threadIds: state.threads.map(t => t.id), sync: { ...envelope, kind: 'delta' as const } } as unknown as CompanionSnapshot;
    },
    // Older pages, like the Mac's `thread_history`: the 60 messages before the cursor. Only the scenarios that window transcripts have anything to page.
    ...(pagedScenario ? { history: async (id: string, before: string) => {
      const all = state.threads.find(x => x.id === id)?.messages ?? [], end = all.findIndex(m => m.id === before);
      if (end < 0) throw new Error('History cursor is no longer available. Reopen the thread.');
      const start = Math.max(0, end - HISTORY_PAGE);
      console.info(`[fixture-scenario] history page before=${before} messages=${end - start}`);
      if (longHistoryScenario) {
        historyCount.requests++; historyCount.overlap = Math.max(historyCount.overlap, ++historyCount.inFlight); showHistoryCount();
        await new Promise(resolve => setTimeout(resolve, id === 't1' ? 2500 : 250));
        historyCount.inFlight--;
      }
      return { messages: all.slice(start, end), before: start > 0 ? all[start].id : null };
    } } : {}),
    models: async target => {
      const a = assistants.find(x => x.id === target.assistant);
      const provider = a?.provider ?? (target.thread ? state.threads.find(x => x.id === target.thread)?.provider : projects.find(p => p.id === target.project)?.provider);
      return provider === 'codex' ? codexModels : models;
    },
    // Pretend the Mac accepted the upload; the file never leaves the simulator.
    attachPath: async file => { const uploaded: Attachment = { id: `fx-att-${++seq}`, name: file.name, bytes: (file as { bytes?: number }).bytes ?? 0, mime: file.mime, sha256: '' }; uploadedFiles.set(uploaded.id, uploaded); return uploaded; },
    showAndTellSend: async (video, _device, _opts, onProgress, resume) => {
      // Scenario showandtell-offline: the "Mac" is unreachable for the first 25 s after the first send (clock kept in localStorage, so it survives a relaunch).
      // The first attempt reports an upload id and half the bytes before failing with a transport error the outbox classifies as retryable.
      if (offlineWalkScenario) {
        const started = Number(localStorage.getItem(OFFLINE_WALK_START) || '0') || Date.now();
        localStorage.setItem(OFFLINE_WALK_START, String(started));
        const half = Math.max(1, Math.floor(video.bytes / 2));
        if (Date.now() - started < OFFLINE_WALK_MS) {
          const uploadId = resume?.uploadId ?? 'fx-upload-offline';
          await new Promise(r => setTimeout(r, 300));
          onProgress?.(half, video.bytes, uploadId);
          localStorage.setItem(OFFLINE_WALK_HELD, JSON.stringify({ id: uploadId, received: half }));
          await new Promise(r => setTimeout(r, 300));
          throw new Error('Relay unavailable. Check your internet connection.');
        }
        for (let i = 1; i <= 4; i++) { await new Promise(r => setTimeout(r, 300)); onProgress?.(Math.round(half + (video.bytes - half) * i / 4), video.bytes); }
        console.info('[fixture] showandtell-offline: delivered', JSON.stringify({ resumeOffset: resume?.offset ?? null, resumeUploadId: resume?.uploadId ?? null }));
        const id = `fx-walk-${++seq}`; walks.set(id, Date.now());
        return { id };
      }
      for (let i = 1; i <= 4; i++) { await new Promise(r => setTimeout(r, 150)); onProgress?.(Math.round(video.bytes * i / 4), video.bytes); }
      const id = `fx-walk-${++seq}`; walks.set(id, Date.now());
      return { id };
    },
    // Only the showandtell-offline scenario has an upload the "Mac" remembers. The delete/cleanup calls are the real native commands, so the video file's lifetime is genuine.
    showAndTellUploadStatus: async id => {
      try { const held = JSON.parse(localStorage.getItem(OFFLINE_WALK_HELD) || 'null'); if (held?.id === id) return { known: true, received: held.received }; } catch { /* unknown upload */ }
      return { known: false, received: 0 };
    },
    // Native commands exist only inside the Tauri webview; a plain browser or test run has no host to ask, so it does not offer them.
    ...(typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window ? { showAndTellDelete, showAndTellCleanup } : {}),
    showAndTellStatus: async id => {
      const phases = ['transcribing', 'analyzing', 'framing', 'launching'] as const;
      const age = Date.now() - (walks.get(id) ?? 0);
      if (!walks.has(id)) return { id, phase: 'missing' };
      return age >= 3000 ? { id, phase: 'done', sessions: [state.threads[0]?.id ?? ''] } : { id, phase: phases[Math.min(3, Math.floor(age / 750))] };
    },
    voice: async () => ({ enabled: true, ready: true }),
    // Fixtures have no Mac: the Debug preference lives in memory and every change is logged (`fixture.call_debug_set`). `fail` in the query string (?debugFail=1) makes the op reject, to exercise the failure path.
    callPrewarm: async () => ({ debug: fixtureDebug.on, debugSession: fixtureDebug.on ? fixtureDebug.session : null }),
    callDebugSet: async (enabled, thread) => {
      console.info(`fixture.call_debug_set ${JSON.stringify({ enabled, thread: thread ?? null })}`);
      if (typeof location !== 'undefined' && /[?&]debugFail=1/.test(location.search)) throw new Error('call_debug_set could not save the Debug preference: fixture failure');
      fixtureDebug.on = enabled;
      if (enabled) fixtureDebug.session = `fixture-${Date.now()}`;
      return { debug: enabled, debugSession: enabled ? fixtureDebug.session : null };
    },
    callDebugEvents: async (_session, events, final) => { console.info(`fixture.call_debug_events ${JSON.stringify({ count: events.length, final })}`); return { accepted: events.length, active: fixtureDebug.on }; },
    // Fixtures have no Mac voice: calls fall back to the device voice, with a visible notice.
    localSpeech: async operation => {
      if (operation === 'status') return { available: false, reason: 'not_set_up', voice: null };
      if (operation === 'voices') return { enabled: false, setup: 'not_set_up', voice: null, voices: [] };
      if (operation === 'synthesize') { fixtureCallProbe.recordTts(); throw new Error('local_voice:not_set_up: local voice is not set up (fixture)'); }
      return {};
    },
    transcribe: async ({ path }: { path: string }) => {
      // Dictation E2E knobs (build-time): TRANSCRIBE_MS delays the answer, TRANSCRIBE_FAIL=1 rejects, TRANSCRIBE_EMPTY=1 returns no text.
      console.info('[voice]', 'fixture.transcribe.begin', { path, delayMs: TRANSCRIBE_MS, fail: TRANSCRIBE_FAIL, empty: TRANSCRIBE_EMPTY });
      if (TRANSCRIBE_MS > 0) await new Promise(resolve => setTimeout(resolve, TRANSCRIBE_MS));
      if (TRANSCRIBE_FAIL) throw new Error('Fixture transcription failed (VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL)');
      return { text: TRANSCRIBE_EMPTY ? '' : 'This is a dictated fixture sentence.', durationMs: 2000, model: 'fixture' };
    },
    start: async ({ project, prompt, assistant, options }) => {
      if (FAIL_SEND) failSend();
      fixtureCallProbe.recordSubmit(prompt, options?.model); fixtureCallProbe.recordDelegated(); fixtureCallProbe.recordReplyStart();
      const id = `fx-new-${++seq}`;
      state.threads.unshift({ id, project, title: prompt.slice(0, 60), status: 'running', updated: Date.now(), last_user_message_at: Date.now(), messages: [msg('user', prompt), msg('assistant', 'On it. (Fixture mode: no agent is running.)')], canReply: true, queued: 0, error: null, provider: assistants.find(a => a.id === assistant)?.provider ?? state.projects.find(p => p.id === project)?.provider, options: options && { model: options.model, effort: options.effort, speed: options.speed, permission_mode: options.permission_mode } });
      return id;
    },
    reply: async ({ thread, prompt, requestId, options: sent }) => {
      // Mirrors the host: a reply naming another connection hands the thread over; a thread whose connection is gone refuses anything else.
      const target = state.threads.find(x => x.id === thread), replacement = assistants.find(a => a.id === sent?.agent);
      if (sent?.retry_failed) {
        // Mirrors the host's in-place retry: no second user message, the thread keeps its id, and a different connection takes it over.
        if (!target || target.status !== 'failed') throw new Error('Only a failed turn can be retried in place.');
        fixtureCallProbe.recordRetry();
        if (connectorOutageScenario && thread === 'cmd1' && !outageRetried) { outageRetried = true; return touch(thread, th => { th.error = RAW_CONNECTOR_ERROR.replace('93480f4d-07a6-45f5-ba0d-62be20ae6f5a', '7a747672-b3f0-4938-ad2d-ecf595938aaa'); }); }
        return touch(thread, th => {
          th.status = 'done'; th.error = null; th.canReply = true;
          if (replacement) { th.agent = replacement.id; th.provider = replacement.provider; }
          th.options = { ...th.options, model: sent.model ?? undefined };
          th.messages.push(msg('assistant', 'Retried in place. (Fixture mode: no agent is running.)'));
        });
      }
      if (target && target.agent && !assistants.some(a => a.id === target.agent)) {
        if (!replacement) throw new Error('Account not found');
        target.agent = replacement.id; target.provider = replacement.provider; target.canReply = true; target.options = { ...target.options, model: sent?.model ?? undefined };
      }
      const carried = (sent?.attachments ?? []).map(id => uploadedFiles.get(id)).filter((a): a is Attachment => !!a);
      if (FAIL_SEND) failSend();
      fixtureCallProbe.recordSubmit(prompt, sent?.model, carried.map(a => a.name));
      // Layout checks (`VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS=12000`): the message is accepted and the thread stays running (the call shows "Thinking…"), then assistant text starts streaming after the delay and never finishes (the call shows "Responding…").
      if (RESPOND_AFTER_MS > 0) {
        touch(thread, th => { th.status = 'running'; th.messages.push({ ...msg('user', prompt), ...(carried.length ? { attachments: carried } : {}) }); });
        setTimeout(() => touch(thread, th => { fixtureCallProbe.recordReplyStart(); th.messages.push(msg('assistant', 'Looking at the pricing page now. First')); }), RESPOND_AFTER_MS);
        return Promise.resolve();
      }
      if (chiefScheduleScenario && thread === 'cmd1') return touch(thread, th => { th.messages = chiefSchedule.send(prompt, requestId); });
      if (accessScenario && thread === 'cmd1') {
        const reset = /reset access fixture/i.test(prompt);
        const next = reset ? { agent: 'claude-personal' as const, mode: 'ask' as const, held: false } : accessFixture.reply(accessFixture.load(), sent?.permission_mode);
        accessFixture.save(next);
        console.info(`[fixture-scenario] chief-access reply carried=${sent?.permission_mode ?? 'none'} agent=${next.agent} mode=${next.mode} held=${next.held}`);
        return touch(thread, th => {
          accessFixture.apply(th, next);
          th.messages.push({ ...msg('user', prompt), origin: 'user' }, msg('assistant', reset ? 'Access fixture reset: Claude, Ask.' : `Answered on ${next.agent === 'codex-work' ? 'Codex' : 'Claude'} ${next.mode === 'bypass' ? 'with full access' : next.held ? 'asking for approval, full access on hold' : 'asking for approval'}. The reply carried ${sent?.permission_mode ? `the access mode ${sent.permission_mode}` : 'no access mode'}.`));
        });
      }
      if (contextScenario && thread === 'cmd1') {
        if (/reset context fixture/i.test(prompt)) {
          contextFixture.save([]);
          return touch(thread, th => { th.messages = [...contextFixture.history(), { ...msg('user', prompt), origin: 'user' }, msg('assistant', 'Context fixture reset.')]; });
        }
        const turns = [...contextFixture.load(), prompt];
        contextFixture.save(turns);
        console.info(`[fixture-scenario] chief-context turn=${turns.length} fresh_session=${turns.length % 3 === 0}`);
        return touch(thread, th => { th.messages.push(...contextFixture.turn(turns, turns.length)); });
      }
      if (usageReserveScenario && thread === 'cmd1') {
        if (/used up/i.test(prompt)) return touch(thread, th => {
          th.queue = [...(th.queue ?? []), { id: `phone:${requestId}`, prompt, attachments: 0 }]; th.queued = th.queue.length;
          Object.assign(th, { queuePaused: true, queuePauseReason: 'usage_wait', queueError: USAGE_EXHAUSTED, queueNotice: null });
        });
        return touch(thread, th => { th.messages.push({ ...msg('user', prompt), origin: 'user' }, msg('assistant', 'Sent on LC. (Fixture mode: no agent is running.)')); th.queueNotice = USAGE_NOTICE; });
      }
      return options.stallReplies ? new Promise<never>(() => {}) /* screenshot aid: keeps the message in the on-device queue strip */ : touch(thread, th => { fixtureCallProbe.recordReplyStart(); th.messages.push({ ...msg('user', prompt), ...(carried.length ? { attachments: carried } : {}) }, msg('assistant', `${prompt.includes('<voice-call>') ? /* repeats the spoken part on purpose: the transcript must show it once */ '<spoken>The meeting is moved to Thursday. Everyone is free then.</spoken>\n\nThe meeting is moved to Thursday. Everyone is free then.\n\n' : ''}Got it. (Fixture mode: no agent is running.)`)); }); },
    respond: async ({ thread, allow }) => touch(thread, th => { th.pending = null; th.status = 'running'; th.messages.push(msg('assistant', allow ? 'Allowed. Continuing.' : 'Declined. Skipping that step.')); }),
    generatedFile: async (_thread, href, offset, length) => readFixturePdf(href, offset, length),
    message: async (thread, id) => {
      const found = state.threads.find(x => x.id === thread)?.messages?.find(m => m.id === id);
      return found ? { found: true as const, id: found.id, role: found.role, author: found.role, text: stripVoiceCall(found.text).text, at: found.at } : { found: false as const };
    },
    setPermissionMode: async ({ thread, mode }) => {
      if (!accessScenario || thread !== 'cmd1') return;
      const next = accessFixture.pick(accessFixture.load(), mode);
      accessFixture.save(next);
      console.info(`[fixture-scenario] chief-access pick=${mode} agent=${next.agent} mode=${next.mode} held=${next.held}`);
      touch(thread, th => accessFixture.apply(th, next));
    },
    action: async ({ thread, action, title }) => { if (action === 'rename') { const next = (title ?? '').trim(); if (!next) throw new Error('Rename failed: title cannot be empty'); touch(thread, th => { th.title = next; }); } else if (action === 'pin' || action === 'unpin') touch(thread, th => { th.pinned = action === 'pin'; }); else if (action === 'clear_status') touch(thread, th => { th.status = 'idle'; }); else if (action === 'stop') touch(thread, th => { th.status = 'done'; }); else state.threads = state.threads.filter(x => x.id !== thread); },
    queue: async ({ thread, action, message }) => {
      if (!usageReserveScenario) return;
      touch(thread, th => {
        const held = th.queue ?? [];
        // Resume: the host sends the held messages on the thread's own agent, in order, once.
        if (action === 'resume') { for (const m of held) th.messages.push({ ...msg('user', m.prompt ?? ''), origin: 'user' }); th.messages.push(msg('assistant', 'Sent after Resume. (Fixture mode: no agent is running.)')); th.queue = []; }
        else if (action === 'delete') th.queue = held.filter(m => m.id !== message);
        else return;
        th.queued = th.queue.length;
        if (!th.queue.length) Object.assign(th, { queuePaused: false, queuePauseReason: null, queueError: null });
      });
    },
    handoffResolve: async ({ id }) => { handoffs = handoffs.filter(h => h.id !== id); },
  };
}
