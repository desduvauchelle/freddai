import type { ReactNode } from 'react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@freddai/ui/components/sheet';

/**
 * Bottom sheet for the Scout settings and editors: grabber, title, a scrolling body and a pinned footer for the buttons.
 * `busy` keeps the sheet open (a swipe or tap outside cannot drop an unsaved edit while a request is in flight).
 */
export function ScoutFormSheet({ open, onClose, title, description, busy, children, footer }: { open: boolean; onClose: () => void; title: string; description: string; busy?: boolean; children: ReactNode; footer?: ReactNode }) {
  return <Sheet open={open} onOpenChange={o => { if (!o && !busy) onClose(); }}>
    <SheetContent side="bottom" className="companion-settings-sheet companion-scout-sheet">
      <div className="companion-settings-grabber" aria-hidden="true" />
      <SheetHeader><SheetTitle>{title}</SheetTitle><SheetDescription>{description}</SheetDescription></SheetHeader>
      <div className="companion-scout-sheet-body">{children}</div>
      {footer && <div className="companion-scout-sheet-footer">{footer}</div>}
    </SheetContent>
  </Sheet>;
}
