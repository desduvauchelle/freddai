import { expect, it } from 'vitest';
import { completionThreads, isBackgroundWake, parseSystemNotice } from './systemNotice';

const light = 'Light notice (not a user message): these threads finished since the last notice. Skim them only if they matter; don\'t start new work just because of this.\n';

it('summarises a completion notice without ids', () => {
  const n = parseSystemNotice(`${light}- The iphone app has a blank screen, can… (2d67414b-1111-4222-8333-444455556666) ended done`);
  expect(n).toEqual({ kind: 'completion', summary: '1 thread finished: The iphone app has a blank screen, can… — done' });
  expect(n!.summary).not.toMatch(/2d67414b/);
});
it('counts additional completions', () => {
  const n = parseSystemNotice(`${light}- A (aaaaaaaa-1) ended done\n- B (bbbbbbbb-2) ended failed\n- C (cccccccc-3) ended done`);
  expect(n?.summary).toBe('3 threads finished: A — done (+2 more)');
});
it('summarises due and heartbeat notices', () => {
  expect(parseSystemNotice('Due notice (not a user message): these to-dos reached their due time.\n- Ship it (todo t1): due passed at 2026-01-01')?.summary).toBe('1 to-do due: Ship it');
  expect(parseSystemNotice('Heartbeat (scheduled check-in, not a user message). Review open to-dos.')).toEqual({ kind: 'heartbeat', summary: 'Scheduled check-in' });
});
it('leaves real user messages alone', () => {
  expect(parseSystemNotice('Light notice me later please')).toBeNull();
  expect(parseSystemNotice('hey, this is not a user message (just kidding)')).toBeNull();
  expect(parseSystemNotice('Start the thing\nLight notice (not a user message): x')).toBeNull();
});

const check = 'Report-back check (host notice, not a user message): "X" (thread w1) is still running 12 minutes after you asked it for the user.';
it('recognises the report-back check notice (hyphenated label) as a hidden notice', () => {
  expect(parseSystemNotice(check)).toEqual({ kind: 'other', summary: 'Report-back check' });
  expect(isBackgroundWake({ id: 'commander-report-check-t1', prompt: check })).toBe(true);
  expect(isBackgroundWake({ id: 'commander-wake-batch-1', prompt: 'x' })).toBe(true);
  expect(isBackgroundWake({ id: 'm1', prompt: 'Report-back check me later' })).toBe(false);
});
it('parses completion threads in the legacy and the current host format', () => {
  expect(completionThreads(`${light}- Old (aaaaaaaa-1111) ended done`)).toEqual([{ title: 'Old', id: 'aaaaaaaa-1111', status: 'done' }]);
  const now = `Delegated notice (not a user message): these threads finished. Review policy: auto.\n- New title (thread 2d67414b-1111-4222-8333-444455556666): failed\n- Other (thread t2): done \u2014 answers the user's request: "x"`;
  expect(completionThreads(now)).toEqual([
    { title: 'New title', id: '2d67414b-1111-4222-8333-444455556666', status: 'failed' },
    { title: 'Other', id: 't2', status: 'done' },
  ]);
  expect(completionThreads('just a message\n- A (thread t): done')).toEqual([]);
});

it('hides the Master Chief report-check notices like every other host notice', () => {
  const text = 'Report check (host notice, not a user message): "Draft" (thread t1) is waiting for the user\'s approval or answer and has no result for the user yet.';
  expect(parseSystemNotice(text)).toEqual({ kind: 'other', summary: 'Report check' });
  expect(isBackgroundWake({ id: 'commander-report-check-todo1-waiting-5', prompt: text })).toBe(true);
});

it('hides the notice that tells the AI an approved request failed', () => {
  const text = 'Approval notice (not a user message): the user approved this request, but it failed when Freddai ran it.\n- Save the schedule "Sprint" (proposal p1): Choose a valid end date (YYYY-MM-DD)';
  expect(parseSystemNotice(text)).toEqual({ kind: 'other', summary: 'Approval notice' });
  expect(isBackgroundWake({ id: 'commander-approval-failed-p1', prompt: text })).toBe(true);
});
