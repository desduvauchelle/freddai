import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Mail } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import type { Source } from '../../../desktop/scout/types';
import { resolveAssignment } from '../../../desktop/scout/assignment';
import { applySourceChange, loadSources, updateSourcePref, type SourceChange } from '../scout-client';
import { assignmentLists, groupSources, kindLabel, SYNC_LABEL, sourceTitle, syncKey } from '../sources-model';
import { useScoutLoad } from '../use-scout-load';
import { errorMessage, type ScoutTabProps } from '../types';
import { SourceSheet } from '../components/SourceSheet';
import { FilteredEmpty, useInboxScope } from '../components/InboxScope';

/** Mail accounts grouped by Freddai workspace. Tap one to choose its workspace and project, nickname and pause. Adding and removing accounts is the Mac's. */
export function SourcesTab({ client, snapshot }: ScoutTabProps) {
  const load = useScoutLoad(() => loadSources(client), [client]);
  const loaded = load.status === 'ready' ? load.data : undefined;
  const [sources, setSources] = useState<Source[] | undefined>();
  useEffect(() => { if (loaded) setSources(loaded); }, [loaded]);
  const [openId, setOpenId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const { workspaces, projects } = useMemo(() => assignmentLists(snapshot), [snapshot]);
  const scope = useInboxScope();
  // The inbox filter narrows this list to the one account; every account stays reachable through "All inboxes" (Off accounts included).
  const shown = useMemo(() => (sources ?? []).filter(s => scope.matches(s.id)), [sources, scope]);
  const groups = useMemo(() => groupSources(shown, workspaces), [shown, workspaces]);

  const save = async (id: string, change: SourceChange) => {
    const before = sources ?? [];
    setSaving(true); setError(undefined);
    setSources(before.map(s => (s.id === id ? applySourceChange(s, change) : s)));
    try { setSources(await updateSourcePref(client, id, change)); setOpenId(undefined); }
    catch (e) { setSources(before); setError(errorMessage(e)); }
    finally { setSaving(false); }
  };
  const close = () => { setOpenId(undefined); setError(undefined); };
  const open = sources?.find(s => s.id === openId);

  if (load.status === 'error' && !sources) return <div><p role="alert" className="companion-scout-error">{load.error}</p><Button variant="outline" onClick={load.reload}>Try again</Button></div>;
  if (!sources) return <p role="status" className="companion-scout-status">Loading sources…</p>;
  return <div className="companion-scout-sources">
    {groups.length === 0 && scope.filter !== 'all' && <FilteredEmpty scope={scope} text={`${scope.name ?? 'This inbox'} is not in your sources.`} />}
    {groups.length === 0 && scope.filter === 'all' && <p className="companion-scout-note">No mail accounts yet.</p>}
    {groups.map(g => <section key={g.id} className="companion-scout-group" aria-label={`Workspace ${g.name}`}>
      <h2>{g.color && <span className="companion-scout-dot" style={{ background: g.color }} aria-hidden="true" />}{g.name}<span>{g.sources.length}</span></h2>
      <ul className="companion-scout-list">{g.sources.map(s => {
        const key = syncKey(s);
        const project = resolveAssignment(s, workspaces, projects).project;
        return <li key={s.id}><button type="button" className="companion-scout-row" onClick={() => { setError(undefined); setOpenId(s.id); }}>
          <Mail size={18} aria-hidden="true" />
          <span className="companion-scout-row-main">
            <span className="companion-scout-row-title">{sourceTitle(s)}</span>
            <span className="companion-scout-row-sub">{s.account}</span>
            <span className="companion-scout-row-sub">{kindLabel(s)}{project ? ` · ${project.name}` : ''}</span>
            {key === 'error' && <span className="companion-scout-error companion-scout-row-sub" role="alert">{s.lastError ?? 'The last sync failed.'}</span>}
          </span>
          <span className="companion-scout-pill" data-state={key}>{SYNC_LABEL[key]}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button></li>;
      })}</ul>
    </section>)}
    <p className="companion-scout-note companion-scout-mac-only">Add a mail account in Freddai on your Mac</p>
    {error && !open && <p role="alert" className="companion-scout-error">{error}</p>}
    {open && <SourceSheet key={open.id} source={open} workspaces={workspaces} projects={projects} saving={saving} error={error} onSave={change => void save(open.id, change)} onClose={close} />}
  </div>;
}
