import { CircleAlert, CircleCheck, LoaderCircle, MessageSquare, ShieldQuestion } from 'lucide-react';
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

/** Live card for another thread: title, project and status. The whole card opens the thread; pinnable cards add a separate pin toggle. Shared by Mac and iPhone. */
export function ThreadCard({ threadId, projectId, label, titleHint, error, showModel, pinnable }: { threadId?: string; projectId?: string; label?: string; titleHint?: string; error?: string; showModel?: boolean; /** Offers a Pin task toggle in the corner. Only for cards of tasks Master Chief started. */ pinnable?: boolean }) {
  const links = useThreadLinks();
  const info = threadId ? links?.threadInfo(threadId) : undefined;
  const status: ThreadLinkStatus = info?.status ?? (error ? 'failed' : 'unknown');
  const title = info?.title || titleHint || 'Thread';
  const projectName = info?.projectName || (projectId ? links?.projectName?.(projectId) : undefined);
  const projectColor = info?.projectColor || (projectId ? links?.projectColor?.(projectId) : undefined);
  const detail = info?.error || error;
  const modelShown = !!showModel && !!threadId && !error;
  const body = <>
    <MessageSquare size={15} aria-hidden="true" className="thread-card-icon" />
    <span className="thread-card-text">
      {label && <small className="thread-card-label">{label}</small>}
      <strong title={title}>{title}</strong>
      {modelShown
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
        : projectName && <small className="thread-card-meta">{projectName}</small>}
      {detail && <small className="thread-card-meta">{detail}</small>}
    </span>
    {statusLabel[status] && <span className="thread-card-status" data-status={status} role="status"><StatusIcon status={status} />{statusLabel[status]}</span>}
  </>;
  if (!threadId || !links) return <div className="thread-card" data-status={status} data-static="true" data-launch={modelShown || undefined}>{body}</div>;
  const open = <button type="button" className="thread-card" data-status={status} data-launch={modelShown || undefined} aria-label={`Open thread: ${title}`} onClick={() => links.openThread(threadId)}>{body}</button>;
  const setPinned = links.setPinned;
  if (!pinnable || !setPinned || !info) return open;
  // The pin is a sibling of the open button (nested buttons are invalid) and sits in the card's top-right corner.
  return <div className="thread-card-wrap" data-pinnable="true">
    {open}
    <span className="thread-card-pin" onClick={event => event.stopPropagation()}><PinControl noun="task" iconSize={14} pinned={!!info.pinned} onToggle={pinned => setPinned(threadId, pinned)} /></span>
  </div>;
}
