// The Master Chief sheet's Board tab as the phone draws it inside the native thread sheet, with a stand-in for the floating native composer.
// ?host=desktop draws it in the Mac side panel instead.  ?theme=dark|light  ?footer=<px the composer covers, as --native-footer-inset>  ?legacy=1 drops the nested sheet's min-height: 0 (the state before 2026-12-23).  Synthetic data only: no accounts, no host, no provider.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/mobile/mobile.css';
import { CommanderPanel, CommanderSheet, type CommanderTab } from '../../src/mobile/commander/CommanderChrome';
import type { CommanderData } from '../../src/mobile/commander/useCommanderData';
import { disconnectedClient, type CompanionClient, type CompanionProject } from '../../src/mobile/companion';
import { BoardTab, ReviewRows } from '../../src/desktop/manager/BoardTab';
import { buildChiefBoard, type ManagerThread, type ManagerTodo } from '../../src/desktop/manager/buildManagerBoard';
import type { Todo } from '../../src/desktop/commander/api';
import type { Schedule } from '../../src/desktop/types';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'light' ? 'light' : 'dark', footer = Number(params.get('footer') ?? 102);
const root = document.documentElement;
root.dataset.freddaiTheme = 'freddai'; root.dataset.freddaiAppearance = theme; root.classList.toggle('dark', theme === 'dark'); root.style.colorScheme = theme;
// What ShellViewController.sendFooterInset does on the phone.
root.style.setProperty('--native-footer-inset', `${footer}px`); root.setAttribute('data-native-footer', '1');

if (params.get('legacy')) { const style = document.createElement('style'); style.textContent = '.companion-sheet-root[data-nested] > .companion-sheet { min-height: auto !important; }'; document.head.appendChild(style); }
const now = Date.now(), min = 60_000, hour = 60 * min, day = 24 * hour;
const iso = (ago: number) => new Date(now - ago).toISOString();
const PROMPT = "Investigate and fix Master Chief repeatedly reverting from the owner's manually selected Full Access to Request for Approval. Trace actual persisted, displayed and effective modes on iPhone, Mac and host, including relaunch, reconnect, thread resume and usage-based agent switches. Prove cause first with redacted evidence. Persist and respect the user's explicit choice in both directions within its intended scope using existing permission mechanisms. Preserve provider constraints, explicit approval gates, pending prompts, and other threads/schedules. No hardcoded bypass or changing live permissions. Verify with regression tests and iPhone Simulator across restarts and switches. Report root cause, proof and installed vs tested status.";
const projects: CompanionProject[] = [
  { id: 'freddai', name: 'freddai', color: '#e8833a' }, { id: 'unity', name: 'Unity Game', color: '#5aa7e0' },
  { id: 'long', name: 'International customer onboarding and renewals programme', color: '#8ec6a2' },
].map(p => ({ ...p, kind: 'project', canStart: true, provider: 'codex', assistants: [] }) as unknown as CompanionProject);
const todo = (id: string, title: string, project: string | null, status: Todo['status'], extra: Partial<Todo> = {}): Todo => ({
  id, title, description: null, project, owner: 'commander', thread: null, status, due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: iso(day), updated_at: iso(hour), history: [], ...extra,
});
const todos: Todo[] = [
  todo('perm', 'Keep Master Chief’s selected permission mode across sessions', 'freddai', 'in_progress', { description: PROMPT, thread: 't-perm', updated_at: iso(4 * min) }),
  todo('towns', 'Connect Willowbend to all three towns in the main game', 'unity', 'in_progress', { description: 'Carry out the approved plan for bringing the three towns into the main Unity Game. Own the scene wiring, the travel map and the save migration.', updated_at: iso(22 * min) }),
  todo('check', 'Polish Stormhaven in place for the Sky Lab update', 'unity', 'in_progress', { thread: 't-done', review_requested_at: iso(2 * min), updated_at: iso(2 * min) }),
  todo('word', 'Supercalifragilisticexpialidocious_configuration_migration_for_the_international_onboarding_programme_v2', 'long', 'in_progress', { description: 'https://example.test/a/very/long/url/that/cannot/wrap/anywhere/unless/the/card/lets/it/'.repeat(4), updated_at: iso(3 * hour) }),
  todo('plain', 'Call the bank', null, 'open', { description: 'call the bank…', updated_at: iso(2 * day) }),
  todo('next', 'Plan the 2.4 release notes and the announcement post for the newsletter, the blog and the in-app banner', 'freddai', 'open', { description: PROMPT, updated_at: iso(5 * hour) }),
  todo('done1', 'Check the pricing page copy', 'freddai', 'done', { completion_note: 'Copy matches the approved plans table; two typos fixed.', auto_accepted: true, updated_at: iso(3 * hour) } as Partial<Todo>),
  todo('done2', 'Rotate the staging API key', 'long', 'done', { completion_basis: 'user_confirmed', updated_at: iso(2 * day) }),
  todo('rev1', 'Confirm the unread badge fix on device', 'freddai', 'needs_review', { thread: 't-done', updated_at: iso(30 * min) }),
  todo('rev2', 'Review the dark mode pricing page with the long campaign headline that marketing asked for last week', 'long', 'needs_review', { updated_at: iso(50 * min) }),
];
const threads: ManagerThread[] = [
  { id: 't-perm', title: 'Permission mode', status: 'running', updated: now - 4 * min, project: 'freddai' },
  { id: 't-start', title: 'Draft the January investor update from the metrics board and the last three weekly notes', status: 'starting', updated: now - min, project: 'long' },
  { id: 't-wait', title: 'Tune sleeping animation timing', status: 'waiting', updated: now - 12 * min, project: 'unity' },
  { id: 't-done', title: 'Unread badge fix', status: 'done', updated: now - 30 * min, project: 'freddai' },
];
const schedule = (id: string, name: string, project: string, extra: Record<string, unknown> = {}) => ({ id, name, project, cron: '0 9 * * 1', next_due: now + 2 * day, enabled: true, options: {}, runs: [], ...extra }) as unknown as Schedule;
const schedules = [
  schedule('s1', 'Weekly dependency and vulnerability check across every repository', 'freddai'),
  schedule('s2', 'Nightly backup verification', 'long', { cron: '0 2 * * *', next_due: now + 6 * hour, runs: [{ id: 'r', due: now - hour, state: 'failed', session: null, reason: null, note: 'the backup bucket did not answer within 30 seconds' }] }),
];

