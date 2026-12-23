/** Pure helpers shared by the phone's Scout tabs. No React, no client calls. */
import type { Proposal, PropState } from '../../../desktop/scout/auto-api';
import { actionChain, isNoteProposal, noteProposalContent, outgoingMail, stepErrors } from '../../../desktop/scout/proposals/proposals-model';
import { endedWithoutRunning } from '../../../desktop/scout/rules/run-log-model';
import type { Item, Source } from '../../../desktop/scout/types';

export const sendsMail = (p: Pick<Proposal, 'actions'>): boolean => p.actions.some(a => a.kind === 'send' || a.kind === 'forward');
/** Why the outgoing message of a send or forward proposal cannot be shown, so it must not be approved from the phone. Undefined when every outgoing step can be read. */
export function draftProblem(p: Pick<Proposal, 'actions'>): string | undefined {
  for (const a of p.actions) {
    const m = outgoingMail(a);
    if (!m) continue;
    if (m.to.length === 0) return `This proposal's ${m.mode === 'forward' ? 'forward' : 'reply'} has no recipient in the data the Mac sent, so the phone cannot show what would go out. Review it in Freddai on your Mac.`;
    if (m.mode === 'reply' && !m.body.trim()) return "This proposal's reply has no text in the data the Mac sent, so the phone cannot show what would go out. Review it in Freddai on your Mac.";
  }
  return undefined;
}
/** How many emails approving these proposals will send (one per send or forward step). */
export const outgoingCount = (list: readonly Pick<Proposal, 'actions'>[]): number => list.reduce((n, p) => n + p.actions.filter(a => a.kind === 'send' || a.kind === 'forward').length, 0);
export const isOpenState = (s: PropState): boolean => s === 'pending' || s === 'stale';
/** Waits for the owner: pending, or stale after a bucket edit. A stale proposal whose "only after read" deferral ended without running ("Not run: ...") does not. */
export const isOpenProposal = (p: Pick<Proposal, 'state' | 'results' | 'held_reason'>): boolean => isOpenState(p.state) && !endedWithoutRunning(p);
export const isSettled = (s: PropState): boolean => s === 'executed' || s === 'partial' || s === 'failed' || s === 'rejected' || s === 'stale' || s === 'undone';

/** The one-line "what will be done" of a proposal, worded like the desktop action chain ("Read thread → Draft reply"). */
export function proposalSummary(p: Proposal): string {
  if (isNoteProposal(p)) return noteProposalContent(p).summary ?? 'Update a note';
  const chain = actionChain(p);
  return chain ? chain[0]!.toUpperCase() + chain.slice(1) : 'No steps';
}

/** Why a finished proposal did not work: every failing step's text, else the host's stop reason. Undefined when nothing failed. */
export function failureText(p: Proposal): string | undefined {
  const steps = stepErrors(p);
  if (steps.length) return steps.join(' ');
  if (p.state === 'failed') return p.stop_reason ?? p.held_reason ?? 'The steps failed.';
  if (p.state === 'partial') return 'Some steps did not finish.';
  return undefined;
}

export const senderOf = (item: Item | undefined): string => item?.from?.name?.trim() || item?.from?.email?.trim() || '';

/** The mailbox address of an item, taken from its source (as the desktop mail view does), else from the email data. */
export function accountOf(item: Item, sources: readonly Source[]): string | undefined {
  return sources.find(s => s.id === item.sourceId)?.account ?? (item.data.kind === 'email' ? item.data.account : undefined);
}

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
/** "now", "5m", "2h", "3d", then "Nov 3". */
export function shortAgo(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ts);
  if (diff < MIN) return 'now';
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`;
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
const dateTime = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const dateTimeLabel = (ts: number): string => dateTime.format(ts);

/** One sentence from the host's lowercase reason text ("client messages always get your eyes" -> "Client messages always get your eyes."). */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const s = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/** A proposed step as the phone shows it: "Gmail · denis@work.example → sender", no internal step id and no "no destination" filler. */
export function phoneActionLine(a: { kind: string; tool?: string | null; account?: string | null; destination?: string | null; args?: unknown }, skillLine: string): string {
  if (a.kind === 'use_skill') return skillLine;
  const head = [a.tool ?? a.kind, a.account].filter(Boolean).join(' · ');
  return a.destination ? `${head} → ${a.destination}` : head;
}
