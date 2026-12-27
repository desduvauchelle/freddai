import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, X } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import './split-pane.css';

/**
 * The workspace pane of the split view: a fixed column in the trailing safe area the native shell reserved (`--split-pane-width`), beside the
 * conversation. It shows `home` (what the conversation is working on) until a thread or board is opened from the chat; that slides in here, on top
 * of what was showing, with a close button that goes back to it. Home has no header: split view itself is turned off from the icon rail.
 * It is a portal on <body>, so nothing in the conversation's own layout (overflow, transforms, sheets) can clip or move it.
 */
export function SplitPane({ title, detail, depth = 0, onClose, onOpenFull, children }: {
  /** Name of what is showing: the opened thread or board. */
  title: string;
  /** True while a thread or board opened from the chat is on top of the home view. */
  detail: boolean;
  /** How many opened items are stacked; a change replays the slide-in. */
  depth?: number;
  /** Closes what is showing and returns the pane to what it showed before. */
  onClose: () => void;
  /** Makes the opened thread the conversation (the normal navigation it would have had without the pane). */
  onOpenFull?: () => void;
  children: ReactNode;
}) {
  if (typeof document === 'undefined') return null;
  return createPortal(<aside className="companion-split-pane" aria-label="Workspace" data-testid="split-pane" data-detail={detail || undefined}>
    {detail && <header className="companion-split-pane-header">
      <Button variant="ghost" size="icon" aria-label="Close pane" onClick={onClose}><X /></Button>
      <h2 className="companion-split-pane-title">{title}</h2>
      {onOpenFull && <Button variant="ghost" size="icon" aria-label="Open as the conversation" onClick={onOpenFull}><Maximize2 /></Button>}
    </header>}
    <div className="companion-split-pane-body" key={detail ? `detail-${depth}-${title}` : 'home'} data-slide={detail || undefined}>{children}</div>
  </aside>, document.body);
}
