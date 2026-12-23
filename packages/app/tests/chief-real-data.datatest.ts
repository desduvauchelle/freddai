// Not part of the normal run (vitest includes src/** only). Replays the real Master Chief session export through chiefVisibility.
//   VITEST_MAX_WORKERS=1 pnpm exec vitest run --config tests/chief-real-data.vitest.config.ts
// Input: /tmp/freddai-chief-filter/session.json (read-only export of the session's messages). Output: /tmp/freddai-chief-filter/results.json
import { readFileSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
import type { Message } from '../src/desktop/types';
import { callbackRows } from '../src/conversation/CallbackCard';
import { chiefVisibility } from '../src/conversation/chiefVisibility';
import { parseReviewCall } from '../src/conversation/callbackStatus';
import { groupTranscript } from '../src/conversation/transcript';

type Mode = 'full' | 'compacted' | 'compacted+fix';
const INLINE = 4096;
const str = (v: unknown) => typeof v === 'string' && v.length <= 256 ? v : undefined;

/** desktop_snapshot.rs `preview`: what the host sends for a tool record over 4096 bytes (or one stored with a `full` marker). */
function compact(m: Message & { full?: unknown }, fix: boolean): Message {
  if (m.role !== 'tool') return m;
  if (!m.full && m.text.length <= INLINE) return m;
  let value: Record<string, unknown> = {};
  try { value = JSON.parse(m.text); } catch { /* not JSON */ }
  const out: Record<string, unknown> = {};
  for (const k of ['type', 'id', 'name', 'status', 'tool_use_id']) if (str(value[k])) out[k] = value[k];
  if (value.type === 'mcpToolCall') for (const k of ['server', 'tool']) if (str(value[k])) out[k] = value[k];
  if (fix) {
    const call = parseReviewCall(m.text);
    if (call) {
      out.tool ??= 'freddai_review_result';
      out.arguments = { id: call.todoId, outcome: call.review.outcome, outcome_line: call.review.outcomeLine, user_question: call.review.userQuestion };
    }
  }
  const { full, ...rest } = m;
  return { ...rest, text: JSON.stringify(out) };
}

const probes: [string, (m: Message) => boolean][] = [
  ['Ivey exclusion (needs_user)', m => m.role === 'assistant' && m.text.startsWith('The [Ivey exclusion](') && m.text.includes('passed local tests')],
  ['Desk wireframes sent back #1', m => m.role === 'assistant' && m.text.startsWith('Sent the [Desk wireframes]')],
  ['Desk wireframes sent back #2', m => m.role === 'assistant' && m.text.includes('now pass all 15 walkthroughs')],
  ['iPhone navigation flash (expired fallback)', m => m.id.startsWith('report-back-c3c1d00f') && m.id.endsWith('-expired')],
  ['iPhone navigation flash (later needs_user)', m => m.role === 'assistant' && m.text.startsWith('**Freddai is reinstalled and running on your iPhone.**')],
  ['Voice latency #1 (accepted, 2 targets)', m => m.role === 'assistant' && m.text.startsWith('**REQUEST:** [Improve voice calls]')],
  ['Voice latency #2 (needs_user)', m => m.role === 'assistant' && m.text.startsWith('**REQUEST:** [Improve voice responsiveness]')],
  ['Voice latency #3 (needs_user)', m => m.role === 'assistant' && m.text.startsWith('[Freddai](freddai://thread/11c4d060') && m.text.includes('running on your iPhone')],
  ['Voice latency #4 (needs_user)', m => m.role === 'assistant' && m.text.startsWith('**REQUEST:** [Improve voice call responsiveness]')],
  ['Heartbeat: Ivey audit remains blocked', m => m.role === 'assistant' && m.text.startsWith('The [Ivey audit](') && m.text.includes('remains blocked pending production approval')],
  ['Report check: game update 10-15 minutes', m => m.role === 'assistant' && m.text.includes('is testing gameplay controls before installation')],
  ['Chief direct answer: Underway (iPhone reinstall)', m => m.role === 'assistant' && m.text.startsWith('Underway. [Freddai iPhone reinstall]')],
];

it('replays the Master Chief session', () => {
  const raw = JSON.parse(readFileSync('/tmp/freddai-chief-filter/session.json', 'utf8')) as (Message & { at?: number })[];
  const now = Math.max(...raw.map(m => m.at ?? 0)), d3 = now - 3 * 86400000;
  const warn = console.warn; const warns: string[] = [];
  console.warn = (...a: unknown[]) => { warns.push(String(a[0])); };
  const results: Record<string, unknown> = {};
  for (const mode of ['full', 'compacted', 'compacted+fix'] as Mode[]) {
    const messages = mode === 'full' ? raw : raw.map(m => compact(m, mode === 'compacted+fix'));
    const items = groupTranscript(messages);
    const rows = callbackRows(items, true);
    const before = rows.filter(r => r.callback);
    const vis = chiefVisibility(items, rows);
    const at = (i: number) => (items[i].kind === 'tools' ? items[i].messages[0] : items[i].message).at ?? 0;
    const firstAt = (row: { indices: number[] }) => at(row.indices[0]);
    const window = (since: number) => {
      const inWin = vis.rows.flatMap((row, r) => row.callback && row.spoken && firstAt(row) >= since ? [r] : []);
      const hidden: Record<string, number> = { routine: 0, superseded: 0, routine_notice: 0 };
      const routineBy: Record<string, number> = {};
      const perThread = new Map<string, number>();
      let shown = 0;
      for (const r of inWin) {
        const v = vis.verdicts[r]!;
        if (v.shown) { shown++; vis.rows[r].callback!.targets.forEach((t, k) => { if (!v.keep || v.keep.includes(k)) perThread.set(t.thread, (perThread.get(t.thread) ?? 0) + 1); }); }
        else { hidden[v.reason!]++; if (v.reason === 'routine') routineBy[v.keys[0]] = (routineBy[v.keys[0]] ?? 0) + 1; }
      }
      for (const [i, reason] of vis.hiddenItems) if (at(i) >= since) { if (items[i].kind === 'message' && (items[i] as { message: Message }).message.role === 'assistant') hidden.routine_notice += 0; void reason; }
      const plain = [...vis.hiddenItems].filter(([i]) => at(i) >= since && items[i].kind === 'message' && (items[i] as { message: Message }).message.role === 'assistant').length;
      return { cardsBefore: inWin.length, cardsAfter: shown, hidden: { routine: hidden.routine, superseded: hidden.superseded }, routineBy, plainRoutineLinesHidden: plain,
        threadsWithMoreThanOneVisibleCard: [...perThread].filter(([, n]) => n > 1).map(([t, n]) => t.slice(0, 8) + ':' + n) };
    };
    const probeOut: Record<string, string> = {};
    for (const [label, test] of probes) {
      const i = items.findIndex(item => test(item.kind === 'tools' ? item.messages[0] : item.message));
      if (i < 0) { probeOut[label] = 'NOT FOUND'; continue; }
      const r = vis.rows.findIndex(row => row.indices.includes(i));
      const row = vis.rows[r];
      if (row?.callback && row.spoken) { const v = vis.verdicts[r]!; probeOut[label] = v.shown ? `VISIBLE card (${v.kinds.join('/')} ${v.keys.join('/')})` : `hidden: ${v.reason} (${v.kinds.join('/')} ${v.keys.join('/')})`; }
      else probeOut[label] = vis.hiddenItems.has(i) ? `hidden: ${vis.hiddenItems.get(i)}` : 'VISIBLE plain line';
    }
    const trace = (thread: string) => vis.rows.flatMap((row, r) => row.callback?.targets.some(t => t.thread.startsWith(thread)) && vis.verdicts[r]
      ? [`${new Date(firstAt(row)).toISOString().slice(5, 16)} ${vis.verdicts[r]!.kinds.join('/')} [${vis.verdicts[r]!.keys.join('/')}] -> ${vis.verdicts[r]!.shown ? 'SHOWN' + (vis.verdicts[r]!.keep ? ' keep=' + vis.verdicts[r]!.keep : '') : vis.verdicts[r]!.reason}`] : [])
      .filter((_, k, all) => k >= all.length - 14);
    results[mode] = { traces: { ivey16ae: trace('16ae64ea'), nav_f3bc: trace('f3bcfb31'), voice11c4: trace('11c4d060'), desk_ee52: trace('ee528bf0') }, allHistory: window(0), last3Days: window(d3), probes: probeOut, duplicates: vis.duplicates.length };
  }
  console.warn = warn;
  results.warnings = [...new Set(warns)];
  writeFileSync('/tmp/freddai-chief-filter/results.json', JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
});
