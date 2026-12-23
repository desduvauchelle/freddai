import { ArrowRight, CircleAlert } from 'lucide-react';
import type { CompanionCommanderState } from '../companion';
import type { ManagerAvatarChoice } from '@freddai/shared/agent/types';
import { ManagerAvatar } from '../../avatar/ManagerAvatar';
import './commander-mobile.css';

export type ProjectSheetTab = 'threads' | 'manager' | 'boards';
export const MANAGER_STARTERS = ['Give me a status of this project', 'What needs me right now?', 'Set up a weekly dependency and vulnerability check'];

/** "Threads | Manager" switch at the top of the project sheet. Reuses the Master Chief tab style. */
export function ProjectSheetTabs({ tab, onTab, boards = false }: { tab: ProjectSheetTab; onTab: (tab: ProjectSheetTab) => void; /** Shows the Boards tab; only for a project that has boards. */ boards?: boolean }) {
  return <div className="companion-commander-tabs companion-project-tabs" role="tablist" aria-label="Project sections">
    {(boards ? ['threads', 'manager', 'boards'] as const : ['threads', 'manager'] as const).map(t => <button key={t} type="button" role="tab" aria-selected={tab === t} data-tab={t} onClick={() => onTab(t)}>{t === 'threads' ? 'Threads' : t === 'manager' ? 'Manager' : 'Boards'}</button>)}
  </div>;
}

/** One line for the entry card: "1 running", "All quiet", or "Not started yet" while the manager does not exist. */
export function managerStatusLine(state: Pick<CompanionCommanderState, 'status'> | null, loaded: boolean): string {
  if (!state) return loaded ? 'Not started yet' : 'Checking…';
  const { running } = state.status;
  return running > 0 ? `${running} running` : 'All quiet';
}

/** The project sheet's Manager tab: a compact entry card. The chat itself is the full conversation screen. */
export function ManagerEntryCard({ project, state, loaded, error, busy, disabled, onOpen }: {
  project: { name: string; color: string; avatar?: ManagerAvatarChoice | null }; state: CompanionCommanderState | null; loaded: boolean;
  error?: string; busy?: boolean; disabled?: boolean; onOpen: () => void;
}) {
  const status = managerStatusLine(state, loaded);
  return <section className="manager-entry" aria-label={`${project.name} manager`}>
    <button type="button" className="manager-entry-head" onClick={onOpen} disabled={disabled || busy}>
      <ManagerAvatar avatar={project.avatar} name={project.name} color={project.color} size={32} />
      <span className="manager-entry-text"><strong>{project.name} manager</strong><small data-state={state ? 'ready' : 'none'}>{status}</small></span>
      <ArrowRight size={16} aria-hidden="true" />
    </button>
    <button type="button" className="manager-entry-open" onClick={onOpen} disabled={disabled || busy}>{busy ? 'Opening…' : 'Open chat'}</button>
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
  </section>;
}

/** First-run chat area: one line plus three tappable starters. The composer below sends free text. Sending is the caller's job. */
export function ManagerFirstRun({ name, objective, onSend, disabled, error, starting }: { name: string; objective?: string | null; onSend: (text: string) => void; disabled?: boolean; error?: string; starting?: boolean }) {
  const goal = objective?.trim() ?? '';
  return <div className="manager-first" role="region" aria-label={`${name} manager, first run`}>
    {goal
      ? <>
        <p className="manager-first-line">This is {name}'s manager. Tell it what to keep track of.</p>
        <p className="manager-first-objective">{goal}</p>
        <p className="manager-first-note">Tone and profile come from Master Chief</p>
      </>
      : <>
        <p className="manager-first-line"><strong>What should I be doing for {name}?</strong></p>
        <p className="manager-first-note">Set my objective so I know what to track. You can set it in Freddai on your Mac, or just tell me below.</p>
      </>}
    <div className="manager-first-starters" role="group" aria-label="Suggestions">
      {MANAGER_STARTERS.map(text => <button key={text} type="button" disabled={disabled} onClick={() => onSend(text)}>{text}</button>)}
    </div>
    {starting && !error && <p className="manager-first-starting" role="status">Starting the manager…</p>}
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
  </div>;
}
