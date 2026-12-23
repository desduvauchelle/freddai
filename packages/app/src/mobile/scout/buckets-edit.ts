/**
 * Bucket editing for the phone: pure draft helpers and the merge-safe writes to scout-buckets.json.
 * The file has no revision field, so every write re-reads it first and replaces only the edited bucket; the edited bucket itself
 * must still equal the copy the editor opened with, otherwise the Mac changed it and nothing is written.
 */
import type { CompanionClient } from '../companion';
import type { Bucket, BucketStep, BucketsFile, Condition, ConditionField, ConditionOp, ScoutSettings, Source, StepKind } from '../../desktop/scout/types';
import { codeFor, newCondition, stepConfigProblems, newStep, SNOOZE_RULES, SNOOZE_RULE_LABEL } from '../../desktop/scout/buckets/editor-model';
import { starterBuckets, hasStarterFor, STARTER_BUCKET_IDS } from '../../desktop/scout/buckets/templates';
import { defaultBucketSourceIds } from '../../desktop/scout/model';
import { parseBucketsFile } from '../../desktop/scout/store';
import { deleteBucket, readBuckets, readBucketsText, writeBucketsText } from './scout-client';

export const STALE_BUCKET_MESSAGE = 'This bucket was changed on your Mac. Reload to see it.';
export const GONE_BUCKET_MESSAGE = 'This bucket was deleted on your Mac. Reload to see it.';
export const NAME_REQUIRED = "Name can't be empty";
export const INBOX_REQUIRED = 'Pick an inbox';
export const oneInboxMessage = (n: number) => `A bucket belongs to exactly one inbox (got ${n}).`;
/** Throws unless the bucket has at most one inbox: the host rejects more, so the phone never writes it. */
export function assertOneInbox(b: Bucket): void { if (b.sourceIds.length > 1) throw new Error(`${b.name || b.id}: ${oneInboxMessage(b.sourceIds.length)}`); }
/** The bucket bound to exactly this one inbox (replaces whatever it had). */
export const setBucketInbox = (b: Bucket, sourceId: string): Bucket => ({ ...b, sourceIds: [sourceId] });
export class StaleBucketError extends Error { constructor(message = STALE_BUCKET_MESSAGE) { super(message); this.name = 'StaleBucketError'; } }

/** JSON with sorted keys: two copies of one bucket compare equal whatever order the Mac wrote their keys in. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const same = (a: unknown, b: unknown) => canon(a) === canon(b);

/** Buckets the list shows: real ones (not suggestions the Mac still waits on, not dismissed ones), in priority order. */
export const liveBuckets = (file: BucketsFile): Bucket[] =>
  file.buckets.filter(b => !b.suggested && b.suggestion?.status !== 'dismissed').sort((a, b) => (Number.isFinite(a.priority) ? a.priority : 0) - (Number.isFinite(b.priority) ? b.priority : 0));

type RawFile = Record<string, unknown> & { buckets: Record<string, unknown>[] };
/**
 * One merge-safe write of scout-buckets.json. The file is read again right now (the Mac may have written since the editor opened), validated
 * with the desktop parser, and `change` edits the RAW json: fields the phone does not know (examples, catches, stopIf, skill data,
 * future fields, other settings) are never parsed away or rewritten. Returns the parsed file that was written.
 */
async function editBucketsFile(client: CompanionClient, change: (raw: RawFile, parsed: BucketsFile, now: number) => void, now: number): Promise<BucketsFile> {
  const text = await readBucketsText(client);
  const parsed: BucketsFile = text == null ? { version: 2, buckets: [], rulesLearned: [] } : parseBucketsFile(text);
  const raw = (text == null ? { version: 2, buckets: [], rulesLearned: [] } : JSON.parse(text)) as RawFile;
  change(raw, parsed, now);
  const out = JSON.stringify(raw, null, 2);
  await writeBucketsText(client, out);
  return parseBucketsFile(out);
}

/**
 * Saves `next` over `base` (the copy the editor opened with). Throws `StaleBucketError` without writing when the Mac changed or deleted that bucket meanwhile.
 * Only the fields the editor changed (base vs next) are applied to the bucket as the Mac holds it now, plus `updatedAt`.
 */
export function saveBucketEdit(client: CompanionClient, base: Bucket, next: Bucket, now = Date.now()): Promise<BucketsFile> {
  try { assertOneInbox(next); } catch (e) { return Promise.reject(e); }
  return editBucketsFile(client, (raw, parsed) => {
    const current = parsed.buckets.find(b => b.id === base.id);
    const target = raw.buckets.find(b => b.id === base.id);
    if (!current || !target) throw new StaleBucketError(GONE_BUCKET_MESSAGE);
    if (!same(current, base)) throw new StaleBucketError();
    const b = base as unknown as Record<string, unknown>, n = next as unknown as Record<string, unknown>;
    for (const key of new Set([...Object.keys(b), ...Object.keys(n)])) {
      if (same(b[key], n[key])) continue;
      if (n[key] === undefined) delete target[key]; else target[key] = n[key];
    }
    target.updatedAt = now;
  }, now);
}

