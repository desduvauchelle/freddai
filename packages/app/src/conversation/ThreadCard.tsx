import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, CircleAlert, CircleCheck, LoaderCircle, MessageSquare, ShieldQuestion } from 'lucide-react';
import { PinControl } from './PinControl';
import { ProjectPill } from '../ProjectPill';
import '../desktop/composer-agent-picker.css';
import { useThreadLinks, type ThreadLinkStatus } from './ThreadLinksContext';
import './ThreadCard.css';

const statusLabel: Record<ThreadLinkStatus, string> = { running: 'Running', waiting: 'Needs approval', done: 'Done', failed: 'Failed', interrupted: 'Stopped', unknown: '' };

function StatusIcon({ status }: { status: ThreadLinkStatus }) {
  if (status === 'running') return <LoaderCircle size={12} aria-hidden="true" className="thread-card-spinner" />;
  if (status === 'waiting') return <ShieldQuestion size={12} aria-hidden="true" />;
  if (status === 'done') return <CircleCheck size={12} aria-hidden="true" />;
  if (status === 'failed' || status === 'interrupted') return <CircleAlert size={12} aria-hidden="true" />;
  return null;
}

/**
 * The card's layout, without the thread lookup: icon, eyebrow, title, meta and status chip. `ThreadCard` feeds it from the live thread list; the
 * Master Chief / manager Board feeds it its own rows, so a to-do, a thread and a schedule all look like the card the chat shows.
 * `stacked` is the list form: the title runs the full card width (two lines at most), the status chip joins the project and time on the meta row,
 * and `actions` plus the on-demand `details` sit in a footer inside the card (siblings of the open button, never nested in it).
 */
export function ThreadCardView({ title, label, icon = <MessageSquare size={15} aria-hidden="true" className="thread-card-icon" />, meta, detail, status = 'unknown', statusText = statusLabel[status], launch, stacked, onOpen, openLabel, corner, actions, details, busy }: {
  title: string; label?: string; /** Leading icon; pass null for none. */ icon?: ReactNode; /** Meta line(s) under the title. */ meta?: ReactNode; /** One muted line under the meta (an error). */ detail?: string;
  status?: ThreadLinkStatus; /** Chip text; defaults to the status' own label, empty hides the chip. */ statusText?: string; launch?: boolean; stacked?: boolean;
  onOpen?: () => void; openLabel?: string; /** Top-right corner control (the pin). */ corner?: ReactNode;
  /** Stacked only: buttons at the right of the footer. */ actions?: ReactNode; /** Stacked only: long text shown when the user asks for it. */ details?: string; busy?: boolean;
}) {
  const [expanded, setExpanded] = useState(false), detailsId = useId(), metaId = useId();
  const chip = statusText ? <span className="thread-card-status" data-status={status} role={stacked ? undefined : 'status'}><StatusIcon status={status} />{statusText}</span> : null;
  const body = <>
    {icon}
    <span className="thread-card-text">
      {label && <small className="thread-card-label">{label}</small>}
      <strong title={title}>{title}</strong>
      {stacked ? <span className="thread-card-meta-row" id={metaId}>{chip}{meta}</span> : meta}
      {detail && <small className="thread-card-meta thread-card-reason">{detail}</small>}
    </span>
    {!stacked && chip}
  </>;
  // The open button is named "Open thread: <title>"; in the list form its status, project and time are its description, so a screen reader still hears them.
  const card = onOpen
    ? <button type="button" className="thread-card" data-status={status} data-launch={launch || undefined} aria-label={openLabel ?? `Open thread: ${title}`} aria-describedby={stacked ? metaId : undefined} onClick={onOpen}>{body}</button>
    : <div className="thread-card" data-status={status} data-static="true" data-launch={launch || undefined}>{body}</div>;
  if (!stacked) {
    if (!corner) return card;
    // The pin is a sibling of the open button (nested buttons are invalid) and sits in the card's top-right corner.
    return <div className="thread-card-wrap" data-pinnable="true">{card}{corner}</div>;
  }
  return <div className="thread-card-wrap" data-stacked="true" data-status={status} data-busy={busy || undefined}>
    {card}
    {(details || actions) && <div className="thread-card-foot">
      {details && <button type="button" className="thread-card-more" aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(v => !v)}>{expanded ? 'Hide details' : 'Details'}<ChevronDown size={13} aria-hidden="true" /></button>}
      {actions && <span className="thread-card-actions">{actions}</span>}
    </div>}
    {details && expanded && <p id={detailsId} className="thread-card-details">{details}</p>}
  </div>;
}

/** Live card for another thread: title, project and status. The whole card opens the thread; pinnable cards add a separate pin toggle. Shared by Mac and iPhone. */
export function ThreadCard({ threadId, projectId, label, titleHint, error, showModel, pinnable }: { threadId?: string; projectId?: string; label?: string; titleHint?: string; error?: string; showModel?: boolean; /** Offers a Pin task toggle in the corner. Only for cards of tasks Master Chief started. */ pinnable?: boolean }) {
  const links = useThreadLinks();
  const info = threadId ? links?.threadInfo(threadId) : undefined;
  const status: ThreadLinkStatus = info?.status ?? (error ? 'failed' : 'unknown');
  const title = info?.title || titleHint || 'Thread';
  const projectName = info?.projectName || (projectId ? links?.projectName?.(projectId) : undefined);
  const projectColor = info?.projectColor || (projectId ? links?.projectColor?.(projectId) : undefined);
  const modelShown = !!showModel && !!threadId && !error;
  const meta = modelShown
    // Project first, then assistant · account · model, on one line that wraps when narrow. Each item truncates inside its own box, so nothing can push into the status chip or the pin.
    ? <span className="thread-card-meta-row" data-testid="thread-card-meta-row">
      {projectName && <span className="thread-card-meta-item thread-card-project">{projectColor ? <ProjectPill name={projectName} color={projectColor} /> : <small className="thread-card-meta">{projectName}</small>}</span>}
      <span className="thread-card-meta-item thread-card-model-item" data-testid="thread-card-model" data-model-known={info?.model ? 'true' : 'false'} title={info?.model}>
        {info?.modelParts
          // The composer pill's own recipe and classes: assistant and account in the account's colour, then the level.
          ? <span className="composer-agent-trigger-label"><strong style={{ color: info.modelParts.color }}>{info.modelParts.assistant}</strong>{' '}<span className="composer-agent-trigger-level">· {info.modelParts.level}</span></span>
          : <small className="thread-card-meta thread-card-model">{info?.model ?? 'Model not recorded'}</small>}
      </span>
    </span>
    : projectName && <small className="thread-card-meta">{projectName}</small>;
  const setPinned = links?.setPinned;
  const opens = !!threadId && !!links;
  return <ThreadCardView title={title} label={label} meta={meta} detail={info?.error || error} status={status} launch={modelShown}
    onOpen={opens ? () => links.openThread(threadId) : undefined}
    corner={opens && pinnable && setPinned && info ? <span className="thread-card-pin" onClick={event => event.stopPropagation()}><PinControl noun="task" iconSize={14} pinned={!!info.pinned} onToggle={pinned => setPinned(threadId, pinned)} /></span> : undefined} />;
}
