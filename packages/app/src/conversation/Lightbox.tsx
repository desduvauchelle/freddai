import { createContext, useContext, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Ellipsis, X, type LucideIcon } from 'lucide-react';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@freddai/ui/components/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@freddai/ui/components/dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@freddai/ui/components/tooltip';
import type { GalleryBinding } from './LightboxGallery';
import type { LightboxFlight } from './lightboxFlight';

export type LightboxAction = {
  id: string;
  /** aria-label, tooltip and menu text. */
  label: string;
  icon: LucideIcon;
  run: () => void;
  /** Wide screens show it in the bar, narrow ones (≤480px) move it into the More menu. */
  narrowOverflow?: boolean;
};
export type LightboxToolbarSpec = {
  primary: LightboxAction[];
  overflow?: LightboxAction[];
  /** Muted, ellipsised, non-interactive first line of the More menu (file path or URL); the full text is its title. */
  overflowHeader?: string;
};

/** A tooltip is a dismissable layer and eats the first Escape; route it to the lightbox's own (animated) close so one Escape always closes. */
const CloseContext = createContext<() => void>(() => {});
function Tip({ children }: { children: ReactNode }) {
  const close = useContext(CloseContext);
  return <TooltipContent onEscapeKeyDown={() => close()}>{children}</TooltipContent>;
}

function IconButton({ label, tooltip = label, icon: Icon, onClick, disabled, className = '' }: {
  label: string; tooltip?: string; icon: LucideIcon; onClick?: () => void; disabled?: boolean; className?: string;
}) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <button type="button" className={`lightbox-btn ${className}`.trim()} aria-label={label} disabled={disabled} onClick={onClick}><Icon size={16} aria-hidden="true" /></button>
    </TooltipTrigger>
    <Tip>{tooltip}</Tip>
  </Tooltip>;
}

function Toolbar({ nav, spec }: { nav: GalleryBinding['nav']; spec: LightboxToolbarSpec }) {
  const overflow = [...(spec.primary.filter(a => a.narrowOverflow)), ...(spec.overflow ?? [])];
  return <div className="lightbox-toolbar" role="toolbar" aria-label="Image actions">
    {nav && <>
      <IconButton label="Previous image" tooltip="Previous image (←)" icon={ChevronLeft} disabled={!nav.hasPrev} onClick={nav.prev} />
      <span className="lightbox-counter" aria-label={`Image ${nav.index} of ${nav.total}`}>{nav.index} / {nav.total}</span>
      <IconButton label="Next image" tooltip="Next image (→)" icon={ChevronRight} disabled={!nav.hasNext} onClick={nav.next} />
      <span className="lightbox-sep" aria-hidden="true" />
    </>}
    {spec.primary.map(a => <IconButton key={a.id} label={a.label} icon={a.icon} onClick={a.run} className={a.narrowOverflow ? 'lightbox-wide-only' : ''} />)}
    {overflow.length > 0 && <>
      <span className="lightbox-sep" aria-hidden="true" />
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild><button type="button" className="lightbox-btn" aria-label="More actions"><Ellipsis size={16} aria-hidden="true" /></button></DropdownMenuTrigger>
          </TooltipTrigger>
          <Tip>More actions</Tip>
        </Tooltip>
        <DropdownMenuContent side="top" align="end" className="lightbox-menu" onKeyDown={event => event.stopPropagation()}>
          {spec.overflowHeader && <DropdownMenuLabel className="lightbox-menu-header" title={spec.overflowHeader}>{spec.overflowHeader}</DropdownMenuLabel>}
          {overflow.map(a => <DropdownMenuItem key={a.id} className={a.narrowOverflow ? 'lightbox-narrow-only' : ''} onSelect={a.run}><a.icon size={16} aria-hidden="true" />{a.label}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    </>}
  </div>;
}

/**
 * Full-viewport lightbox shell. Images pass `flight` (thumbnail-to-fullscreen animation) and `toolbar` (the compact bottom pill);
 * videos use it as a plain dialog and keep their own action row as `children`.
 */
export function Lightbox({ open, onOpenChange, src, alt, title, description, children, media, gallery, flight, toolbar, toast, trigger, onImageError }: {
  open: boolean; onOpenChange: (open: boolean) => void; src: string; alt: string; title: string; description: string;
  children?: ReactNode; media?: ReactNode; gallery?: GalleryBinding; flight?: LightboxFlight; toolbar?: LightboxToolbarSpec;
  /** Shown just above the toolbar. */
  toast?: ReactNode;
  /** Optional Radix trigger element (keeps default focus return when there is no gallery). */
  trigger?: ReactNode;
  onImageError?: () => void;
}) {
  const change = gallery ? gallery.onOpenChange : onOpenChange;
  const handleOpenChange = (next: boolean) => {
    if (next) { flight?.capture(); change(true); return; }
    if (flight) flight.requestClose(() => change(false)); else change(false);
  };
  return <Dialog open={open} onOpenChange={handleOpenChange}>
    {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
    <DialogContent className="generated-lightbox" showCloseButton={!toolbar} data-flight={flight ? 'true' : undefined}
      onEscapeKeyDown={e => e.stopPropagation()}
      onOpenAutoFocus={toolbar ? event => { event.preventDefault(); (event.target as HTMLElement | null)?.focus({ preventScroll: true }); } : undefined}
      {...gallery?.contentProps}>
      {flight && <div className="generated-lightbox-backdrop" data-flight-backdrop="" aria-hidden="true" />}
      <DialogHeader className="sr-only"><DialogTitle>{title}</DialogTitle><DialogDescription>{gallery ? gallery.describe(description) : description}</DialogDescription></DialogHeader>
      {gallery && <div className="sr-only" aria-live="polite" aria-atomic="true">{gallery.announcement}</div>}
      <div className="generated-lightbox-stage" onClick={event => { if (event.target === event.currentTarget) handleOpenChange(false); }}>
        {media ?? <img key={src} ref={flight?.imgRef} src={src} alt={alt} referrerPolicy="no-referrer"
          onError={() => { flight?.onImageError(); onImageError?.(); }} />}
      </div>
      {toolbar && <CloseContext.Provider value={() => handleOpenChange(false)}><TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <DialogClose asChild><button type="button" className="lightbox-btn lightbox-close" aria-label="Close" data-flight-chrome=""><X size={16} aria-hidden="true" /></button></DialogClose>
          </TooltipTrigger>
          <Tip>Close (Esc)</Tip>
        </Tooltip>
        <div className="lightbox-dock" data-flight-chrome="">
          {toast}
          {(gallery?.nav || toolbar.primary.length > 0 || (toolbar.overflow?.length ?? 0) > 0) && <Toolbar nav={gallery?.nav ?? null} spec={toolbar} />}
        </div>
      </TooltipProvider></CloseContext.Provider>}
      {children}
    </DialogContent>
  </Dialog>;
}