function App() {
  const [tab, setTab] = useState<CommanderTab>('board'), [list, setList] = useState(todos), [opened, setOpened] = useState('');
  const client: CompanionClient = { ...disconnectedClient, commander: { saveTodo: async (patch: Partial<Todo>) => { setList(old => old.map(t => t.id === patch.id ? { ...t, ...patch } as Todo : t)); root.dataset.saved = `${patch.id}:${patch.status}`; return patch as Todo; } } as unknown as CompanionClient['commander'] };
  const data = { state: null, proposals: [], todos: list, notes: [], activity: [], activityError: '', exists: true, loaded: true, error: '', loading: false, refresh: async () => {}, ensure: async () => {} } as unknown as CommanderData;
  // ?host=desktop: the same Board in the Mac side panel (compact rows, footer on hover).
  if (params.get('host') === 'desktop') {
    const actions = { done: async (id: string) => { await client.commander!.saveTodo!({ id, status: 'done' } as never); }, drop: async (id: string) => { await client.commander!.saveTodo!({ id, status: 'dropped' } as never); }, add: async () => {} };
    return <div className="commander-tools" data-docked style={{ width: 380, margin: 16, padding: 12, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--background)', color: 'var(--foreground)' }}>
      <BoardTab board={buildChiefBoard({ projects, threads, schedules, todos: list as ManagerTodo[], now, tagProjects: true })} onOpenThread={setOpened} actions={actions} />
      <ReviewRows todos={list} actions={actions} onOpenThread={setOpened} projects={projects} />
    </div>;
  }
  return <div className="companion" data-compact-commander="" style={{ height: '100dvh', background: 'var(--background)', color: 'var(--foreground)' }}>
    <output data-testid="opened" hidden>{opened}</output>
    <CommanderSheet open onClose={() => {}} tab={tab} onTab={setTab} nested>
      <CommanderPanel tab={tab} client={client} data={data} projects={projects} commanderId="freddai" onOpenThread={setOpened}
        board={buildChiefBoard({ projects, threads, schedules, todos: list as ManagerTodo[], now, tagProjects: true })} />
    </CommanderSheet>
    {/* Stand-in for the native composer card floating over the page's bottom edge. */}
    <div data-testid="composer" aria-hidden="true" style={{ position: 'fixed', left: 12, right: 12, bottom: 8, height: footer - 16, zIndex: 50, borderRadius: 24, border: '1px solid var(--border)', background: 'color-mix(in oklab, var(--card) 88%, transparent)', backdropFilter: 'blur(12px)', padding: '12px 16px', color: 'var(--muted-foreground)', fontSize: 16, boxSizing: 'border-box' }}>Message</div>
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
