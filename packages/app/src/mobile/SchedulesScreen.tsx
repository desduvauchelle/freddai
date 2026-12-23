import { useState } from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { ScheduleForm } from '../desktop/ScheduleForm';
import type { ScheduleCommand, ModelSequenceSupport } from '../desktop/ScheduleManager';
import { lastRunSummary, scheduleStatus, type ScheduleStatus } from '../desktop/schedule-status';
import { ScheduleCard, ScheduleProblemBanner } from '../desktop/ScheduleCard';
import { useWideLayout } from './use-wide-layout';
import type { Schedule } from '../desktop/types';

type Named = { id: string; name: string; color?: string };
type Props = {
  schedules: Schedule[]; projects: Named[]; accounts: { id: string; name: string; provider: string }[];
  connected: boolean; command: ScheduleCommand | undefined; onRefresh: () => void | Promise<void>;
  onOpenThread: (threadId: string) => void; onBack: () => void; desktop?: boolean; defaultAccount?: string; /** The "Uppercase project names" setting from the Mac. */ projectNameUppercase?: boolean;
  /** Set only when the Mac advertises `schedule_model_sequence`; omitted hides the Model section. */
  modelSequence?: ModelSequenceSupport;
};
const GROUPS: { status: ScheduleStatus; title: string }[] = [{ status: 'active', title: 'Active' }, { status: 'paused', title: 'Paused' }, { status: 'ended', title: 'Ended' }];
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

export function SchedulesScreen({ schedules, projects, accounts, connected, command, onRefresh, onOpenThread, onBack, desktop, defaultAccount, modelSequence, projectNameUppercase }: Props) {
  const wide = useWideLayout();
  const [editing, setEditing] = useState<Schedule | 'new' | null>(null), [fixing, setFixing] = useState(false), [onlyProblems, setOnlyProblems] = useState(false);
  const problemCount = schedules.filter(s => s.problem && scheduleStatus(s) !== 'ended').length;
  const hasProblem = (s: Schedule) => !!s.problem && scheduleStatus(s) !== 'ended';
  const [busy, setBusy] = useState(''), [confirming, setConfirming] = useState(''), [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false), [formError, setFormError] = useState('');
  const writable = connected && !!command;
  const setError = (id: string, message: string) => setErrors(old => { const next = { ...old }; if (message) next[id] = message; else delete next[id]; return next; });

  async function act(id: string, action: 'pause' | 'resume' | 'run' | 'delete') {
    if (!command || busy) return;
    setBusy(id); setError(id, '');
    try {
      await command('schedule_action', { schedule: id, action });
      setConfirming('');
      await onRefresh();
    } catch (e) { setError(id, errorText(e)); }
    finally { setBusy(''); }
  }
  async function save(schedule: Schedule) {
    if (!command || saving) return;
    setSaving(true); setFormError('');
    try { await command('save_schedule', { schedule }); await onRefresh(); setEditing(null); }
    catch (e) { setFormError(errorText(e)); }
    finally { setSaving(false); }
  }
  const projectName = (id: string) => projects.find(p => p.id === id)?.name || id;
  const close = () => { setEditing(null); setFixing(false); setFormError(''); };

  if (editing) return <section className="companion-schedules-screen" data-desktop={desktop || undefined} aria-label={editing === 'new' ? 'New scheduled task' : 'Edit scheduled task'}>
    <header className="companion-schedules-header">
      <Button variant="ghost" size="icon" aria-label="Back to scheduled tasks" onClick={close}><ArrowLeft /></Button>
      <h1>{editing === 'new' ? 'New scheduled task' : 'Edit scheduled task'}</h1>
    </header>
    <div className="companion-schedules-body">
      <ScheduleForm fixing={fixing} sections={wide && !desktop} key={editing === 'new' ? 'new' : editing.id} initial={editing === 'new' ? null : editing} projects={projects} accounts={accounts} defaultAccount={defaultAccount} modelSequence={modelSequence}
        busy={saving} disabled={!writable} error={formError} onSave={save} onCancel={close} />
    </div>
  </section>;

  return <section className="companion-schedules-screen" data-desktop={desktop || undefined} aria-label="Scheduled tasks">
    <header className="companion-schedules-header">
      <Button variant="ghost" size="icon" aria-label="Back" onClick={onBack}><ArrowLeft /></Button>
      <h1>Scheduled tasks</h1>
      <Button variant="outline" disabled={!writable || !projects.length || !accounts.length} onClick={() => setEditing('new')}><Plus size={16} />New</Button>
    </header>
    <div className="companion-schedules-body">
      {!writable && <p className="companion-schedules-notice" role="status">Your Mac is offline. Scheduled tasks are read-only until it reconnects.</p>}
      {!schedules.length && <div className="companion-schedules-empty">
        <p>No scheduled tasks yet. Recurring work runs on your Mac while it is awake.</p>
        <Button disabled={!writable || !projects.length || !accounts.length} onClick={() => setEditing('new')}>New scheduled task</Button>
      </div>}
      <ScheduleProblemBanner count={problemCount} filtered={onlyProblems} onToggle={() => setOnlyProblems(v => !v)} />
      {GROUPS.map(({ status, title }) => {
        const items = schedules.filter(s => scheduleStatus(s) === status && (!onlyProblems || !problemCount || hasProblem(s)));
        if (!items.length) return null;
        return <section key={status} className="companion-schedules-group" aria-label={title}>
          <h2>{title} <span>{items.length}</span></h2>
          {items.map(s => {
            const last = lastRunSummary(s), working = busy === s.id;
            return <ScheduleCard key={s.id} schedule={s} compact projectName={projectName(s.project)} projectColor={projects.find(p => p.id === s.project)?.color} projectUppercase={projectNameUppercase ?? false} accountName={accounts.find(a => a.id === s.account)?.name}
              busy={working} disabled={!writable} richHistory={wide && !desktop} onOpenThread={onOpenThread}
              onToggle={enable => void act(s.id, enable ? 'resume' : 'pause')} onRun={() => void act(s.id, 'run')}
              onEdit={() => { setFormError(''); setFixing(false); setEditing(s); }} onFix={() => { setFormError(''); setFixing(true); setEditing(s); }} accountLabel={id => accounts.find(a => a.id === id)?.name} onDelete={() => setConfirming(s.id)}>
              {last?.note && <p className="companion-schedule-note">{last.note}</p>}
              {errors[s.id] && <p role="alert" className="companion-schedule-error">{errors[s.id]}</p>}
              {confirming === s.id && <div className="companion-schedule-confirm" role="group" aria-label={`Delete ${s.name}?`}>
                <p>Delete this scheduled task? Existing threads and their messages are kept.</p>
                <Button variant="destructive" disabled={working || !writable} onClick={() => void act(s.id, 'delete')}>Delete?</Button>
                <Button variant="ghost" disabled={working} onClick={() => setConfirming('')}>Cancel</Button>
              </div>}
            </ScheduleCard>;
          })}
        </section>;
      })}
    </div>
  </section>;
}
