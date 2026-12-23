import type { ReactNode } from 'react';
import { PinControl } from "../conversation/PinControl";
import { ActivityControls } from '../conversation/ActivityControls';
import { Dormouse } from '../desktop/Dormouse';
import type { CompanionThread } from './companion';
import type { ConnectionState } from './connection-status';

/** Transport state wins: a cached running snapshot must not look live while disconnected. */
export function companionActivity(thread: Pick<CompanionThread, 'status' | 'pending' | 'queuePaused'> | undefined, connection: ConnectionState) {
  if (connection !== 'ok') return { mood: 0, label: connection === 'down' ? 'Mac disconnected · Status unavailable' : 'Connecting to Mac…', state: 'offline' };
  if (!thread) return { mood: 0, label: 'Loading thread…', state: 'loading' };
  if (thread.status === 'failed') return { mood: 8, label: 'Failed · Needs attention', state: 'failed' };
  if (thread.status === 'interrupted') return { mood: 7, label: 'Interrupted', state: 'interrupted' };
  if (thread.pending || thread.status === 'waiting') return { mood: 4, label: 'Waiting for you', state: 'waiting' };
  if (thread.status === 'starting') return { mood: 2, label: 'Starting…', state: 'starting' };
  if (thread.status === 'running') return { mood: 2, label: 'Working…', state: 'running' };
  if (thread.queuePaused) return { mood: 7, label: 'Message queue paused', state: 'paused' };
  if (thread.status === 'done') return { mood: 6, label: 'Completed', state: 'done' };
  return { mood: 0, label: 'Ready', state: 'idle' };
}

/** Run status and controls, with an optional delegation disclosure in the Commander footer. */
export function ThreadActivity({ thread, connection, onStop, onResume, onTogglePin, disabled, pending, compact = false, hideProgress = false, avatar, children }: { thread: CompanionThread | undefined; connection: ConnectionState; onStop?: () => void; onResume?: () => void; onTogglePin?: (pinned: boolean) => void; disabled?: boolean; pending?: 'stop' | 'resume' | null; compact?: boolean; hideProgress?: boolean; /** Replaces the default Dormouse (a manager chat shows its chosen avatar). */ avatar?: ReactNode; children?: ReactNode }) {
  const activity = companionActivity(thread, connection);
  // Finished/idle threads say nothing: no avatar, no "Completed"/"Ready" text, and no empty row.
  const quiet = activity.state === 'done' || activity.state === 'idle';
  const showStatus = !quiet && (!hideProgress || !['starting', 'running'].includes(activity.state));
  const controls = <ActivityControls active={['starting', 'running', 'waiting'].includes(activity.state)} interrupted={activity.state === 'interrupted'} onStop={onStop} onResume={onResume} disabled={disabled} pending={pending} />;
  if (quiet && !children && !onTogglePin) return null;
  return <div className="companion-activity" data-state={activity.state}>
    {showStatus && (!compact || activity.state === 'starting' || activity.state === 'running') && (avatar ?? <Dormouse size={44} priority={4} mood={activity.mood} label={activity.label} />)}
    {activity.state === 'interrupted' && controls}
    {showStatus && <span role="status" aria-live="polite" aria-atomic="true">{activity.label}</span>}
    {children}
    {onTogglePin && <PinControl pinned={!!thread?.pinned} onToggle={onTogglePin} disabled={connection !== 'ok' || !thread} />}
    {activity.state !== 'interrupted' && controls}
  </div>;
}
