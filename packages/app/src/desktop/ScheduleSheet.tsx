import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@freddai/ui/components/sheet";

/** Right-side sheet over the dashboard showing one scheduled task; closing it never navigates. */
export function ScheduleSheet({ name, onClose, children }: { name: string; onClose: () => void; children: ReactNode }) {
  const [visible, setVisible] = useState(true);
  const finishClose = useEffectEvent(onClose);
  // Keep the portal mounted for the sheet exit animation (same timing as ProjectSheet).
  useEffect(() => {
    if (visible) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => finishClose(), reduced ? 0 : 260);
    return () => window.clearTimeout(timer);
  }, [visible]);
  return <Sheet open={visible} onOpenChange={setVisible}>
    <SheetContent side="right" className="project-sheet schedule-sheet native-workspace w-[min(760px,96vw)] gap-0 p-0 sm:max-w-none" aria-describedby={undefined}>
      <SheetHeader className="project-sheet-header flex-row items-center gap-2 border-b py-3 pr-12">
        <SheetTitle className="min-w-0 flex-1 truncate">{name}</SheetTitle>
        <SheetDescription className="sr-only">Scheduled task</SheetDescription>
      </SheetHeader>
      <div className="schedule-sheet-body min-h-0 flex-1 overflow-y-auto p-3" data-testid="schedule-sheet">{children}</div>
    </SheetContent>
  </Sheet>;
}
