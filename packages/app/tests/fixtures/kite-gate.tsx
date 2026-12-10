import { createRoot } from 'react-dom/client';
import { MobileApp } from '../../src/mobile/MobileApp';
import { disconnectedClient, type CompanionSnapshot } from '../../src/mobile/companion';
import { writeSnapshotCache } from '../../src/mobile/snapshot-cache';
import '../../src/mobile/mobile.css';
import '@freddai/ui/styles.css';
// ?cache=1 seeds the saved snapshot (a refresh); without it this is a first load. The live snapshot never answers, so the pending state stays on screen.
const snap: CompanionSnapshot = {
  projects: [{ id: 'a', name: 'Alpha', color: '#6aa6ff', canStart: true }, { id: 'b', name: 'Beta', color: '#f2a65a', canStart: true }],
  threads: [{ id: 't1', project: 'a', title: 'Fix login redirect', status: 'done', updated: Date.now() - 60_000, canReply: true, queued: 0, error: null, messages: [] }, { id: 't2', project: 'b', title: 'Plan release notes', status: 'running', updated: Date.now() - 5_000, canReply: true, queued: 0, error: null, messages: [] }],
};
localStorage.clear();
if (new URLSearchParams(location.search).get('cache') === '1') writeSnapshotCache(snap);
createRoot(document.getElementById('root')!).render(<MobileApp desktop client={{ ...disconnectedClient, snapshot: () => new Promise<CompanionSnapshot>(() => {}) }} />);
