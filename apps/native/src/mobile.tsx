import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Pairing } from '@freddai/app/mobile-pairing';
import { MobileApp } from '@freddai/app/mobile';
import { nativeCompanionClient } from '@freddai/app/mobile-client';
import '@freddai/ui/styles.css';

const root = createRoot(document.getElementById('root')!);
// Simulator-only fixture mode: VITE_COMPANION_FIXTURE=1 at build time. Replaced by `false` in device builds, so the dynamic import is dead code and never bundled.
if (import.meta.env.VITE_COMPANION_FIXTURE === '1') {
  // Fixture runs always start with an empty outbox: unacknowledged prompts persisted by an earlier UI test run would otherwise be re-sent at launch and
  // pollute the next run's send counts. Production builds never contain this line (the branch is dead code there).
  try { localStorage.removeItem('freddai.companion.outbox.v1'); } catch { /* storage unavailable */ }
  void import('@freddai/app/mobile-fixture').then(({ createFixtureClient }) => {
    // VITE_COMPANION_FIXTURE_LATENCY="300-1500" delays every fake Mac call like the relay does.
    const latency = /^(\d+)-(\d+)$/.exec(import.meta.env.VITE_COMPANION_FIXTURE_LATENCY ?? '');
    const client = createFixtureClient({ many: import.meta.env.VITE_COMPANION_FIXTURE_MANY === '1', stallReplies: import.meta.env.VITE_COMPANION_FIXTURE_STALL === '1', latencyMs: latency ? [Number(latency[1]), Number(latency[2])] : undefined, realShape: import.meta.env.VITE_COMPANION_FIXTURE_REAL_SHAPE === '1' });
    root.render(<StrictMode><MobileApp client={client} onPairAgain={() => {}} /></StrictMode>);
  });
} else {
  root.render(<StrictMode><Pairing>{pairAgain => <MobileApp client={nativeCompanionClient} onPairAgain={pairAgain} />}</Pairing></StrictMode>);
}
