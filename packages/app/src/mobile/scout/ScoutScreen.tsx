import { useState, type ComponentType } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { SCOUT_TABS, SCOUT_UPDATE_MAC_MESSAGE, scoutAvailable, type ScoutTabId, type ScoutTabProps } from './types';
import { InflowTab } from './tabs/InflowTab';
import { FeedTab } from './tabs/FeedTab';
import { OverviewTab } from './tabs/OverviewTab';
import { BucketsTab } from './tabs/BucketsTab';
import { SourcesTab } from './tabs/SourcesTab';
import { ScoutInboxScope } from './components/InboxScope';

const TABS: Record<ScoutTabId, ComponentType<ScoutTabProps>> = { inflow: InflowTab, feed: FeedTab, overview: OverviewTab, buckets: BucketsTab, sources: SourcesTab };

/** Full-screen Scout section (mail triage on the paired Mac). Tabs: Inflow, Feed, Overview, Buckets, Sources. One inbox filter ("All" or one inbox) sits above every tab. */
export function ScoutScreen({ client, snapshot, initialTab = 'inflow', onBack, desktop }: ScoutTabProps & { initialTab?: ScoutTabId; onBack: () => void; desktop?: boolean }) {
  const [tab, setTab] = useState<ScoutTabId>(initialTab);
  const available = scoutAvailable(client, snapshot);
  const Tab = TABS[tab];
  return <section className="companion-schedules-screen companion-scout-screen" data-desktop={desktop || undefined} aria-label="Scout">
    <header className="companion-schedules-header">
      <Button variant="ghost" size="icon" aria-label="Back" onClick={onBack}><ArrowLeft /></Button>
      <h1>Scout</h1>
    </header>
    {available && <div className="companion-scout-tabs" role="tablist" aria-label="Scout sections">
      {SCOUT_TABS.map(t => <button key={t.id} type="button" role="tab" id={`scout-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="scout-tabpanel" onClick={() => setTab(t.id)}>{t.label}</button>)}
    </div>}
    <div className="companion-schedules-body" id="scout-tabpanel" role={available ? 'tabpanel' : undefined} aria-labelledby={available ? `scout-tab-${tab}` : undefined}>
      {available ? <ScoutInboxScope client={client}><Tab key={tab} client={client} snapshot={snapshot} /></ScoutInboxScope> : <p role="status" className="companion-scout-update">{SCOUT_UPDATE_MAC_MESSAGE}</p>}
    </div>
  </section>;
}
