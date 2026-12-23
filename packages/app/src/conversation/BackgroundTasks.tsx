import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@freddai/ui/components/dialog';
import { memo, useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import type { BackgroundTask } from '../desktop/types';

const label: Record<string, string> = { running: 'Running', completed: 'Completed', failed: 'Failed', stopped: 'Stopped' };

const isCommand = (t: BackgroundTask) => t.kind === 'bash' || t.kind === 'monitor';

/** One compact row per background sub-agent or background command, outside the collapsed tool-activity group. Shared by Mac and iPhone. */
function BackgroundTasksImpl({ tasks, onStopTask }: { tasks: readonly BackgroundTask[]; onStopTask?: (taskId: string) => Promise<void> | void }) {
  // Task ids with a stop request in flight. Cleared when the task leaves `running` or the request fails.
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const runningIds = tasks.filter(t => t.status === 'running').map(t => t.id).join('\n');
  useEffect(() => {
    setStopping(old => {
      const live = new Set(runningIds.split('\n'));
      const next = new Set([...old].filter(id => live.has(id)));
      return next.size === old.size ? old : next;
    });
  }, [runningIds]);
  const stop = async (taskId: string) => {
    if (!onStopTask) return;
    setStopping(old => new Set(old).add(taskId));
    try { await onStopTask(taskId); } catch (error) {
      // The caller surfaces the error to the user; restore the button so the stop can be retried.
      console.error(JSON.stringify({ event: 'subagent.stop_failed', task: taskId, error: String(error) }));
      setStopping(old => { const next = new Set(old); next.delete(taskId); return next; });
    }
  };
  if (!tasks.length) return null;
  const agents = tasks.filter(t => !isCommand(t));
  const running = agents.filter(t => t.status === 'running').length;
  const heading = !agents.length ? 'Background commands'
    : running ? `${running} of ${agents.length} sub-agent${agents.length === 1 ? '' : 's'} running`
    : `${agents.length} sub-agent${agents.length === 1 ? '' : 's'}`;
  return <section className="background-tasks" aria-label={agents.length ? 'Sub-agents' : 'Background commands'}>
    <h3>{heading}</h3>
    <ul>
      {tasks.map(t => <li key={t.id} data-status={t.status} title={t.summary || undefined}>
        <span className="background-task-dot" aria-hidden="true" />
        <span className="background-task-name">{isCommand(t) && t.status === 'running' ? `Waiting on background command: ${t.description}` : isCommand(t) ? t.description : <Dialog>
          <DialogTrigger asChild><button type="button" aria-label={`Open sub-agent thread: ${t.description}`}>{t.description}</button></DialogTrigger>
          <DialogContent className="subagent-thread-sheet">
            <DialogTitle>{t.description}</DialogTitle>
            <DialogDescription>{t.kind || 'Sub-agent'} thread · {label[t.status] ?? t.status}</DialogDescription>
            <div style={{ maxHeight: '60dvh', overflowY: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {t.activity?.map((entry, index) => <p key={index}>{entry}</p>)}
              {t.summary && <p>{t.summary}</p>}
              {!t.activity?.length && !t.summary && <p>No activity received yet.</p>}
            </div>
          </DialogContent>
        </Dialog>}</span>
        {t.kind && !isCommand(t) && <span className="background-task-kind">{t.kind}</span>}
        <span className="background-task-status" role="status">{t.status === 'running' && stopping.has(t.id) ? 'Stopping…' : label[t.status] ?? t.status}</span>
        {onStopTask && !isCommand(t) && t.status === 'running' && <Button type="button" size="icon" variant="ghost" className="background-task-stop" disabled={stopping.has(t.id)} onClick={() => void stop(t.id)} aria-label="Stop sub-agent" title="Stop this sub-agent"><Square size={12} aria-hidden="true" /></Button>}
      </li>)}
    </ul>
  </section>;
}

const sameTasks = (a: readonly BackgroundTask[], b: readonly BackgroundTask[]) => a === b || (a.length === b.length && a.every((t, i) => Object.is(t, b[i])));

/** Memoised on the task list's contents (not the array identity) and the stop handler, so a transcript re-render that leaves the tasks unchanged skips every row and button. */
export const BackgroundTasks = memo(BackgroundTasksImpl, (prev, next) => prev.onStopTask === next.onStopTask && sameTasks(prev.tasks, next.tasks));
