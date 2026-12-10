import type { AutoBucketState, AutoMode } from '../../../desktop/scout/auto-api';
import { automaticBlockers, automaticReason } from '../../../desktop/scout/buckets/auto-model';
import { MODE_HINT, MODE_NAME } from '../../../desktop/scout/buckets/mode-model';
import type { Bucket, Source } from '../../../desktop/scout/types';

const MODES: AutoMode[] = ['draft', 'training', 'automatic'];

/**
 * Why each target mode is unavailable, with the same gates as the Mac's mode control (ActivationStrip).
 * An empty `sourceIds` means NO account (not "all"): Baby monitor and Automatic are blocked, Off never is.
 */
export function modeBlocks(bucket: Bucket, row: AutoBucketState | undefined, sources: Source[]): { all?: string; training?: string; automatic?: string } {
  if (!row) return { all: 'Scout could not read this bucket’s mode.' };
  if (bucket.sourceIds.length === 0) return { training: UNASSIGNED_TIP, automatic: UNASSIGNED_TIP };
  const auto = automaticReason(row, automaticBlockers(bucket, sources));
  return auto ? { automatic: `Automatic is unavailable: ${auto}` } : {};
}
export const UNASSIGNED_TIP = 'No email account assigned. Pick one under Inboxes, then choose this mode.';

/** Off / Baby monitor / Automatic. Each change goes to the Mac and the control follows what the Mac reports, never a guess. */
export function ModeControl({ bucket, row, sources, busy, onSelect }: { bucket: Bucket; row: AutoBucketState | undefined; sources: Source[]; busy: boolean; onSelect: (mode: AutoMode) => void }) {
  const blocks = modeBlocks(bucket, row, sources);
  const mode = row?.mode;
  const blockedFor = (m: AutoMode): string | undefined => (m === mode ? undefined : blocks.all ?? (m === 'training' ? blocks.training : m === 'automatic' ? blocks.automatic : undefined));
  const blockedModes = MODES.filter(m => blockedFor(m));
  const unassigned = bucket.sourceIds.length === 0;
  const reason = blocks.all ?? (blockedModes.length === 0 ? undefined : unassigned
    ? `${blockedModes.map(m => MODE_NAME[m]).join(' and ')} ${blockedModes.length > 1 ? 'need' : 'needs'} an email account assigned. Pick one under Inboxes.`
    : blockedFor('automatic'));
  // The host's own warnings for this bucket ("no rules, needs a Scout model", "inboxes added since activation", project missing, ...) as the Mac's strip shows them: all of them, except the one already given as the Automatic reason unless Automatic is on.
  const autoReason = row && !unassigned ? automaticReason(row, automaticBlockers(bucket, sources)) : undefined;
  const warnings = (row?.warnings ?? []).filter(w => w !== autoReason || mode === 'automatic');
  return <div className="companion-scout-mode">
    <div role="radiogroup" aria-label={`Mode for ${bucket.name}`} aria-busy={busy || undefined} className="companion-scout-seg">
      {MODES.map(m => {
        const blocked = blockedFor(m);
        return <button key={m} type="button" role="radio" aria-checked={mode === m} disabled={busy || !!blocked} title={blocked} onClick={() => { if (mode !== m) onSelect(m); }}>{MODE_NAME[m]}</button>;
      })}
    </div>
    {mode && <p className="companion-scout-row-sub">{MODE_HINT[mode]}</p>}
    {reason && <p className="companion-scout-row-sub" data-testid="mode-reason">{reason}</p>}
    {warnings.length > 0 && <ul className="companion-scout-warnings" aria-label={`Warnings for ${bucket.name}`}>{warnings.map((w, i) => <li key={`${i}-${w}`}>{w}</li>)}</ul>}
  </div>;
}
