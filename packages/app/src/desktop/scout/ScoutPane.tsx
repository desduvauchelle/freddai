import { memo, useState } from "react";
import { Ellipsis } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { ScoutApp, type ScoutAppProps } from "./ScoutApp";
import { COLUMN_CHOICES, useOverviewColumns, type ColumnsPreference } from "./overview/columnsPreference";
import { TitlebarSectionItems } from "../TitlebarSectionItems";
import { TitlebarEndSlotContext, TitlebarSectionsContext, TitlebarSlotContext, type TitlebarSection } from "../titlebar-slot";
import "./scout-pane.css";

/**
 * Scout as a pane of the Freddai workspace. Freddai's own titlebar is global, so the pane carries its own header row:
 * it hosts the slots Scout's page header portals into (controls, chat button) and the "..." menu that lists the page's
 * sections (Buckets, Sources, Activity, Automation threads). Without the sections context those pages are unreachable.
 */
export const ScoutPane = memo(function ScoutPane(props: ScoutAppProps) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [end, setEnd] = useState<HTMLElement | null>(null);
  const [sections, setSections] = useState<TitlebarSection[]>([]);
  const [columns, setColumns] = useOverviewColumns();
  return (
    <div className="scout-pane-root">
      <header className="scout-pane-header" aria-label="Scout header">
        <div className="titlebar-slot" ref={setSlot} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="More actions" title="More actions" data-testid="more-actions"><Ellipsis size={16} /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="titlebar-menu">
            <TitlebarSectionItems sections={sections} />
            <DropdownMenuLabel className="titlebar-menu-label">Overview columns</DropdownMenuLabel>
            <DropdownMenuRadioGroup className="titlebar-columns-row" aria-label="Overview columns" value={String(columns)} onValueChange={v => setColumns((v === "auto" ? "auto" : Number(v)) as ColumnsPreference)}>
              {(["auto", ...COLUMN_CHOICES] as const).map(c => (
                <DropdownMenuRadioItem key={c} value={String(c)} className="titlebar-columns-choice" data-testid={`columns-choice-${c}`} onSelect={e => e.preventDefault()}>{c === "auto" ? "Auto" : c}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="titlebar-end" ref={setEnd} />
      </header>
      <div className="scout-pane">
        <TitlebarSlotContext.Provider value={slot}>
          <TitlebarEndSlotContext.Provider value={end}>
            <TitlebarSectionsContext.Provider value={setSections}>
              <ScoutApp {...props} />
            </TitlebarSectionsContext.Provider>
          </TitlebarEndSlotContext.Provider>
        </TitlebarSlotContext.Provider>
      </div>
    </div>
  );
});
