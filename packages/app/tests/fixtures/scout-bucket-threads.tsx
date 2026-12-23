// Offline fixture, synthetic data only. ?view=dashboard&filter=off|on | item | conversations   &theme=dark
import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import { ThreadList } from '../../src/desktop/ThreadList';
import { ThreadTitle } from '../../src/desktop/ThreadTitle';
import { selectRecentThreads } from '../../src/recentThreads';
import { hiddenFromDashboard } from '../../src/scoutBucketThreads';
import { dashboardFixture, FIXTURE_SCHEDULES } from '../../src/scoutBucketThreads.fixture';
import { ItemThreadPanel } from '../../src/desktop/scout/item/ItemThreadPanel';
import { bucket, emailItem, NOW, source, testItems, workspace } from '../../src/desktop/scout/item/test-items';
import { makeProposal, sendAction, logAction } from '../../src/desktop/scout/fixture-proposals';
import { useProposals, type ProposalsApi } from '../../src/desktop/scout/proposals/useProposals';
import { ConversationsView } from '../../src/desktop/scout/conversations/ConversationsView';
import type { Session } from '../../src/desktop/types';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => ({ revision: 1, hostId: 'fixture', full: true, sessions: [], accounts: [], projects: [] }) } });
const noop = () => {};
const view = q.get('view') ?? 'dashboard';

function Dashboard() {
  const filterOn = q.get('filter') === 'on';
  const { threads } = useMemo(dashboardFixture, []);
  const sessions = threads.map(t => ({ ...t, account: 'synthetic', provider_id: null })) as unknown as Session[];
  const shown = filterOn ? sessions.filter(t => !hiddenFromDashboard(t, FIXTURE_SCHEDULES)) : sessions;
  const recent = selectRecentThreads(shown, 0, { initial: 80, step: 20 });
  const dot = (t: Session) => t.status === 'running' ? 'In-progress' : t.status === 'waiting' ? 'Waiting' : t.status === 'failed' ? 'Failed' : 'Done';
  return <div id="host" className="dev-app native-workspace" style={{ width: 460, height: 900, display: 'flex', flexDirection: 'column', background: 'var(--background)', color: 'var(--foreground)' }}>
    <div style={{ padding: '10px 14px', font: '600 13px system-ui', borderBottom: '1px solid var(--border)' }} data-testid="list-heading">Recent · {filterOn ? 'Scout poll filter ON' : 'filter OFF'} · {recent.total} threads</div>
    <ScrollArea className="thread-list-scroll min-h-0 flex-1" viewportProps={{ className: 'thread-list' }}><section>
      <ThreadList threads={recent.threads} renderRow={t => <div role="button" tabIndex={0} className="task-row compact-session" key={t.id} data-thread={t.id}><span className={`state-dot state-${dot(t)}`} /><strong className="session-title"><ThreadTitle title={t.title} onRename={async () => {}} /></strong><time className="task-time">{t.status}</time></div>} />
    </section></ScrollArea>
  </div>;
}

const itemsById = Object.fromEntries(Object.values(testItems).map(i => [i.id, i]));
const api = { isAvailable: () => true, proposals: async () => ({ proposals: [] }), respond: async () => ({}), issueAction: async () => ({}), runStatus: async () => ({}) } as unknown as ProposalsApi;
function Item() {
  const pending = useMemo(() => [makeProposal({ id: 'p1', item_id: emailItem.id, actions: [sendAction('s1', 'me@example.com', 'dana@example.com'), logAction('s2', 'CRM')], run_thread: 'thr-automation-1', state: 'pending' })], []);
  const proposals = useProposals({ api, sample: true, fixture: pending });
  return <div id="host" style={{ position: 'relative', width: 1200, height: 900, background: dark ? '#2a2a2e' : '#d4d4d8', overflow: 'hidden', fontFamily: 'system-ui, sans-serif' }}>
    <ItemThreadPanel item={emailItem} bucket={bucket} source={source} workspace={workspace} agentLabel="Claude · Work" context={{ itemId: emailItem.id, queue: [emailItem.id] }} itemsById={itemsById} now={NOW}
      onClose={noop} onNavigate={noop} onDecision={noop} onToggleFollowThrough={noop} onDraftChange={noop} onThreadStarted={noop} onAction={noop} proposals={proposals} onOpenThread={id => document.title = `open:${id}`}
      chat={{ accounts: [{ id: 'a1', name: 'Claude · Work', provider: 'claude' }], defaultAccount: 'a1' }} />
  </div>;
}

function Conversations() {
  const { threads } = useMemo(dashboardFixture, []);
  const sessions = threads.map(t => ({ ...t, updated: NOW - (t as { updated: number }).updated * 1000 })) as never[];
  const state = { items: { items: [] }, buckets: { buckets: [{ id: 'bkt-1000000000001', name: 'Ask for demo', sourceIds: [] }] } } as never;
  return <div id="host" style={{ width: 1000, background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif' }}>
    <ConversationsView sessions={sessions} schedules={FIXTURE_SCHEDULES} state={state} now={NOW} onOpenThread={id => document.title = `open:${id}`} sampleProposals={[]} />
  </div>;
}
createRoot(document.getElementById('root')!).render(view === 'item' ? <Item /> : view === 'conversations' ? <Conversations /> : <Dashboard />);
