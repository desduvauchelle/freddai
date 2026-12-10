import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { HomeViewMenu } from "./HomeViewMenu";
import { useHomeColumns } from "./home-columns";
import { RECENT_LIMIT_MAX, useRecentLimit, useShowHiddenProjects } from "./home-view-options";

/** Dashboard view options, rendered in the titlebar. State lives in the shared home-view stores the dashboard reads. */
export function HomeTitlebarControls({ hiddenCount, onAddProject }: { hiddenCount: number; onAddProject: () => void }) {
  const [columns, setColumns] = useHomeColumns();
  const [recentLimit, setRecentLimit] = useRecentLimit();
  const [showHidden, setShowHidden] = useShowHiddenProjects();
  return <TooltipProvider>
    <HomeViewMenu triggerVariant="ghost" onAddProject={onAddProject} showHidden={showHidden} onShowHiddenChange={setShowHidden} hiddenCount={hiddenCount}
      recentLimit={recentLimit} recentLimitMax={RECENT_LIMIT_MAX} onRecentLimitChange={setRecentLimit} columns={columns} onColumnsChange={setColumns} />
  </TooltipProvider>;
}
