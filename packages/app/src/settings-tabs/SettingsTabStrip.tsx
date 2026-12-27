import { useLayoutEffect, useRef } from "react";
import { TabsList, TabsTrigger } from "@freddai/ui/components/tabs";
import { SETTINGS_TABS, type SettingsTabId } from "./tabs";
import "./settings-tabs.css";

/** One row of Settings tabs. It scrolls sideways when the tabs do not fit, and keeps the selected tab in view. Render inside `Tabs`. */
export function SettingsTabStrip({ value, visible }: { value: SettingsTabId; visible?: ReadonlySet<SettingsTabId> }) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = strip.current, tab = row?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!row || !tab) return;
    // Only the row moves: scrollIntoView would also scroll the page or the sheet around it.
    const from = row.getBoundingClientRect(), to = tab.getBoundingClientRect(), peek = 40;
    if (to.left - peek < from.left) row.scrollLeft += to.left - peek - from.left;
    else if (to.right + peek > from.right) row.scrollLeft += to.right + peek - from.right;
  }, [value]);
  return <div className="settings-tab-strip" ref={strip}>
    <TabsList variant="line" aria-label="Settings tabs">
      {SETTINGS_TABS.filter(tab => !visible || visible.has(tab.id)).map(tab => <TabsTrigger key={tab.id} value={tab.id}>{tab.label}</TabsTrigger>)}
    </TabsList>
  </div>;
}
