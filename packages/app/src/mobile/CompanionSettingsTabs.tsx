import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Tabs, TabsContent } from '@freddai/ui/components/tabs';
import { SettingsTabStrip } from '../settings-tabs/SettingsTabStrip';
import { SETTINGS_TABS, type SettingsTabId } from '../settings-tabs/tabs';

/**
 * The companion Settings sheet's tabs. A tab whose content is empty is not offered.
 * Every panel stays mounted, so a half-typed name or an open group survives switching tabs.
 */
export function CompanionSettingsTabs({ panels, footer }: { panels: Partial<Record<SettingsTabId, ReactNode>>; /** Shown under every tab (errors). */ footer?: ReactNode }) {
  const tabs = SETTINGS_TABS.filter(tab => panels[tab.id]);
  const [picked, setPicked] = useState<SettingsTabId>('agents');
  // A tab can go away while it is open (the Mac disconnects): fall back to the first one.
  const value = tabs.some(tab => tab.id === picked) ? picked : tabs[0].id;
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; }, [value]);
  return <Tabs className="companion-settings-tabs" value={value} onValueChange={next => setPicked(next as SettingsTabId)}>
    <SettingsTabStrip value={value} visible={new Set(tabs.map(tab => tab.id))} />
    <div className="companion-workspaces" ref={scroller}>
      {tabs.map(tab => <TabsContent key={tab.id} value={tab.id} forceMount hidden={tab.id !== value}>{panels[tab.id]}</TabsContent>)}
      {footer}
    </div>
  </Tabs>;
}
