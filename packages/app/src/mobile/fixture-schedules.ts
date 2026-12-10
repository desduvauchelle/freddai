import type { Schedule } from '../desktop/types';
import type { ScheduleCommand } from '../desktop/ScheduleManager';
import { dateInZone } from '../desktop/schedule-end';

const min = 60_000, hour = 3_600_000, day = 24 * hour;
const OPTIONS = { worktree: false, permission_mode: 'bypass' } as Schedule['options'];
type Run = Schedule['runs'][number];
const run = (id: string, ago: number, state: string, session: string | null, extra: Partial<Run> = {}): Run => ({ id, due: Date.now() - ago, state, session, reason: null, ...extra });

/** Seven schedules covering Active / Paused / Ended, daily, weekdays, weekly, monthly, cron-like and one-off cadences, long and short names, and success / failed / running / no run history. */
export function fixtureSchedules(): Schedule[] {
  const now = Date.now(), zone = 'America/Los_Angeles';
  const base = { routing: 'fixed', new_chat: true, thread: null, notifications: 'important' as const, timezone: zone, options: OPTIONS };
  return [
    { ...base, id: 'fx-sched-1', name: 'Morning inbox triage', project: 'commander', account: 'claude-personal', cron: '0 8 * * 1-5', prompt: 'Read overnight email, draft replies for anything urgent and list what needs me.', enabled: true, next_due: now + 14 * hour,
      runs: [run('r1a', day + 2 * hour, 'done', 't5'), run('r1b', 2 * day + 2 * hour, 'done', 't6'), run('r1c', 3 * day + 2 * hour, 'failed', 't4', { reason: 'Agent exited with code 1', note: 'Gmail rate limit hit while reading the inbox.' })] },
    { ...base, id: 'fx-sched-2', name: 'Weekly dependency and vulnerability check across every package in the monorepo, including the iOS and Android shells', project: 'freddai', account: 'claude-personal', cron: '0 6 * * 1', prompt: 'Run the dependency audit for every workspace package, open a thread per advisory with severity above moderate, and summarise upgrades that are safe to take today. Do not change lockfiles.', enabled: true, next_due: now + 3 * day,
      runs: [run('r2a', 4 * day, 'done', 'm2'), run('r2b', 11 * day, 'done', 't6'), run('r2c', 18 * day, 'done', 't5')] },
    { ...base, id: 'fx-sched-3', name: 'Nightly test run', project: 'lucy-web', account: 'codex-work', cron: '30 23 * * *', prompt: 'Run the full e2e suite and report flaky tests.', enabled: true, next_due: now + 5 * hour,
      runs: [run('r3a', 40 * min, 'running', 't8'), run('r3b', day + 40 * min, 'done', 't5')] },
    { ...base, id: 'fx-sched-4', name: 'Sprint planning notes', project: 'freddai', account: 'claude-personal', cron: '0 9 * * 1\n0 15 * * 4', prompt: 'Collect merged work and open threads, then write the planning notes page.', enabled: true, next_due: now + 20 * hour, runs: [] },
    { ...base, id: 'fx-sched-5', name: 'Poll the build status', project: 'freddai', account: 'codex-work', cron: '*/15 * * * *', prompt: 'Check the CI dashboard.', enabled: false, next_due: 0,
      runs: [run('r5a', 6 * day, 'done', 't9'), run('r5b', 6 * day + 15 * min, 'done', 't9')] },
    { ...base, id: 'fx-sched-6', name: 'Monthly invoice reminder', project: 'commander', account: 'claude-personal', cron: '0 10 1 * *', prompt: 'Remind me to send invoices and draft the cover email.', enabled: false, next_due: 0, runs: [run('r6a', 9 * day, 'done', 't10')] },
    { ...base, id: 'fx-sched-7', name: 'Launch day countdown', project: 'dormouse-rive', account: 'claude-personal', cron: '0 9 * * *', prompt: 'Post the daily launch checklist status.', enabled: false, next_due: 0, end_date: dateInZone(zone, new Date(now - 2 * day)),
      runs: [run('r7a', 3 * day, 'done', 't9'), run('r7b', 4 * day, 'done', 't10')] },
    { ...base, id: 'fx-sched-8', name: 'One-off migration check', project: 'lucy-web', account: 'codex-work', cron: '0 14 * * 3', prompt: 'Verify the database migration finished and nothing is stuck.', enabled: false, next_due: 0, max_runs: 1, runs: [run('r8a', 5 * day, 'done', 't7')] },
  ] as Schedule[];
}

/** In-memory save_schedule / schedule_action for the offline fixture. Mutates `store`. */
export function createScheduleCommand(store: Schedule[], threadIds: () => string[]): ScheduleCommand {
  const next = (s: Schedule) => Date.now() + (s.next_due > Date.now() ? s.next_due - Date.now() : 9 * hour);
  return async (command, input) => {
    if (command === 'save_schedule') {
      const incoming = input.schedule as Schedule;
      if (!incoming.name?.trim() || !incoming.prompt?.trim()) throw new Error('Add a name and task prompt first.');
      const index = store.findIndex(s => s.id === incoming.id);
      const saved: Schedule = { ...incoming, id: incoming.id || `fx-sched-${Date.now()}`, runs: index >= 0 ? store[index].runs : [], next_due: incoming.enabled ? next(incoming) : 0 };
      if (index >= 0) store[index] = saved; else store.unshift(saved);
      return saved;
    }
    const s = store.find(x => x.id === input.schedule);
    if (!s) throw new Error('Schedule not found');
    switch (input.action) {
      case 'pause': s.enabled = false; s.next_due = 0; break;
      case 'resume': s.enabled = true; s.next_due = next(s); break;
      case 'delete': store.splice(store.indexOf(s), 1); break;
      case 'run': s.runs.push(run(`${s.id}-${Date.now()}`, 0, 'running', threadIds()[0] ?? null)); break;
      default: throw new Error(`Unknown schedule action: ${String(input.action)}`);
    }
    return null;
  };
}
