import { useMemo, useState } from 'react';
import { Button } from '@freddai/ui/components/button';
import type { Source, Workspace } from '../../../desktop/scout/types';
import { staleNote, resolveAssignment, type ScoutProject } from '../../../desktop/scout/assignment';
import { SYNC_LABEL, draftChange, initialDraft, kindLabel, projectChoices, sourceTitle, syncKey, withWorkspace, type SourceDraft } from '../sources-model';
import type { SourceChange } from '../scout-client';
import { ScoutFormSheet } from './ScoutFormSheet';
import { SwitchRow } from './SwitchRow';

/**
 * One mail account: workspace, project, nickname and pause. Saving is optimistic in the list behind; the Mac's own error text shows here and
 * the draft stays so nothing typed is lost. Connecting, disconnecting and signing in stay on the Mac.
 */
export function SourceSheet({ source, workspaces, projects, saving, error, onSave, onClose }: {
  source: Source; workspaces: readonly Workspace[]; projects: readonly ScoutProject[]; saving: boolean; error?: string;
  onSave: (change: SourceChange) => void; onClose: () => void;
}) {
  const initial = useMemo(() => initialDraft(source, workspaces, projects), [source, workspaces, projects]);
  const [draft, setDraft] = useState<SourceDraft>(initial);
  const stale = resolveAssignment(source, workspaces, projects).stale;
  const choices = projectChoices(draft.workspaceId, workspaces, projects);
  const change = draftChange(initial, draft);
  const key = syncKey(source);
  return <ScoutFormSheet open onClose={onClose} busy={saving} title={sourceTitle(source)} description={`${source.account} · ${kindLabel(source)}`}
    footer={<><Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button><Button type="button" disabled={saving || !change} onClick={() => change && onSave(change)}>{saving ? 'Saving…' : 'Save'}</Button></>}>
    <p className="companion-scout-sync" data-state={key}><span className="companion-scout-pill" data-state={key}>{SYNC_LABEL[key]}</span></p>
    {source.lastError && <p role="alert" className="companion-scout-error">{source.lastError}</p>}
    <label className="companion-scout-field">Workspace
      <select value={draft.workspaceId} disabled={saving} onChange={e => setDraft(withWorkspace(draft, e.target.value, workspaces, projects))}>
        <option value="">Not assigned</option>
        {[...workspaces].sort((a, b) => a.order - b.order).map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </label>
    <label className="companion-scout-field">Project
      <select value={draft.projectId} disabled={saving} onChange={e => setDraft({ ...draft, projectId: e.target.value })}>
        <option value="">No project</option>
        {choices.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
    {stale && <p role="status" className="companion-scout-note">{staleNote(stale)}</p>}
    {!workspaces.length && <p role="status" className="companion-scout-note">Freddai has no workspaces yet. Create them in Settings.</p>}
    <label className="companion-scout-field">Nickname
      <input type="text" value={draft.nickname} maxLength={40} placeholder="Add nickname" disabled={saving} onChange={e => setDraft({ ...draft, nickname: e.target.value })} />
    </label>
    <SwitchRow label="Paused" hint="A paused account is not read by Scout." checked={draft.paused} disabled={saving} onChange={paused => setDraft({ ...draft, paused })} />
    {error && <p role="alert" className="companion-scout-error">{error}</p>}
  </ScoutFormSheet>;
}
