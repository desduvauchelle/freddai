import type { Message } from '../desktop/types';
import type { Proposal } from '../desktop/commander/api';

/**
 * chief-schedule-approval (iPhone, 2026-12-24 07:23): a schedule was held with an end date and a run limit, failed when the owner approved it, and a red
 * "This step is waiting for approval." stayed in the chat. The fake Mac answers like the host since the fix and keeps its state in localStorage because
 * the real Mac outlives a phone relaunch. Nothing here touches a real schedule. Messages it understands:
 *  "both limits"  the first call is refused before asking, the corrected one is held
 *  "never fixed"  the call is refused and not corrected: a real failure, stays visible
 *  "will fail"    held; saving fails after the owner's Yes
 *  "on the mac"   held; answered on the Mac 6 s later
 *  "while away"   held; after the next launch the Mac says it was declined, and takes 5 s to say so
 *  "reset"        back to the start
 */
export const chiefScheduleScenario = import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'chief-schedule-approval';
const KEY = 'freddai.fixture.chief-schedule';
type State = { n: number; messages: Message[]; proposals: Proposal[]; away?: string; /** Request ids already taken: like the real host, a repeated delivery changes nothing. */ seen?: string[] };
const call = (id: string, args: object, data: object, at: number): Message => ({ id, role: 'tool', at, text: JSON.stringify({ type: 'mcpToolCall', id, server: 'freddai', tool: 'freddai_save_schedule', arguments: args, status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } }) });
export const REFUSED = 'Invalid arguments: Choose an end date or a run limit, not both. Pass end_date (YYYY-MM-DD) or max_runs, never both, and null for the other when updating. To stop at a time of day use max_runs.';

function turn(state: State, prompt: string): State {
  const n = state.n + 1, at = Date.now(), id = `fx-sched-${n}`, name = `Check-ins ${n}`;
  const refused = /both limits|never fixed|^reset/i.test(prompt), held = !/never fixed/i.test(prompt);
  const messages: Message[] = [...state.messages, { id: `${id}-u`, role: 'user', text: prompt, origin: 'user', at }];
  if (refused) messages.push(call(`${id}-bad`, { name, max_runs: 18, end_date: '2026-12-24T10:16:59-08:00' }, { ok: false, error: REFUSED }, at + 1));
  if (held) messages.push(call(`${id}-held`, { name, max_runs: 18 }, { ok: true, held: true, proposal_id: id }, at + 2));
  messages.push({ id: `${id}-a`, role: 'assistant', at: at + 3, text: held ? `Approve the schedule below for 18 check-ins (${n}).` : `The schedule was not saved (${n}).` });
  const asked: Proposal[] = held ? [{ id, tool: 'freddai_save_schedule', summary: `Ask for scheduled runs \u00b7 save the schedule "${name}"`, project: 'freddai', arguments: { name, max_runs: 18, fails: /will fail/i.test(prompt) }, status: 'pending', result: null, error: null, thread: null, created_at: new Date(at).toISOString(), decided_at: null, caller_thread: 'cmd1' }] : [];
  return { n, messages, proposals: [...state.proposals, ...asked], seen: state.seen, ...(/while away/i.test(prompt) ? { away: id } : {}) };
}
const fresh = (prompt = 'Check in every 10 minutes for the next 3 hours, both limits', seen: string[] = []) => turn({ n: 0, messages: [], proposals: [], seen }, prompt);
const save = (state: State) => { localStorage.setItem(KEY, JSON.stringify(state)); return state; };
const read = (): State => { try { const v = JSON.parse(localStorage.getItem(KEY) || 'null'); if (v?.messages && v.proposals) return v; } catch { /* fresh state */ } return save(fresh()); };
const settle = (id: string, change: Partial<Proposal>) => { const s = read(); return save({ ...s, proposals: s.proposals.map(p => p.id === id && p.status === 'pending' ? { ...p, ...change, decided_at: new Date().toISOString() } : p) }); };

let slowUntil = 0;
export const chiefSchedule = {
  /** App start: what happened on the Mac while the phone was closed. */
  launch(): Message[] {
    const { away, ...s } = read();
    if (away) { save(s); settle(away, { status: 'declined' }); slowUntil = Date.now() + 5000; }
    return read().messages;
  },
  send(prompt: string, requestId: string): Message[] {
    const old = read();
    if (old.seen?.includes(requestId)) return old.messages;
    const seen = [...(old.seen ?? []), requestId];
    const s = save(/^reset/i.test(prompt) ? fresh(prompt, seen) : turn({ ...old, seen }, prompt));
    if (/on the mac/i.test(prompt)) setTimeout(() => settle(`fx-sched-${s.n}`, { status: 'declined' }), 6000);
    return s.messages;
  },
  async proposals(): Promise<Proposal[]> { if (Date.now() < slowUntil) await new Promise(r => setTimeout(r, slowUntil - Date.now())); return read().proposals; },
  respond(id: string, approve: boolean): Proposal {
    const p = read().proposals.find(x => x.id === id);
    if (!p) throw new Error('Proposal not found');
    if (p.status !== 'pending') throw new Error(`This proposal was already ${p.status}.`);
    const change: Partial<Proposal> = !approve ? { status: 'declined' } : p.arguments.fails ? { status: 'failed', error: 'LC is disabled. Enable it in Settings.' } : { status: 'approved', result: 'Schedule saved: 18 runs.' };
    return settle(id, change).proposals.find(x => x.id === id)!;
  },
};
