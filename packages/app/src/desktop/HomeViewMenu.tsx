import { FolderPlus, SlidersHorizontal } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { HOME_COLUMNS_OPTIONS, type HomeColumns } from "./home-columns";
import { OFFICE_VERSIONS, useOfficeVersion, type OfficeVersion } from "../officeShared/officeVersion";

export type HomeViewMenuProps = {
  onAddProject?: () => void;
  showHidden: boolean;
  onShowHiddenChange: (show: boolean) => void;
  hiddenCount: number;
  recentLimit: number;
  recentLimitMax: number;
  onRecentLimitChange: (n: number) => void;
  columns: HomeColumns;
  onColumnsChange: (columns: HomeColumns) => void;
  /** Trigger look: the titlebar uses "ghost". */
  triggerVariant?: "outline" | "ghost";
};

/** One "View options" dropdown for the dashboard Projects header: projects, threads per project, columns. */
export function HomeViewMenu({ onAddProject, showHidden, onShowHiddenChange, hiddenCount, recentLimit, recentLimitMax, onRecentLimitChange, columns, onColumnsChange, triggerVariant = "outline" }: HomeViewMenuProps) {
  const keepOpen = (e: Event) => e.preventDefault();
  // Same persisted store the office's own picker uses (no second source of truth).
  const [officeVersion, setOfficeVersion] = useOfficeVersion();
  return <DropdownMenu>
    <Tooltip>
      <TooltipTrigger asChild>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant={triggerVariant} size="icon" className="home-projects-icon" aria-label="View options"><SlidersHorizontal size={15} aria-hidden="true" /></Button>
        </DropdownMenuTrigger>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>View options</TooltipContent>
    </Tooltip>
    <DropdownMenuContent align="end" className="home-project-menu home-view-menu">
      <DropdownMenuLabel className="home-view-menu-label">Virtual office</DropdownMenuLabel>
      <DropdownMenuRadioGroup aria-label="Virtual office" className="home-view-segments home-view-segments-3" value={officeVersion} onValueChange={v => setOfficeVersion(v as OfficeVersion)}>
        {OFFICE_VERSIONS.map(o => <DropdownMenuRadioItem key={o.id} value={o.id} className="home-view-segment" aria-label={o.label} title={o.hint} onSelect={keepOpen}>{o.label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="home-view-menu-label">Projects</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => onAddProject?.()}><FolderPlus size={14} aria-hidden="true" />Add project</DropdownMenuItem>
      <DropdownMenuCheckboxItem className="home-view-menu-check" checked={showHidden} onCheckedChange={onShowHiddenChange} onSelect={keepOpen}>
        <span>Show hidden projects</span>{hiddenCount > 0 && <span className="home-view-menu-count" aria-label={`${hiddenCount} hidden`}>{hiddenCount}</span>}
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="home-view-menu-label">Threads per project</DropdownMenuLabel>
      <DropdownMenuRadioGroup aria-label="Threads per project" className="home-view-segments" value={String(recentLimit)} onValueChange={v => onRecentLimitChange(Number(v))}>
        {Array.from({ length: recentLimitMax + 1 }, (_, n) => <DropdownMenuRadioItem key={n} value={String(n)} className="home-view-segment" aria-label={n === 0 ? "None" : String(n)} onSelect={keepOpen}>{n}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="home-view-menu-label">Columns</DropdownMenuLabel>
      <DropdownMenuRadioGroup aria-label="Columns" className="home-view-segments" value={String(columns)} onValueChange={v => onColumnsChange(v === "auto" ? "auto" : Number(v) as HomeColumns)}>
        {HOME_COLUMNS_OPTIONS.map(c => <DropdownMenuRadioItem key={c} value={String(c)} className="home-view-segment" aria-label={c === "auto" ? "Auto" : String(c)} onSelect={keepOpen}>{c === "auto" ? "Auto" : c}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}
