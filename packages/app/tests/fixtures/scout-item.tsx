// Offline fixture for the Scout item thread panel. ?item=email|event|failed &mode=inflow|plain &theme=dark &w=1200 &h=900 &menu=1 (opens Add to bucket)
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ItemThreadPanel } from '../../src/desktop/scout/item/ItemThreadPanel';
import { bucket, emailItem, eventItem, failedItem, NOW, project, source, testItems, workspace } from '../../src/desktop/scout/item/test-items';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
// Synthetic UI boundary only: the snapshot poll answers an empty database.
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async () => ({ revision: 1, hostId: 'fixture', full: true, sessions: [], accounts: [], projects: [] }) } });

const w = Number(q.get('w') ?? 1200), h = Number(q.get('h') ?? 900);
const item = q.get('item') === 'event' ? eventItem : q.get('item') === 'failed' ? failedItem : emailItem;
const queue = q.get('mode') === 'inflow' ? [testItems.slack.id, emailItem.id, testItems.todo.id] : undefined;
const itemsById = Object.fromEntries([...Object.values(testItems), failedItem].map(i => [i.id, i]));
const noop = () => {};
const fixtureBuckets = [bucket, { ...bucket, id: 'b-news', name: 'Newsletters', code: 'NE', steps: [{ id: 'n1', kind: 'label' as const, label: 'Add label' }, { id: 'n2', kind: 'archive' as const, label: 'Archive' }] }, { ...bucket, id: 'b-cold', name: 'Cold pitches', code: 'CP', steps: [{ id: 'c1', kind: 'unsubscribe' as const, label: 'Unsubscribe' }, { id: 'c2', kind: 'archive' as const, label: 'Archive' }] }];

function App() {
  const [thread, setThread] = useState<string | undefined>();
  return (
    <div id="host" style={{ position: 'relative', width: w, height: h, background: dark ? '#2a2a2e' : '#d4d4d8', overflow: 'hidden', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ padding: 24, color: 'var(--foreground)' }}>Overview stays visible behind the panel.</div>
      <ItemThreadPanel item={{ ...item, thread }} bucket={item.id === emailItem.id ? bucket : undefined} source={source} workspace={workspace} project={project} agentLabel="Claude · Work"
        context={{ itemId: item.id, queue }} itemsById={itemsById} now={NOW} onClose={noop} onNavigate={noop} onDecision={noop} onToggleFollowThrough={noop} onTogglePin={noop} onDraftChange={noop}
        onThreadStarted={(_, id) => setThread(id)} onAction={noop}
        buckets={fixtureBuckets} onAddToBucket={async () => undefined} onNewBucketFromItem={noop} hostAvailable={false}
        chat={{ accounts: [{ id: 'a1', name: 'Claude · Work', provider: 'claude' }, { id: 'a2', name: 'ChatGPT', provider: 'codex' }], projects: [{ id: 'p1', name: 'Freddai' }], defaultAccount: 'a1', defaultProject: 'p1' }} />
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
