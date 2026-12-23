import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from '@freddai/ui/components/context-menu';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@freddai/ui/components/dropdown-menu';
import { Button } from '@freddai/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@freddai/ui/components/dialog';
import { ContextMenuSeparator } from '@freddai/ui/components/context-menu';
import { Briefcase, CalendarClock, Ellipsis, Eye, EyeOff, Pin, PinOff, Settings2, Trash2 } from 'lucide-react';
import { Fragment, memo, useState } from 'react';
import type { ReactNode } from 'react';
import { formatProjectName } from '../projectName';
import { Dot, labelStatus } from './ThreadStatus';
import { ThreadRowPin } from './ThreadRowPin';
import { threadListStatus } from './types';
import './home.css';

const real = (id: string) => !id.startsWith('pending:') && !id.startsWith('outbox:');

/** Shared project card presentation; each client supplies its own transport actions. */
export const ProjectTile = memo(function ProjectTile({ footer, onOpenManager, onOpenSchedules, scheduleCount, managerWaiting, project, hasThreads, recent, onTogglePin, actions, onOpen, onOpenThread, children, headerExtra, openLabel, uppercase, onSetHidden, onSetPinned, workspaceActions, gitActions, onOpenProjectSettings, revealActions, serverActions, serverIndicator, removeFromWorkspace, threadMenu }: {
  /** Rendered last in the card body (the project's page links). */
  footer?: ReactNode;
  /** Right-click menu items for a real thread row; right-clicking a row opens this instead of the project menu. */
  threadMenu?: (id: string) => ReactNode;
  /** Opens this project's Manager; shown as the first menu item. */
  onOpenManager?: () => void;
  managerWaiting?: boolean;
  /** Opens this project's scheduled tasks; shown right after Manager. */
  onOpenSchedules?: () => void;
  scheduleCount?: number;
  /** Confirmed, destructive "Remove from workspace" entry, shown last in red. */
  removeFromWorkspace?: { title: string; body: string; action: string; onConfirm: () => void };
  /** Dev server menu entries (start/stop/open) and the status dot shown next to the name. */
  serverActions?: (menu: 'context' | 'dropdown') => ReactNode;
  serverIndicator?: ReactNode;
  gitActions?: (menu: 'context' | 'dropdown') => ReactNode;
  /** "Reveal in Finder" entry (macOS desktop only), shown right after Project settings. */
  revealActions?: (menu: 'context' | 'dropdown') => ReactNode;
  workspaceActions?: (menu: 'context' | 'dropdown') => ReactNode;
  onOpenProjectSettings?: () => void;
  onSetHidden?: (hidden: boolean) => void;
  /** Pin to / unpin from the dashboard Pinned group (not the thread-row pin, which is onTogglePin). */
  onSetPinned?: (pinned: boolean) => void;
  uppercase?: boolean;
  openLabel?: string;
  project: { name: string; color: string; dashboard_hidden?: boolean; dashboard_pinned?: boolean }; hasThreads: boolean;
  recent: { id: string; title: string; status: ReturnType<typeof threadListStatus>; celebrate?: boolean; pinned?: boolean; }[];
  /** When set, each real thread row shows a pin toggle. */
  onTogglePin?: (id: string, pinned: boolean) => void;
  actions: ReactNode; onOpen: () => void; onOpenThread: (id: string) => void; children?: ReactNode;
  /** Rendered in the header row between the name and the menu (Studio: chat count + running marker). */
  headerExtra?: ReactNode;
}) {
  const hasMenu = !!(onOpenManager || onOpenSchedules || onOpenProjectSettings || onSetHidden || onSetPinned || workspaceActions || gitActions || revealActions || serverActions || removeFromWorkspace);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const card = <article className="home-tile" aria-label={`Project ${project.name}`}>
    <header>
      <button type="button" className="home-tile-open" title={openLabel ? (hasThreads ? `Open latest thread in ${project.name}` : `New thread in ${project.name}`) : `Show threads in ${project.name}`} aria-label={openLabel ?? `Show threads in ${project.name}`} onClick={onOpen}><strong role={openLabel ? "heading" : undefined} aria-level={openLabel ? 3 : undefined} style={{ color: project.color }}>{formatProjectName(project.name, uppercase)}</strong></button>
      <span className="home-tile-end">
      {headerExtra}
      {serverIndicator}
      {hasMenu && <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className="home-tile-more" aria-label={`More actions for ${project.name}`} title="More actions" onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}><Ellipsis size={14} /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="home-project-menu" onClick={e => e.stopPropagation()}>
          {onOpenManager && <DropdownMenuItem onSelect={onOpenManager}><Briefcase size={14} />Manager{managerWaiting && <span className="home-menu-waiting" role="img" aria-label="A thread is waiting for an answer" title="A thread is waiting for an answer" />}</DropdownMenuItem>}
          {onOpenSchedules && <DropdownMenuItem onSelect={onOpenSchedules}><CalendarClock size={14} />Scheduled tasks ({scheduleCount ?? 0})</DropdownMenuItem>}
          {gitActions?.('dropdown')}
          {serverActions?.('dropdown')}
          {onOpenProjectSettings && <DropdownMenuItem onSelect={onOpenProjectSettings}><Settings2 size={14} />Project settings…</DropdownMenuItem>}
          {revealActions?.('dropdown')}
          {onOpenProjectSettings && (onSetPinned || onSetHidden || workspaceActions) && <DropdownMenuSeparator />}
          {onSetPinned && <DropdownMenuItem onSelect={() => onSetPinned(!project.dashboard_pinned)}>{project.dashboard_pinned ? <><PinOff size={14} />Unpin project</> : <><Pin size={14} />Pin project</>}</DropdownMenuItem>}
          {onSetHidden && <DropdownMenuItem onSelect={() => onSetHidden(!project.dashboard_hidden)}>{project.dashboard_hidden ? <><Eye size={14} />Unhide project</> : <><EyeOff size={14} />Hide project</>}</DropdownMenuItem>}
          {workspaceActions?.('dropdown')}
          {removeFromWorkspace && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" data-danger="true" onSelect={() => setConfirmRemove(true)}><Trash2 size={14} className="text-destructive" />Remove from workspace</DropdownMenuItem>
          </>}
        </DropdownMenuContent>
      </DropdownMenu>}
      </span>
    </header>
    {actions}
    {!!recent.length && <ul className="home-recent" aria-label={`Recent threads in ${project.name}`}>
      {recent.map(thread => { const li = <li className={thread.celebrate ? "home-recent-celebrate" : undefined} onContextMenu={threadMenu && real(thread.id) ? e => e.stopPropagation() : undefined}><button type="button" className="home-recent-open" onClick={() => onOpenThread(thread.id)} title={`${thread.title || 'Untitled thread'} · ${labelStatus(thread.status)}`}><Dot status={thread.status} celebrate={thread.celebrate} /><span>{thread.title || 'Untitled thread'}</span>{thread.celebrate && <svg className="home-recent-check" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M2.5 6.5l2.5 2.5 4.5-5.5" pathLength="1" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>}</button>{onTogglePin && !thread.id.startsWith('pending:') && !thread.id.startsWith('outbox:') && <ThreadRowPin pinned={!!thread.pinned} onToggle={pinned => onTogglePin(thread.id, pinned)} />}</li>; return threadMenu && real(thread.id) ? <ContextMenu key={thread.id}><ContextMenuTrigger asChild>{li}</ContextMenuTrigger><ContextMenuContent className="thread-context-menu">{threadMenu(thread.id)}</ContextMenuContent></ContextMenu> : <Fragment key={thread.id}>{li}</Fragment>; })}    </ul>}
    {children}
    {footer}
    {project.dashboard_hidden && onSetHidden && <button type="button" className="home-empty-action" onClick={() => onSetHidden(false)}>Unhide</button>}
  </article>;
  const tile = hasMenu ? <ContextMenu><ContextMenuTrigger asChild>{card}</ContextMenuTrigger><ContextMenuContent className="home-project-menu">
    {onOpenManager && <ContextMenuItem onSelect={onOpenManager}><Briefcase size={14} />Manager{managerWaiting && <span className="home-menu-waiting" role="img" aria-label="A thread is waiting for an answer" title="A thread is waiting for an answer" />}</ContextMenuItem>}
    {onOpenSchedules && <ContextMenuItem onSelect={onOpenSchedules}><CalendarClock size={14} />Scheduled tasks ({scheduleCount ?? 0})</ContextMenuItem>}
    {gitActions?.('context')}
    {serverActions?.('context')}
    {onOpenProjectSettings && <ContextMenuItem onSelect={onOpenProjectSettings}><Settings2 size={14} />Project settings…</ContextMenuItem>}
    {revealActions?.('context')}
    {onSetPinned && <ContextMenuItem onSelect={() => onSetPinned(!project.dashboard_pinned)}>{project.dashboard_pinned ? <><PinOff size={14} />Unpin project</> : <><Pin size={14} />Pin project</>}</ContextMenuItem>}
    {onSetHidden && <ContextMenuItem onSelect={() => onSetHidden(!project.dashboard_hidden)}>{project.dashboard_hidden ? <><Eye size={14} />Unhide project</> : <><EyeOff size={14} />Hide project</>}</ContextMenuItem>}
    {workspaceActions?.('context')}
    {removeFromWorkspace && <>
      <ContextMenuSeparator />
      <ContextMenuItem data-danger="true" onSelect={() => setConfirmRemove(true)}><Trash2 size={14} />Remove from workspace</ContextMenuItem>
    </>}
  </ContextMenuContent></ContextMenu> : card;
  return <>{tile}{removeFromWorkspace && <Dialog open={confirmRemove} onOpenChange={setConfirmRemove}>
    <DialogContent showCloseButton={false} className="workspace-confirm">
      <DialogHeader><DialogTitle>{removeFromWorkspace.title}</DialogTitle><DialogDescription>{removeFromWorkspace.body}</DialogDescription></DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => setConfirmRemove(false)}>Cancel</Button>
        <Button type="button" variant="destructive" onClick={() => { setConfirmRemove(false); removeFromWorkspace.onConfirm(); }}>{removeFromWorkspace.action}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>}</>;
});
