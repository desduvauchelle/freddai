import { useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@freddai/ui/components/sheet';
import { useSheetRole } from './native-sheet';

/** Keeps a picture of a hosted sheet that was unmounted outright, so the native sheet does not slide away empty. `use-web-overlay` removes it. */
export const SHEET_GHOST = 'companion-sheet-ghost';
function leaveGhost(content: HTMLElement) {
  const ghost = content.cloneNode(true) as HTMLElement;
  ghost.classList.add(SHEET_GHOST);
  ghost.removeAttribute('role'); ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true;
  document.body.append(ghost);
  const copies = ghost.querySelectorAll('*');
  content.querySelectorAll('*').forEach((element, i) => { if (element.scrollTop) copies[i].scrollTop = element.scrollTop; });
}

/**
 * The companion's bottom sheet: grabber, title and content. In the iOS app it is a real iOS sheet, closed by swiping down, so it has no X.
 * Elsewhere (browser, desktop) nothing can be swiped and it keeps the close button.
 * `locked` keeps it open while a request is in flight.
 */
export function CompanionSheet({ open, onOpenChange, title, description, className = '', titleClassName, locked = false, children }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string; className?: string; titleClassName?: string; locked?: boolean; children: ReactNode;
}) {
  const id = useId();
  const role = useSheetRole(id);
  const change = useRef(onOpenChange);
  useEffect(() => { change.current = onOpenChange; });
  const close = useCallback(() => change.current(false), []);
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="bottom" className={`companion-settings-sheet ${className}`} showCloseButton={role === 'web'} data-sheet-role={role}
      overlayClassName={role === 'host' ? 'companion-native-sheet-overlay' : undefined} modal={{ id, hostable: true, closing: !open, locked, close }}>
      {role === 'host' && <Ghost />}
      <div className="companion-settings-grabber" aria-hidden="true" />
      <SheetHeader><SheetTitle className={titleClassName}>{title}</SheetTitle><SheetDescription>{description}</SheetDescription></SheetHeader>
      {children}
    </SheetContent>
  </Sheet>;
}

function Ghost() {
  const marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const content = marker.current?.closest<HTMLElement>('[data-slot="sheet-content"]');
    // Still `open` at unmount: the owner dropped it without closing it first, so there was no exit phase.
    return () => { if (content?.dataset.state === 'open' && document.documentElement.dataset.nativeSheet === 'open') leaveGhost(content); };
  }, []);
  return <span ref={marker} hidden />;
}
