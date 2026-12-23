import { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import type { Bucket, BucketStep, BucketsFile, Source, StepKind, Workspace } from '../../../desktop/scout/types';
import { sourceDisplayName } from '../../../desktop/scout/source-display';
import { newStep } from '../../../desktop/scout/buckets/editor-model';
import { FEED_HIGHLIGHT_HINT, NOTE_INSTRUCTIONS_HINT } from '../../../desktop/scout/buckets/editor-model';
import type { CompanionClient } from '../../companion';
import {
  CONDITION_FIELDS, CONDITION_OPS, EDIT_ON_MAC, PHONE_ADDABLE_STEPS, PHONE_SNOOZE_RULES, StaleBucketError, addRule, addStep, bucketProblems, setBucketInbox, oneInboxMessage, createBucketEdit, deleteBucketEdit, finishBucket, moveStep, patchRule, patchStepOf,
  removeRule, removeStepOf, ruleHint, saveBucketEdit, snoozeLabel, stepEditableOnPhone, stepSummary,
} from '../buckets-edit';
import { readBuckets } from '../scout-client';
import { errorMessage } from '../types';
import { ScoutFormSheet } from './ScoutFormSheet';
import { SwitchRow } from './SwitchRow';

type Failure = { message: string; stale: boolean };

function StepRow({ step, index, count, busy, onPatch, onMove, onRemove }: { step: BucketStep; index: number; count: number; busy: boolean; onPatch: (p: Partial<BucketStep>) => void; onMove: (by: -1 | 1) => void; onRemove: () => void }) {
  const editable = stepEditableOnPhone(step);
  const summary = stepSummary(step);
  const hasInput = editable && ['label', 'snooze', 'update_note', 'feed'].includes(step.kind);
  return <li className="companion-scout-step" data-kind={step.kind}>
    <div className="companion-scout-step-head">
      <span className="companion-scout-row-main"><span className="companion-scout-row-title">{index + 1}. {step.label}</span>{!hasInput && summary && <span className="companion-scout-row-sub">{summary}</span>}</span>
      <Button type="button" variant="ghost" size="icon" aria-label={`Move ${step.label} up`} disabled={busy || index === 0} onClick={() => onMove(-1)}><ArrowUp /></Button>
      <Button type="button" variant="ghost" size="icon" aria-label={`Move ${step.label} down`} disabled={busy || index === count - 1} onClick={() => onMove(1)}><ArrowDown /></Button>
      <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${step.label}`} disabled={busy} onClick={onRemove}><Trash2 /></Button>
    </div>
    <SwitchRow label={`Run ${step.label}`} checked={step.enabled !== false} disabled={busy} onChange={on => onPatch({ enabled: on })} />
    {!editable && <p className="companion-scout-note">{EDIT_ON_MAC}</p>}
    {editable && step.kind === 'label' && <label className="companion-scout-field">Label name<input type="text" value={step.detail ?? ''} placeholder="e.g. Receipts" disabled={busy} onChange={e => onPatch({ detail: e.target.value })} /></label>}
    {editable && step.kind === 'snooze' && <label className="companion-scout-field">Snooze until<select value={step.snoozeRule ?? 'tomorrow_morning'} disabled={busy} onChange={e => onPatch({ snoozeRule: e.target.value as BucketStep['snoozeRule'] })}>{PHONE_SNOOZE_RULES.map(r => <option key={r} value={r}>{snoozeLabel(r)}</option>)}</select></label>}
    {editable && step.kind === 'update_note' && <>
      <label className="companion-scout-field">Instructions<textarea rows={3} maxLength={2000} value={step.detail ?? ''} placeholder={NOTE_INSTRUCTIONS_HINT} disabled={busy} onChange={e => onPatch({ detail: e.target.value })} /></label>
      <label className="companion-scout-field">Note title<input type="text" value={step.noteTitle ?? ''} disabled={busy} onChange={e => onPatch({ noteTitle: e.target.value || undefined })} /></label>
    </>}
    {editable && step.kind === 'feed' && <label className="companion-scout-field">What to highlight<textarea rows={3} maxLength={2000} value={step.detail ?? ''} placeholder={FEED_HIGHLIGHT_HINT} disabled={busy} onChange={e => onPatch({ detail: e.target.value })} /></label>}
  </li>;
}

/**
 * Edit one bucket (or a new one). Saves re-read scout-buckets.json and replace only this bucket; when the Mac changed it meanwhile nothing is written
 * and the editor offers a reload. Skills, reply text, sending and per-step models are shown read-only: they are written on the Mac.
 */
export function BucketEditorSheet({ client, bucket, isNew, workspaces, sources, onFile, onClose }: {
  client: CompanionClient; bucket: Bucket; isNew: boolean; workspaces: readonly Workspace[]; sources: readonly Source[]; onFile: (file: BucketsFile) => void; onClose: () => void;
}) {
  const [base, setBase] = useState(bucket);
  const [draft, setDraft] = useState(bucket);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const problems = bucketProblems(draft, Date.now(), isNew);
  const dirty = isNew || JSON.stringify(draft) !== JSON.stringify(base);
  const fail = (e: unknown) => setFailure({ message: errorMessage(e), stale: e instanceof StaleBucketError });
  const run = async (work: () => Promise<void>) => { setBusy(true); setFailure(undefined); try { await work(); } catch (e) { fail(e); } finally { setBusy(false); } };

  const save = () => run(async () => {
    const next = finishBucket(draft);
    const file = isNew ? await createBucketEdit(client, next) : await saveBucketEdit(client, base, next);
    onFile(file); onClose();
  });
  const remove = () => run(async () => { onFile(await deleteBucketEdit(client, base.id)); onClose(); });
  const reload = () => run(async () => {
    const file = await readBuckets(client);
    onFile(file);
    const latest = file.buckets.find(b => b.id === base.id);
    if (!latest) { onClose(); return; }
    setBase(latest); setDraft(latest);
  });
  // A bucket belongs to exactly one inbox. A bound existing bucket shows it read-only; a new or unbound one (or a legacy one with several) gets a single-choice picker.
  const current = draft.sourceIds[0];
  const locked = !isNew && base.sourceIds.length === 1;
  const choices = sources.filter(s => s.id === current || (!s.paused && !s.removed));
  const label = (id: string) => { const s = sources.find(x => x.id === id); return s ? `${sourceDisplayName(s)}${s.removed ? ' (removed)' : s.paused ? ' (off)' : ''}` : `Unknown source (${id})`; };
  const n = draft.sourceIds.length;

  return <ScoutFormSheet open onClose={onClose} busy={busy} title={isNew ? 'New bucket' : draft.name || 'Bucket'} description={isNew ? 'Name it, pick its inbox, rules and steps.' : 'Rules and steps for the mail this bucket catches.'}
    footer={<>
      <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="button" disabled={busy || !dirty || problems.length > 0 || !!failure?.stale} onClick={() => void save()}>{busy ? 'Working…' : 'Save'}</Button>
    </>}>
    <label className="companion-scout-field">Name<input type="text" aria-label="Bucket name" value={draft.name} aria-invalid={!draft.name.trim() || undefined} disabled={busy} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
    <SwitchRow label="Enabled" checked={draft.enabled} disabled={busy} onChange={enabled => setDraft({ ...draft, enabled })} />
    <label className="companion-scout-field">Workspace
      <select value={draft.workspaceId ?? ''} disabled={busy} onChange={e => setDraft({ ...draft, workspaceId: e.target.value || null })}>
        <option value="">All workspaces</option>
        {[...workspaces].sort((a, b) => a.order - b.order).map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
        {draft.workspaceId && !workspaces.some(w => w.id === draft.workspaceId) && <option value={draft.workspaceId}>Unknown workspace</option>}
      </select>
    </label>

    <fieldset className="companion-scout-fieldset" disabled={busy} aria-label="Inbox" data-testid="bucket-inboxes">
      <legend>Inbox</legend>
      {locked
        ? <p className="companion-scout-note" data-testid="inbox-fixed">{label(current!)}<span className="companion-scout-row-sub"> Applies to mail from this inbox only.</span></p>
        : <>
            <p className="companion-scout-note" data-testid="inboxes-summary">{n > 1 ? `${oneInboxMessage(n)} Pick the one it keeps.` : 'Pick the one inbox this bucket applies to.'}</p>
            {n === 0 && <p className="companion-scout-warn" role="alert" data-testid="no-account-warning">No email account assigned. This bucket cannot run until you pick one.</p>}
            <label className="companion-scout-field">Inbox<select value={n === 1 ? current : ''} data-testid="inbox-picker" onChange={e => setDraft(e.target.value ? setBucketInbox(draft, e.target.value) : { ...draft, sourceIds: [] })}>
              <option value="">Choose an inbox…</option>
              {choices.map(s => <option key={s.id} value={s.id}>{label(s.id)} · {s.account}</option>)}
            </select></label>
            {!sources.some(s => !s.paused && !s.removed) && <p className="companion-scout-note" data-testid="no-active-sources">No active sources. Turn one on in Scout&apos;s Sources tab.</p>}
          </>}
    </fieldset>

    <section className="companion-scout-section" aria-label="When">
      <h3>When</h3>
      <label className="companion-scout-field">Match<select value={draft.conditions.match} disabled={busy} onChange={e => setDraft({ ...draft, conditions: { ...draft.conditions, match: e.target.value as 'all' | 'any' } })}><option value="all">All of these rules</option><option value="any">Any of these rules</option></select></label>
      {draft.conditions.rules.length === 0 && <p className="companion-scout-note">No rules: Scout sorts by the bucket&apos;s description and examples.</p>}
      <ul className="companion-scout-list">{draft.conditions.rules.map((r, i) => <li key={r.id} className="companion-scout-rule" aria-label={`Rule ${i + 1}`}>
        <label className="companion-scout-field">Field<select value={r.field} disabled={busy} onChange={e => setDraft(patchRule(draft, r.id, { field: e.target.value as typeof r.field }))}>{CONDITION_FIELDS.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}</select></label>
        <label className="companion-scout-field">Condition<select value={r.op} disabled={busy} onChange={e => setDraft(patchRule(draft, r.id, { op: e.target.value as typeof r.op }))}>{CONDITION_OPS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
        <label className="companion-scout-field">Value<input type="text" value={r.value} disabled={busy} aria-label={`Rule ${i + 1} value`} placeholder={ruleHint(r)} onChange={e => setDraft(patchRule(draft, r.id, { value: e.target.value }))} /></label>
        <Button type="button" variant="outline" disabled={busy} aria-label={`Remove rule ${i + 1}`} onClick={() => setDraft(removeRule(draft, r.id))}><Trash2 />Remove rule</Button>
      </li>)}</ul>
      <Button type="button" variant="outline" disabled={busy} onClick={() => setDraft(addRule(draft))}><Plus />Add rule</Button>
      <SwitchRow label="Only after marked as read" hint="Mail-changing steps and the feed wait until you've read the message. Notifications still arrive right away." checked={!!draft.onlyAfterRead} disabled={busy} onChange={onlyAfterRead => setDraft({ ...draft, onlyAfterRead })} />
    </section>

    <section className="companion-scout-section" aria-label="Then do">
      <h3>Then do</h3>
      <p className="companion-scout-note">Runs top to bottom.</p>
      {draft.steps.length === 0 && <p className="companion-scout-note">No steps yet.</p>}
      <ol className="companion-scout-list">{draft.steps.map((s, i) => <StepRow key={s.id} step={s} index={i} count={draft.steps.length} busy={busy}
        onPatch={p => setDraft(patchStepOf(draft, s.id, p))} onMove={by => setDraft(moveStep(draft, s.id, by))} onRemove={() => setDraft(removeStepOf(draft, s.id))} />)}</ol>
      <label className="companion-scout-field">Add step<select value="" disabled={busy} onChange={e => { if (e.target.value) setDraft(addStep(draft, e.target.value as StepKind)); }}>
        <option value="">Choose a step…</option>
        {PHONE_ADDABLE_STEPS.map(k => <option key={k} value={k}>{newStep(k).label}</option>)}
      </select></label>
      <p className="companion-scout-note">Replies, sending, forwarding and skills are written on your Mac.</p>
    </section>

    {problems.length > 0 && <ul className="companion-scout-problems" aria-label="Fix before saving">{problems.map(p => <li key={p}>{p}</li>)}</ul>}
    {failure && <div role="alert" className="companion-scout-error">{failure.message}{failure.stale && <> <Button type="button" variant="outline" disabled={busy} onClick={() => void reload()}>Reload</Button></>}</div>}

    {!isNew && <section className="companion-scout-danger" aria-label="Delete bucket">
      {!confirmDelete
        ? <Button type="button" variant="destructive" disabled={busy} onClick={() => { setFailure(undefined); setConfirmDelete(true); }}>Delete bucket</Button>
        : <div role="group" aria-label="Confirm delete">
            <p>Delete {base.name}? This can&apos;t be undone.</p>
            <p className="companion-scout-row-sub">Its pending proposals are dropped; past runs stay in your mail and can still be undone from the email.</p>
            <div className="companion-scout-confirm"><Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}>{busy ? 'Deleting…' : 'Delete'}</Button><Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmDelete(false)}>Keep bucket</Button></div>
          </div>}
    </section>}
  </ScoutFormSheet>;
}

