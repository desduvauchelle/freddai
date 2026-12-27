import type { ReactNode } from 'react';
import { CompanionSheet } from '../../CompanionSheet';

/**
 * Bottom sheet for the Scout settings and editors: grabber, title, a scrolling body and a pinned footer for the buttons.
 * `busy` keeps the sheet open (a swipe or tap outside cannot drop an unsaved edit while a request is in flight).
 */
export function ScoutFormSheet({ open, onClose, title, description, busy, children, footer }: { open: boolean; onClose: () => void; title: string; description: string; busy?: boolean; children: ReactNode; footer?: ReactNode }) {
  return <CompanionSheet open={open} onOpenChange={o => { if (!o && !busy) onClose(); }} locked={busy} className="companion-scout-sheet" title={title} description={description}>
    <div className="companion-scout-sheet-body">{children}</div>
    {footer && <div className="companion-scout-sheet-footer">{footer}</div>}
  </CompanionSheet>;
}
