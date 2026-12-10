import { useState } from "react";
import { ChevronLeft, Plus } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@freddai/ui/components/popover";

export interface LinkCandidate { id: string; label: string; /** Where the source is now ("Unassigned", "LiveCase"). */ where: string }

/** "+ Link source" on a workspace or project group: lists the sources that are not in that group yet; picking one links it there. */
export function LinkSourcePicker({ targetName, candidates, onPick }: { targetName: string; candidates: LinkCandidate[]; onPick(sourceId: string): void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="srcs-link-btn" aria-label={`Link source to ${targetName}`} aria-haspopup="menu" aria-expanded={open}>
          <Plus size={13} aria-hidden="true" /> Link source
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="srcs-assign-pop">
        <div className="srcs-assign-list" role="menu" aria-label={`Sources to link to ${targetName}`}>
          {candidates.length === 0
            ? <div className="srcs-assign-empty srcs-muted" role="status">Every source is already linked here.</div>
            : candidates.map(c => (
              <button key={c.id} type="button" role="menuitem" className="srcs-assign-opt" onClick={() => { setOpen(false); onPick(c.id); }}>
                <span className="srcs-assign-text">{c.label}</span>
                <span className="srcs-muted srcs-link-where">{c.where}</span>
              </button>
            ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface LinkProject { id: string; name: string; /** The assignment value of the project in this group (`p:<workspaceId>:<projectId>`). */ value: string }

/**
 * "Link to a project…" for a group with many projects: step 1 picks the project (searchable), step 2 picks the source to link to it.
 * Every project is reachable from the group header in two clicks, without listing each empty project on the page.
 */
export function LinkToProjectPicker({ groupName, projects, candidatesFor, onPick }: { groupName: string; projects: LinkProject[]; candidatesFor(value: string): LinkCandidate[]; onPick(sourceId: string, value: string): void }) {
  const [open, setOpen] = useState(false);
  const [project, setProject] = useState<LinkProject | undefined>();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = projects.filter(p => !q || p.name.toLowerCase().includes(q));
  const close = (o: boolean) => { setOpen(o); if (!o) { setProject(undefined); setQuery(""); } };
  return (
    <Popover open={open} onOpenChange={close}>
      <PopoverTrigger asChild>
        <button type="button" className="srcs-link-btn" aria-label={`Link to a project in ${groupName}`} aria-haspopup="menu" aria-expanded={open}>
          <Plus size={13} aria-hidden="true" /> Link to a project…
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="srcs-assign-pop">
        {!project ? (
          <>
            <input className="srcs-assign-search" autoFocus aria-label="Search projects" placeholder="Search projects" value={query} onChange={e => setQuery(e.target.value)} />
            <div className="srcs-assign-list" role="menu" aria-label={`Projects in ${groupName}`}>
              {shown.length === 0 && <div className="srcs-assign-empty srcs-muted" role="status">No projects match.</div>}
              {shown.map(p => <button key={p.value} type="button" role="menuitem" className="srcs-assign-opt" onClick={() => setProject(p)}><span className="srcs-assign-text">{p.name}</span></button>)}
            </div>
          </>
        ) : (
          <>
            <button type="button" className="srcs-link-btn" onClick={() => setProject(undefined)}><ChevronLeft size={13} aria-hidden="true" /> {project.name}</button>
            <div className="srcs-assign-list" role="menu" aria-label={`Sources to link to ${project.name}`}>
              {candidatesFor(project.value).length === 0
                ? <div className="srcs-assign-empty srcs-muted" role="status">Every source is already linked here.</div>
                : candidatesFor(project.value).map(c => (
                  <button key={c.id} type="button" role="menuitem" className="srcs-assign-opt" onClick={() => { close(false); onPick(c.id, project.value); }}>
                    <span className="srcs-assign-text">{c.label}</span>
                    <span className="srcs-muted srcs-link-where">{c.where}</span>
                  </button>
                ))}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
