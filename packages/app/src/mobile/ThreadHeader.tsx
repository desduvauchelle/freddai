import type { ReactNode } from 'react';
import { ArrowLeft, CircleAlert } from 'lucide-react';
import { Dormouse } from '../desktop/Dormouse';
import { MASCOT_PRIORITY } from '../desktop/mascot-state';

/**
 * Translucent floating header shared by every conversation screen (Commander and regular threads).
 * Native shells draw the menu and action buttons on the same row (transparent bar); this layer draws only the centred
 * avatar, an overlapping name pill and an optional count badge. Chat scrolls behind the blurred fade.
 * Height is `--companion-fh-h` (safe area + ~28px); the transcript is padded by the same variable via `.companion-fh-spacer`.
 */
export function ThreadHeader({ project, manager, attention, title, mood, mascotLabel, badge = 0, avatarLabel, onAvatar, onBack, error, expanded, callAction, avatar, showAvatar = true, sheet = false }: {
  project?: { name: string; color: string }; /** A project manager's chat: colour dot, project name and a muted "Manager" label instead of a title. */ manager?: { name: string; color: string }; attention?: string; callAction?: boolean; title: string; mood: number; mascotLabel: string; badge?: number; avatarLabel?: string; onAvatar?: () => void; onBack?: () => void; error?: string; expanded?: boolean; /** Replaces the default Dormouse art (a manager chat shows its chosen avatar). */ avatar?: ReactNode; /** False on iPhone/iPad regular threads: no avatar, the project name and thread title take the whole row between the native bar buttons. */ showAvatar?: boolean; /** The conversation is a sheet over the dashboard: no native menu button on the left, but a close button on the right. */ sheet?: boolean;
}) {
  const art = avatar ?? <Dormouse size={56} priority={MASCOT_PRIORITY.header + 2} mood={mood} label={mascotLabel} pauseControl={false} />;
  if (!showAvatar) return <header className="companion-fh" aria-label={`${title} header`}>
    {onBack && <button type="button" className="commander-icon-btn companion-fh-back" aria-label="Back to threads" onClick={onBack}><ArrowLeft size={18} aria-hidden="true" /></button>}
    <div className="companion-fh-center" data-avatarless="true" data-sheet={sheet || undefined}>
      <span className="companion-fh-pill" title={project ? `${project.name} · ${title}` : title}>
        {(project || attention) && <small>{attention && <i role="status">{attention}{project ? ' · ' : ''}</i>}{project && <b style={{ color: project.color }}>{project.name}</b>}</small>}
        <strong>{title}</strong>
      </span>
    </div>
    {callAction && <span id="companion-call-action" className="companion-fh-call" />}
    {error && <p className="commander-error companion-fh-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
  </header>;
  return <header className="companion-fh" aria-label={`${title} header`}>
    {onBack && <button type="button" className="commander-icon-btn companion-fh-back" aria-label="Back to threads" onClick={onBack}><ArrowLeft size={18} aria-hidden="true" /></button>}
    <div className="companion-fh-center">
      <div className="companion-fh-avatar-wrap">
        <span className="companion-fh-avatar" data-needs={badge > 0}><span className="companion-fh-art" aria-hidden="true" {...(onAvatar ? { inert: true as never } : {})}>{art}</span></span>
        {onAvatar && <button type="button" className="companion-fh-open" aria-label={avatarLabel ?? title} aria-haspopup={expanded === undefined ? undefined : 'dialog'} aria-expanded={expanded} onClick={onAvatar} />}
        {badge > 0 && <b className="companion-fh-badge" role="status" aria-label={`${badge} need${badge === 1 ? 's' : ''} you`}>{badge > 9 ? '9+' : badge}</b>}
      </div>
      <span className="companion-fh-pill" title={manager ? `${manager.name} manager` : title}>{manager
        ? <strong className="companion-fh-manager"><i style={{ background: manager.color }} aria-hidden="true" />{manager.name}<small>Manager</small></strong>
        : <strong>{project && <b style={{ color: project.color }}>{project.name} · </b>}{title}</strong>}{attention && <small role="status">{attention}</small>}</span>
    </div>
    {callAction && <span id="companion-call-action" className="companion-fh-call" />}
    {error && <p className="commander-error companion-fh-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
  </header>;
}