/** Appends a new bucket; refuses when the id is already taken (someone else just made it). */
export function createBucketEdit(client: CompanionClient, bucket: Bucket, now = Date.now()): Promise<BucketsFile> {
  try { assertOneInbox(bucket); } catch (e) { return Promise.reject(e); }
  return editBucketsFile(client, raw => {
    if (raw.buckets.some(b => b.id === bucket.id)) throw new StaleBucketError('A bucket with this id already exists on your Mac. Reload to see it.');
    const priority = Math.max(-1, ...raw.buckets.map(b => (typeof b.priority === 'number' && Number.isFinite(b.priority) ? b.priority : 0))) + 1;
    raw.buckets.push({ ...bucket, priority, createdAt: now, updatedAt: now } as unknown as Record<string, unknown>);
  }, now);
}

/** The host deletes first (it drops pending proposals); only then the bucket leaves the file, re-read so other buckets' edits survive. */
export async function deleteBucketEdit(client: CompanionClient, bucketId: string): Promise<BucketsFile> {
  await deleteBucket(client, bucketId);
  const text = await readBucketsText(client);
  if (text == null || !parseBucketsFile(text).buckets.some(b => b.id === bucketId)) return readBuckets(client);
  return editBucketsFile(client, raw => { raw.buckets = raw.buckets.filter(b => b.id !== bucketId); }, Date.now());
}

/** Changes Scout's settings (agent and classifier model) and nothing else in the file. */
export function saveScoutSettings(client: CompanionClient, patch: Partial<ScoutSettings>): Promise<BucketsFile> {
  return editBucketsFile(client, raw => { raw.settings = { ...(raw.settings as object | undefined), ...patch }; }, Date.now());
}

// ---- Drafts

