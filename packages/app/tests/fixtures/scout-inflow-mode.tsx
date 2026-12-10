// Offline fixture: Inflow inbox grouped by bucket with each bucket in a different mode (Off / Baby monitor / Automatic).
import { createRoot } from 'react-dom/client';
import { InflowInbox } from '../../src/desktop/scout/inflow/InflowInbox';
import { NOW, finishedCheck, testCheck, testState } from '../../src/desktop/scout/inflow/test-state';
import type { ScoutAuto } from '../../src/desktop/scout/buckets/auto-model';
import type { AutoBucketState } from '../../src/desktop/scout/auto-api';
import '@freddai/ui/styles.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const q = new URLSearchParams(location.search);
const dark = q.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';
const row = (id: string, mode: AutoBucketState['mode']): AutoBucketState => ({ bucket_id: id, name: id, mode, revision: 'r1', current_revision: 'r1', enforcement: 'enforced', paused: false, warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0 });
const state = { ...testState, sample: false, buckets: { ...testState.buckets, buckets: testState.buckets.buckets.map(b => ({ ...b, sourceIds: b.id === 'b-news' ? [] : ['s-gmail-lc'] })) } };
const auto: ScoutAuto = { loaded: true, canActivate: true, buckets: { 'b-news': row('b-news', 'draft'), 'b-bug': row('b-bug', 'training'), 'b-client': row('b-client', 'automatic') },
  refresh: async () => {}, activate: async () => ({ ok: true, text: 'ok' }), pause: async () => ({ ok: true, text: 'ok' }) };
localStorage.clear();
createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100vh', overflow: 'auto', background: 'var(--background)', color: 'var(--foreground)', fontFamily: 'system-ui, sans-serif' }}>
    <InflowInbox state={state} now={NOW} check={q.get('check') === 'done' ? finishedCheck : testCheck} auto={auto} onOpenItem={() => {}} onDecision={() => {}} onFinish={() => {}} onCreateBucket={() => {}} onMoveItem={async () => undefined} onOpenBucket={() => {}} />
  </div>);
