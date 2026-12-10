import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@freddai/ui/components/popover";
import type { Workspace } from "../types";
import {
  NO_WORKSPACE_PROJECTS_LABEL, assignGroups, assignmentLabel, assignmentValue, parseAssignmentValue, staleNote,
  type ResolvedAssignment, type ScoutProject,
} from "../assignment";

export interface SourceAssignProps {
  /** The inbox's name, for the control's accessible name. */
  label: string;
  workspaces: readonly Workspace[];
  projects: readonly ScoutProject[];
  assignment: ResolvedAssignment;
  /** False when the shell gave Scout no Freddai workspaces: the menu then offers only "Not assigned" and says why. */
  available: boolean;
  /** Text of the button while nothing is chosen. Default "Not assigned". */
  placeholder?: string;
  onChange(choice: { workspaceId?: string; projectId?: string }): void;
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Where an inbox goes: one of Freddai's workspaces, a project of a workspace, a project that belongs to no workspace, or nothing.
 * A searchable, grouped listbox (the user has dozens of projects). Opens from the button; type to filter, arrows move, Enter picks, Escape closes.
 */
export function SourceAssign({ label, workspaces, projects, assignment, available, placeholder, onChange }: SourceAssignProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const current = assignmentValue(assignment);
  const { groups, noWorkspace } = useMemo(() => assignGroups(workspaces, projects), [workspaces, projects]);
  const q = norm(query);
  const shown = useMemo(() => {
    if (!q) return { groups, noWorkspace };
    return {
      groups: groups.flatMap(g => {
        const wsMatch = norm(g.workspace!.name).includes(q);
        const ps = wsMatch ? g.projects : g.projects.filter(p => norm(p.name).includes(q));
        return wsMatch || ps.length ? [{ ...g, projects: ps }] : [];
      }),
      noWorkspace: norm(NO_WORKSPACE_PROJECTS_LABEL).includes(q) ? noWorkspace : noWorkspace.filter(p => norm(p.name).includes(q)),
    };
  }, [groups, noWorkspace, q]);
  const showNone = !q || norm("Not assigned").includes(q);
  const empty = !showNone && !shown.groups.length && !shown.noWorkspace.length;

  const pick = (value: string) => { setOpen(false); setQuery(""); if (value !== current) onChange(parseAssignmentValue(value)); };
  const options = () => [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const move = (from: HTMLElement | null, step: 1 | -1) => {
    const all = options();
    const at = from ? all.indexOf(from) : -1;
    all[Math.min(all.length - 1, Math.max(0, at + step))]?.focus();
  };
  const onSearchKey = (e: KeyboardEvent) => { if (e.key === "ArrowDown") { e.preventDefault(); move(null, 1); } };
  const onOptionKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(e.currentTarget, 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (options()[0] === e.currentTarget) (list.current?.parentElement?.querySelector("input") as HTMLInputElement | null)?.focus(); else move(e.currentTarget, -1); }
  };
  const option = (value: string, text: string, opts: { aria?: string; indent?: boolean; color?: string; strong?: boolean } = {}) => (
    <button key={value || "none"} type="button" role="option" aria-selected={value === current} aria-label={opts.aria} tabIndex={-1} data-value={value} className={`srcs-assign-opt${opts.indent ? " srcs-assign-indent" : ""}${opts.strong ? " srcs-assign-strong" : ""}`}
      onClick={() => pick(value)} onKeyDown={onOptionKey}>
      {opts.color && <span className="srcs-ws-dot" style={{ background: opts.color }} aria-hidden="true" />}
      <span className="srcs-assign-text">{text}</span>
      {value === current && <Check size={13} aria-hidden="true" className="srcs-assign-check" />}
    </button>
  );

  return (
    <div className="srcs-assign">
      <Popover open={open} onOpenChange={o => { setOpen(o); if (!o) setQuery(""); }}>
        <PopoverTrigger asChild>
          <button type="button" role="combobox" className="srcs-select srcs-assign-trigger" data-assign-trigger aria-label={`Workspace for ${label}`} aria-haspopup="listbox" aria-expanded={open} data-unassigned={!current || undefined}>
            <span className="srcs-assign-value">{!current && placeholder ? placeholder : assignmentLabel(assignment)}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="srcs-assign-pop">
          {available && <input className="srcs-assign-search" autoFocus aria-label="Search workspaces and projects" placeholder="Search workspaces and projects" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onSearchKey} />}
          <div className="srcs-assign-list" ref={list} role="listbox" aria-label={`Choices for ${label}`}>
            {showNone && option("", "Not assigned")}
            {shown.groups.map(g => (
              <div key={g.workspace!.id} role="group" aria-label={`Workspace ${g.workspace!.name}`} className="srcs-assign-group">
                {option(`w:${g.workspace!.id}`, g.workspace!.name, { aria: `${g.workspace!.name}, whole workspace`, color: g.workspace!.color, strong: true })}
                {g.projects.map(p => option(`p:${g.workspace!.id}:${p.id}`, p.name, { aria: `${p.name}, project in ${g.workspace!.name}`, indent: true }))}
              </div>
            ))}
            {shown.noWorkspace.length > 0 && (
              <div role="group" aria-label={NO_WORKSPACE_PROJECTS_LABEL} className="srcs-assign-group">
                <div className="srcs-assign-head" aria-hidden="true">{NO_WORKSPACE_PROJECTS_LABEL}</div>
                {shown.noWorkspace.map(p => option(`p::${p.id}`, p.name, { aria: `${p.name}, project without a workspace`, indent: true }))}
              </div>
            )}
            {empty && <div className="srcs-assign-empty srcs-muted" role="status">Nothing matches "{query.trim()}".</div>}
          </div>
          {!available && <p className="srcs-assign-note srcs-muted" role="status">Workspaces and projects come from Freddai. They are not available in this view, so inboxes cannot be assigned here.</p>}
          {available && workspaces.length === 0 && projects.length === 0 && <p className="srcs-assign-note srcs-muted" role="status">Freddai has no workspaces or projects yet.</p>}
        </PopoverContent>
      </Popover>
      {assignment.stale && <p className="srcs-assign-stale" role="status" data-testid="assignment-stale">{staleNote(assignment.stale)}</p>}
    </div>
  );
}