/** A blank bucket, enabled and last in priority; Off in the host until the user picks a mode. Starts on the filtered inbox, else the default one (`defaultBucketSourceIds`). */
export function blankBucket(sources: readonly Source[], file: BucketsFile, selectedInbox?: string, now = Date.now()): Bucket {
  return {
    id: `bkt-${now}`, name: '', code: 'NB', workspaceId: null, enabled: true, priority: Math.max(-1, ...file.buckets.map(b => b.priority)) + 1, trigger: 'new_message',
    sourceIds: defaultBucketSourceIds(sources as Source[], selectedInbox), conditions: { match: 'all', rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: now, updatedAt: now, suggested: false,
  };
}

export type BucketTemplate = { key: string; bucket: Bucket };
/** The desktop's starter buckets for the filtered (else default) inbox (one inbox each), minus the ones that inbox already has. */
export function templateChoices(sources: readonly Source[], file: BucketsFile, selectedInbox?: string, now = Date.now()): BucketTemplate[] {
  const sourceIds = defaultBucketSourceIds(sources as Source[], selectedInbox);
  const taken = (id: string) => (sourceIds[0] ? hasStarterFor(file.buckets, id, sourceIds[0]) : file.buckets.some(b => b.id === id));
  const ids = Object.values(STARTER_BUCKET_IDS);
  const priority = Math.max(-1, ...file.buckets.map(b => b.priority)) + 1;
  return starterBuckets(now, sourceIds).filter((_, i) => !taken(ids[i]!)).map((b, i) => ({ key: b.id, bucket: { ...b, enabled: true, priority: priority + i } }));
}

// ---- Rules

export const CONDITION_FIELDS: { value: ConditionField; label: string }[] = [
  { value: 'from', label: 'From' }, { value: 'to', label: 'To' }, { value: 'sender', label: 'Sender' }, { value: 'subject_body', label: 'Subject or body' }, { value: 'source', label: 'Source' }, { value: 'attachment', label: 'Attachment' },
];
export const CONDITION_OPS: { value: ConditionOp; label: string }[] = [
  { value: 'is', label: 'is' }, { value: 'is_not', label: 'is not' }, { value: 'is_in', label: 'is in' }, { value: 'mentions', label: 'mentions' }, { value: 'doesnt_mention', label: "doesn't mention" }, { value: 'contains', label: 'contains' }, { value: 'doesnt_contain', label: "doesn't contain" },
];
export const ruleHint = (c: Pick<Condition, 'field' | 'op'>): string =>
  c.field === 'attachment' ? 'yes or no' : c.op === 'is_in' || c.op === 'mentions' || c.op === 'doesnt_mention' ? 'Separate several with commas' : '';
export const addRule = (b: Bucket): Bucket => ({ ...b, conditions: { ...b.conditions, rules: [...b.conditions.rules, newCondition()] } });
export const patchRule = (b: Bucket, id: string, patch: Partial<Condition>): Bucket => ({ ...b, conditions: { ...b.conditions, rules: b.conditions.rules.map(r => (r.id === id ? { ...r, ...patch } : r)) } });
export const removeRule = (b: Bucket, id: string): Bucket => ({ ...b, conditions: { ...b.conditions, rules: b.conditions.rules.filter(r => r.id !== id) } });

// ---- Steps

/** Steps the phone can add: only simple parameters. The rest (reply text, sending, forwarding, skills) are written on the Mac. */
export const PHONE_ADDABLE_STEPS: StepKind[] = ['label', 'archive', 'delete', 'unsubscribe', 'create_task', 'update_note', 'feed', 'notify', 'snooze', 'log'];
/** Step kinds that need a rich editor, a skill file or per-step models: shown read-only. */
export const MAC_ONLY_STEPS: ReadonlySet<StepKind> = new Set<StepKind>(['use_skill', 'draft_reply', 'send', 'forward']);
export const EDIT_ON_MAC = 'Edit this step on your Mac';
/** Phone-editable snooze rules (a fixed date and time is set on the Mac). */
export const PHONE_SNOOZE_RULES = SNOOZE_RULES.filter(r => r !== 'at');
export const snoozeLabel = (r: string): string => SNOOZE_RULE_LABEL[r as keyof typeof SNOOZE_RULE_LABEL] ?? r;

/** Whether the step can be edited here. A snooze at a fixed time is the Mac's. */
export const stepEditableOnPhone = (s: BucketStep): boolean => !MAC_ONLY_STEPS.has(s.kind) && !(s.kind === 'snooze' && s.snoozeRule === 'at');

/** The one parameter worth showing in the list: label name, snooze rule, instructions, skill name, recipients, reply text. */
export function stepSummary(s: BucketStep): string {
  const clip = (t: string) => (t.length > 80 ? `${t.slice(0, 79)}…` : t);
  switch (s.kind) {
    case 'label': return s.detail?.trim() ? `Label: ${clip(s.detail.trim())}` : 'No label name yet';
    case 'snooze': return s.snoozeRule === 'at' ? (s.snoozeAt ? `Until ${new Date(s.snoozeAt).toLocaleString()}` : 'Until a date') : `Until ${snoozeLabel(s.snoozeRule ?? 'tomorrow_morning').toLowerCase()}`;
    case 'use_skill': return s.skillName ? `Skill: ${s.skillName}${s.models?.length ? ` · ${s.models.length} model${s.models.length === 1 ? '' : 's'}` : ''}` : 'Skill not chosen';
    case 'forward': return s.recipients?.length ? `To ${clip(s.recipients.join(', '))}` : 'No recipients yet';
    case 'draft_reply': case 'send': return s.detail?.trim() ? clip(s.detail.trim()) : s.kind === 'send' ? 'Uses the draft above' : 'No reply text yet';
    case 'update_note': return s.detail?.trim() ? clip(s.detail.trim()) : 'No instructions yet';
    case 'feed': return s.detail?.trim() ? clip(s.detail.trim()) : 'Summary in your Feed';
    default: return s.detail?.trim() ? clip(s.detail.trim()) : '';
  }
}

export const addStep = (b: Bucket, kind: StepKind): Bucket => ({ ...b, steps: [...b.steps, newStep(kind)] });
export const patchStepOf = (b: Bucket, id: string, patch: Partial<BucketStep>): Bucket => ({ ...b, steps: b.steps.map(s => (s.id === id ? { ...s, ...patch } : s)) });
export const removeStepOf = (b: Bucket, id: string): Bucket => ({ ...b, steps: b.steps.filter(s => s.id !== id) });
export function moveStep(b: Bucket, id: string, by: -1 | 1): Bucket {
  const from = b.steps.findIndex(s => s.id === id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= b.steps.length) return b;
  const steps = [...b.steps];
  const [moved] = steps.splice(from, 1);
  steps.splice(to, 0, moved!);
  return { ...b, steps };
}

/** Everything that blocks a save, in the desktop's words: an empty name, steps with nothing configured, rules with no value. */
export function bucketProblems(b: Bucket, now = Date.now(), requireInbox = false): string[] {
  const out: string[] = [];
  if (!b.name.trim()) out.push(NAME_REQUIRED);
  if (requireInbox && b.sourceIds.length === 0) out.push(INBOX_REQUIRED);
  out.push(...stepConfigProblems(b, now).map(p => p.message));
  b.conditions.rules.forEach((r, i) => { if (!r.value.trim()) out.push(`Rule ${i + 1}: enter a value`); });
  return out;
}

/** The bucket as it will be saved: trimmed name, and a badge code for a bucket that never had a name. */
export const finishBucket = (b: Bucket): Bucket => ({ ...b, name: b.name.trim(), code: b.code && b.code !== 'NB' ? b.code : codeFor(b.name) });
