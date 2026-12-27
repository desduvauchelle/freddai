// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Proposal } from '../desktop/commander/api';
import { decisionNotesOf } from './decisionNotes';
import { DecisionNoteRow } from './decisions';
import { ThreadTranscript } from './ThreadTranscript';
import { toolNotices } from './toolNotices';

afterEach(cleanup);
const user = (id: string) => ({ id, role: 'user', text: 'Check in every 10 minutes' });
const says = (id: string, text = 'Approve the schedule below.') => ({ id, role: 'assistant', text });
/** A chief call as Codex stores it, and the slimmed form the phone gets for a large one. */
const save = (id: string, data: object, args: object = {}) => ({ id, role: 'tool', text: JSON.stringify({ type: 'mcpToolCall', id, server: 'freddai', tool: 'freddai_save_schedule', arguments: args, status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } }) });
const slim = (id: string, flags: object) => ({ id, role: 'tool', text: JSON.stringify({ type: 'mcpToolCall', id, server: 'freddai', tool: 'freddai_save_schedule', status: 'completed', ...flags }) });
const HELD = { ok: true, held: true, proposal_id: 'p' };
const REFUSED = { ok: false, error: 'Invalid arguments: Choose an end date or a run limit, not both.' };

describe('a held call is not an error', () => {
  for (const [name, held] of [['full', save('h', HELD)], ['slimmed', slim('h', { ok: true, held: true })]] as const) {
    it(`${name}: no alert and no tool row in Master Chief, before or after it is answered`, () => {
      for (const messages of [[user('u'), held], [user('u'), held, says('a')], [user('u'), held, says('a'), user('u2'), says('a2')]]) {
        const { container } = render(<ThreadTranscript masterChief messages={messages} />);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(container.textContent).not.toMatch(/waiting for approval|Tool activity/);
        cleanup();
      }
    });
  }
  it('is labelled in Tool activity where tool rows are shown', async () => {
    render(<ThreadTranscript messages={[user('u'), save('h', HELD), says('a')]} />);
    fireEvent.click(screen.getByText(/Tool activity/));
    expect(await screen.findByText('· Asked for your approval')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('another tool that waits for an approval says so neutrally, only while its turn is the latest', () => {
    const waiting = { id: 'w', role: 'tool', text: JSON.stringify({ type: 'mcpToolCall', server: 'x', tool: 'deploy', status: 'completed', needs_approval: true }) };
    render(<ThreadTranscript masterChief messages={[user('u'), waiting]} />);
    expect(screen.getByText('This step is waiting for approval.').getAttribute('role')).toBe('status');
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    render(<ThreadTranscript masterChief messages={[user('u'), waiting, says('a'), user('u2')]} />);
    expect(screen.queryByText('This step is waiting for approval.')).toBeNull();
  });
});

describe('refused schedule arguments', () => {
  for (const [name, bad] of [['full', save('b', REFUSED, { max_runs: 18, end_date: 'x' })], ['slimmed', slim('b', { isError: true, argumentError: true })]] as const) {
    it(`${name}: quiet once the corrected call is held, visible when it never is`, () => {
      expect(toolNotices([user('u'), bad, save('h', HELD, { max_runs: 18 }), says('a')]).get('b')).toMatchObject({ failed: true, quiet: true, alert: undefined });
      expect(toolNotices([user('u'), bad, says('a')]).get('b')?.alert).toBeTruthy();
      expect(toolNotices([user('u'), bad, user('u2'), save('h', HELD)]).get('b')?.alert).toBeTruthy();
    });
  }
  it('any other failure stays visible even when a later save is held', () => {
    const failed = save('f', { ok: false, error: 'Work is disabled.' }, { name: 'a' });
    expect(toolNotices([user('u'), failed, save('h', HELD, { name: 'b' })]).get('f')?.alert).toBeTruthy();
    expect(toolNotices([user('u'), slim('f', { isError: true }), save('h', HELD)]).get('f')?.alert).toBeTruthy();
  });
});

it('decision notes tell every end state apart; a replaced question leaves none', () => {
  const p = (id: string, status: Proposal['status'], error: string | null = null): Proposal => ({ id, tool: 'freddai_save_schedule', summary: id, project: null, arguments: {}, status, result: null, error, thread: null, created_at: new Date(1000).toISOString(), decided_at: new Date(2000).toISOString(), caller_thread: 't' });
  const notes = decisionNotesOf([p('yes', 'approved'), p('no', 'declined'), p('bad', 'failed', 'Work is disabled.'), p('late', 'expired'), p('old', 'superseded')], 't');
  expect(notes.map(n => n.status)).toEqual(['approved', 'declined', 'failed', 'expired']);
  render(<>{notes.map(n => <DecisionNoteRow key={n.id} note={n} />)}</>);
  expect(screen.getAllByRole('alert').map(n => n.textContent)).toEqual(['Failed: bad — Work is disabled.']);
  expect(screen.getByRole('status', { name: 'Not answered in time: late' })).toBeTruthy();
});
