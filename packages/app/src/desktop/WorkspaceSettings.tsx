import "./WorkspaceSettings.css";
import { ColorField } from "./ColorField";
import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Check, ChevronRight, GripVertical, Plus, Settings2, Trash2 } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetFooter } from "@freddai/ui/components/sheet";
import { Input } from "@freddai/ui/components/input";
import type { Project, Workspace } from "./types";
import { removeFromWorkspaceText } from "./ProjectWorkspaceActions";
import { moveProjectToWorkspace } from "./workspace-order";
import { EmailAccountsField, useEmailAccountChoices, type EmailSources } from "./EmailAccountsField";
import type { GoogleCommand } from "../google";

const projectDragType = "application/x-freddai-workspace-project";
const countLabel = (n: number) => `${n} ${n === 1 ? "project" : "projects"}`;
type Row = Pick<Project, "id" | "name" | "color" | "kind">;
/** Where a pointer release landed: a group (workspace id, or "" for No workspace) and optionally the row it is next to. */
type Drop = { group: string; row?: { id: string; after: boolean } };
type Confirm = { kind: "project"; project: Row; workspace: Workspace } | { kind: "workspace"; workspace: Workspace };

export function WorkspaceSettings({ projects: allProjects, workspaces, disabled, onSave, projectOrder, onAddProject, onOpenProjectSettings, onReorderUnassigned, googleCommand, onOpenAccounts, emailSources }: {
  projects: Row[]; workspaces: Workspace[]; disabled: boolean;
  onSave: (next: Workspace[]) => Promise<unknown>;
  /** Global project order; the "No workspace" list follows it. */
  projectOrder?: string[];
  /** Start the add-project flow. `workspaceId` is null for the "No workspace" group. Omit to keep only the "existing projects" picker. */
  onAddProject?: (workspaceId: string | null) => void;
  /** Open the per-project settings. Omit to hide the settings icon. */
  onOpenProjectSettings?: (projectId: string) => void;
  /** Reorder inside "No workspace" (this is the global project order). */
  onReorderUnassigned?: (id: string, target: string, after: boolean) => void;
  /** Host Google operations; when given, each workspace gets an "Email accounts" picker. Omit to hide it. */
  googleCommand?: GoogleCommand;
  /** Connector / Apple Mail clients for listing non-Google email accounts (desktop only). */
  emailSources?: EmailSources;
  /** Opens Settings → Connected accounts from the picker's empty state. */
  onOpenAccounts?: () => void;
}) {
  const emailChoices = useEmailAccountChoices(googleCommand, !!googleCommand && !disabled, emailSources);
  const projects = allProjects.filter(p => p.kind !== "commander");
  const byId = new Map(projects.map(p => [p.id, p]));
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [color, setColor] = useState("#b59ae9");
  const [adding, setAdding] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [savingProject, setSavingProject] = useState<string | null>(null);
  const saving = useRef(false);
  const [pickerError, setPickerError] = useState("");
  const [moveError, setMoveError] = useState("");
  const pickerWorkspace = workspaces.find(w => w.id === adding);
  const pickerHeading = useRef<HTMLHeadingElement | null>(null);
  const triggers = useRef<Record<string, HTMLButtonElement | null>>({});
  const addTrigger = useRef<HTMLButtonElement | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dragSource, setDragSource] = useState("");
  const [drop, setDrop] = useState<Drop | null>(null);
  const pointerDrag = useRef<{ id: string; source: string; x: number; y: number; moved: boolean } | null>(null);
  const [workspaceDrag, setWorkspaceDrag] = useState<{ id: string; target: string; after: boolean } | null>(null);
  const workspacePointer = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [openState, setOpenState] = useState<Record<string, boolean>>({});
  const isOpen = (id: string, fallback: boolean) => openState[id] ?? fallback;
  const toggle = (id: string, fallback: boolean) => setOpenState(state => ({ ...state, [id]: !(state[id] ?? fallback) }));
  const orderIndex = (id: string) => { const at = projectOrder?.indexOf(id) ?? -1; return at < 0 ? Number.MAX_SAFE_INTEGER : at; };
  const unassigned = projects.filter(p => !workspaces.some(w => w.projects.includes(p.id))).sort((a, b) => orderIndex(a.id) - orderIndex(b.id));
  const membersOf = (w: Workspace) => w.projects.map(id => byId.get(id)).filter((p): p is Row => !!p);
  const toggleButton = (id: string, open: boolean, fallback: boolean, children: ReactNode) =>
    <button type="button" className="workspace-toggle" aria-expanded={open} aria-controls={`workspace-body-${id || "none"}`} onClick={() => toggle(id, fallback)}>
      <ChevronRight size={16} className="workspace-chevron" data-open={open}/>{children}
    </button>;
  /** Saves and never swallows a failure: a rejected or false result is shown next to the list. */
  const save = async (next: Workspace[]) => {
    setMoveError("");
    try {
      const result = await onSave(next);
      if (result === false) setMoveError("Could not save your workspaces. Try again.");
      return result;
    } catch (error) {
      setMoveError(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };
  const workspaceAt = (x: number, y: number) => {
    const card = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-workspace-id]");
    return card && root.current?.contains(card) ? card.dataset.workspaceId : undefined;
  };
  const dropAt = (x: number, y: number): Drop | null => {
    const element = document.elementFromPoint(x, y);
    const card = element?.closest<HTMLElement>("[data-workspace-id]");
    if (!element || !card || !root.current?.contains(card)) return null;
    const rowElement = element.closest<HTMLElement>("[data-project-row]");
    if (!rowElement || !card.contains(rowElement)) return { group: card.dataset.workspaceId ?? "" };
    const bounds = rowElement.getBoundingClientRect();
    return { group: card.dataset.workspaceId ?? "", row: { id: rowElement.dataset.projectRow!, after: y > bounds.top + bounds.height / 2 } };
  };
  const moveWorkspace = (id: string, target: string, after: boolean) => {
    if (disabled || id === target) return;
    const workspace = workspaces.find(w => w.id === id);
    if (!workspace || !workspaces.some(w => w.id === target)) return;
    const next = workspaces.filter(w => w.id !== id);
    next.splice(next.findIndex(w => w.id === target) + (after ? 1 : 0), 0, workspace);
    if (next.some((w, index) => w.id !== workspaces[index].id)) void save(next);
  };
  const workspaceDrop = (x: number, y: number) => {
    const target = workspaceAt(x, y);
    const card = target && Array.from(root.current?.querySelectorAll<HTMLElement>("[data-workspace-id]") || []).find(card => card.dataset.workspaceId === target);
    if (!card) return null;
    const bounds = card.getBoundingClientRect();
    return { target: target!, after: y > bounds.top + bounds.height / 2 };
  };
  const clearWorkspaceDrag = () => { workspacePointer.current = null; setWorkspaceDrag(null); };
  const clearDrag = () => { pointerDrag.current = null; setDragging(null); setDrop(null); };
  const hot = (group: string) => drop?.group === group && !(drop.row && dragSource === group);
  const update = (workspace: Workspace) => save(workspaces.map(w => w.id === workspace.id ? workspace : w));
  const addProject = (workspace: Workspace, id: string) => {
    if (disabled || !projects.some(p => p.id === id) || workspace.projects.includes(id)) return;
    void update({ ...workspace, projects: [...workspace.projects, id] });
  };
  /** Reorders within a group, or moves a project from one group to another. Only the source membership is removed. */
  const commitMove = (id: string, source: string, to: Drop) => {
    if (disabled || !byId.has(id)) return;
    if (to.group === source) {
      if (!to.row || to.row.id === id) return;
      if (source === "") onReorderUnassigned?.(id, to.row.id, to.row.after);
      else sendMove(id, source, source, { targetProjectId: to.row.id, after: to.row.after });
      return;
    }
    sendMove(id, source, to.group, to.row && to.group ? { targetProjectId: to.row.id, after: to.row.after } : undefined);
  };
  const sendMove = (id: string, source: string, target: string, position?: { targetProjectId: string; after: boolean }) => {
    if (target && !workspaces.some(w => w.id === target)) return;
    const next = moveProjectToWorkspace(workspaces, id, target || null, position, source || undefined);
    if (next.some((w, i) => w.projects.join("\0") !== workspaces[i].projects.join("\0"))) void save(next);
  };
  const stepWithKeyboard = (id: string, group: string, list: Row[], offset: number) => {
    const neighbour = list[list.findIndex(p => p.id === id) + offset];
    if (neighbour) commitMove(id, group, { group, row: { id: neighbour.id, after: offset > 0 } });
  };
  const projectPointer = (id: string, source: string) => ({
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (disabled || e.button !== 0) return;
      e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
      pointerDrag.current = { id, source, x: e.clientX, y: e.clientY, moved: false };
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const state = pointerDrag.current;
      if (!state || disabled) return;
      if (!state.moved && Math.hypot(e.clientX - state.x, e.clientY - state.y) < 6) return;
      state.moved = true; setDragging(state.id); setDragSource(state.source);
      setDrop(dropAt(e.clientX, e.clientY));
      const viewport = root.current?.closest<HTMLElement>("[data-radix-scroll-area-viewport], .companion-workspaces");
      if (viewport) {
        const bounds = viewport.getBoundingClientRect();
        if (e.clientY < bounds.top + 40) viewport.scrollTop -= 16;
        if (e.clientY > bounds.bottom - 40) viewport.scrollTop += 16;
      }
    },
    onPointerUp: (e: PointerEvent<HTMLElement>) => {
      const state = pointerDrag.current;
      const target = dropAt(e.clientX, e.clientY);
      clearDrag();
      if (state?.moved && target) commitMove(state.id, state.source, target);
    },
    onPointerCancel: clearDrag, onLostPointerCapture: clearDrag,
  });
  const askConfirm = (next: Confirm) => { setConfirmError(""); setConfirm(next); };
  const runConfirm = async () => {
    if (!confirm || confirming) return;
    setConfirming(true); setConfirmError("");
    try {
      const result = confirm.kind === "workspace"
        ? await onSave(workspaces.filter(w => w.id !== confirm.workspace.id))
        : await onSave(workspaces.map(w => w.id === confirm.workspace.id ? { ...w, projects: w.projects.filter(id => id !== confirm.project.id) } : w));
      if (result === false || result === undefined) setConfirmError("Could not save the change. Nothing was removed. Try again.");
      else setConfirm(null);
    } catch (error) { setConfirmError(error instanceof Error ? error.message : String(error)); }
    finally { setConfirming(false); }
  };
  const projectRow = (p: Row, group: string, list: Row[], workspace?: Workspace) => {
    const indicator = drop?.group === group && drop.row?.id === p.id && dragging !== p.id ? `project-reorder-${drop.row.after ? "after" : "before"}` : "";
    return <li key={p.id} data-project-row={p.id} data-dragging={dragging === p.id} className={`workspace-project-row ${indicator}`}>
      <button type="button" className="project-drag-handle workspace-row-handle" disabled={disabled}
        aria-label={workspace ? `Move ${p.name} from ${workspace.name}` : `Move ${p.name}`}
        title="Drag to reorder or move to another group · Alt+↑/↓ to reorder"
        onKeyDown={e => {
          if (!e.altKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          stepWithKeyboard(p.id, group, list, e.key === "ArrowUp" ? -1 : 1);
        }}
        {...projectPointer(p.id, group)}><GripVertical size={14}/></button>
      <span className="workspace-project-dot" style={{ background: p.color }}/>
      <span className="workspace-project-name" title={p.name}>{p.name}</span>
      {onOpenProjectSettings && <Button variant="ghost" size="icon" aria-label={`Settings for ${p.name}`} title="Project settings" onClick={() => onOpenProjectSettings(p.id)}><Settings2 size={16}/></Button>}
      {!workspace && onOpenProjectSettings && <span className="workspace-row-spacer" aria-hidden="true"/>}
      {workspace && <Button variant="ghost" size="icon" aria-label={`Remove ${p.name} from ${workspace.name}`} title={`Remove from ${workspace.name}`} disabled={disabled} onClick={() => askConfirm({ kind: "project", project: p, workspace })}><Trash2 size={16}/></Button>}
    </li>;
  };
  const rows = (group: string, list: Row[], workspace?: Workspace) => list.length
    ? <ul className="workspace-project-list" aria-label={workspace ? `Projects in ${workspace.name}` : "Projects without a workspace"}>{list.map(p => projectRow(p, group, list, workspace))}</ul>
    : null;
  const confirmText = !confirm ? null : confirm.kind === "workspace"
    ? { title: `Delete workspace ${confirm.workspace.name}?`, body: "Its projects move to No workspace. No project, folder or thread is deleted.", action: "Delete workspace" }
    : removeFromWorkspaceText(confirm.project.name, confirm.workspace.name, !workspaces.some(w => w.id !== confirm.workspace.id && w.projects.includes(confirm.project.id)));
  return <div ref={root} className="workspace-settings workspace-root">
    <div className="workspace-toolbar">
      <Button type="button" variant="outline" aria-expanded={creating} disabled={disabled} onClick={() => setCreating(open => !open)}><Plus size={14}/>New workspace</Button>
      {workspaces.length > 1 && <p className="workspace-help">Drag a workspace handle to reorder. You can also focus a handle and press Alt+↑/↓.</p>}
    </div>
    {creating && <form className="workspace-create" onSubmit={async e => {
      e.preventDefault();
      if (disabled || !name.trim()) return;
      const result = await save([...workspaces, { id: crypto.randomUUID(), name: name.trim(), color, projects: [] }]);
      if (result !== undefined && result !== false) { setName(""); setCreating(false); }
    }}>
      <label className="grid flex-1 gap-2">Workspace name<Input aria-label="New workspace name" autoFocus value={name} onChange={e => setName(e.target.value)} disabled={disabled} placeholder="e.g. Personal" /></label>
      <div className="grid gap-2"><span>Color</span><ColorField compact label="New workspace color" value={color} onChange={setColor} disabled={disabled} /></div>
      <Button type="submit" disabled={disabled || !name.trim()}><Plus size={14}/>Create workspace</Button>
      <Button type="button" variant="ghost" onClick={() => setCreating(false)}>Cancel</Button>
    </form>}
    {moveError && <p role="alert" className="inline-error">{moveError}</p>}
    {workspaces.map(w => { const open = isOpen(w.id, workspaces.length <= 2); const members = membersOf(w); const memberCount = members.length;
      return <section key={w.id} data-workspace-id={w.id} aria-label={`${w.name} workspace`} className={`workspace-card workspace-section ${dragging ? "workspace-drop-ready" : ""} ${hot(w.id) ? "workspace-drop-target" : ""} ${workspaceDrag?.target === w.id && workspaceDrag.id !== w.id ? `project-reorder-${workspaceDrag.after ? "after" : "before"}` : ""}`} style={{ borderLeftColor: w.color }}
      onDragOver={e => { if (!disabled && e.dataTransfer.types.includes(projectDragType)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
      onDrop={e => { e.preventDefault(); setDragging(null); addProject(w, e.dataTransfer.getData(projectDragType)); }}>
      <div className="workspace-header">
        <button type="button" className="project-drag-handle" aria-label={`Reorder workspace ${w.name}`}
          title="Drag to reorder · Alt+↑/↓ to move" disabled={disabled || workspaces.length < 2}
          onKeyDown={e => {
            if (!e.altKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
            e.preventDefault();
            const offset = e.key === "ArrowUp" ? -1 : 1;
            const target = workspaces[workspaces.findIndex(other => other.id === w.id) + offset];
            if (target) moveWorkspace(w.id, target.id, offset > 0);
          }}
          onPointerDown={e => {
            if (disabled || e.button !== 0) return;
            e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
            workspacePointer.current = w.id;
            setWorkspaceDrag({ id: w.id, target: w.id, after: false });
          }}
          onPointerMove={e => {
            if (workspacePointer.current !== w.id || disabled) return;
            const target = workspaceDrop(e.clientX, e.clientY);
            setWorkspaceDrag(target ? { id: w.id, ...target } : null);
            const viewport = root.current?.closest<HTMLElement>("[data-radix-scroll-area-viewport], .companion-workspaces");
            if (viewport) {
              const bounds = viewport.getBoundingClientRect();
              if (e.clientY < bounds.top + 40) viewport.scrollTop -= 16;
              if (e.clientY > bounds.bottom - 40) viewport.scrollTop += 16;
            }
          }}
          onPointerUp={e => {
            const id = workspacePointer.current;
            const target = workspaceDrop(e.clientX, e.clientY);
            clearWorkspaceDrag();
            if (id && target) moveWorkspace(id, target.target, target.after);
          }}
          onPointerCancel={clearWorkspaceDrag} onLostPointerCapture={clearWorkspaceDrag}><GripVertical size={14}/></button>
        {toggleButton(w.id, open, workspaces.length <= 2, <><span className="workspace-dot" style={{ background: w.color }}/><span className="workspace-title">{w.name}</span><span className="workspace-badge">{countLabel(memberCount)}</span></>)}
        {onAddProject
          ? <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline" disabled={disabled} ref={el => { triggers.current[w.id] = el; }}><Plus size={14}/><span className="workspace-action-label">Add project</span></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onAddProject(w.id)}>New project…</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => { addTrigger.current = triggers.current[w.id]; setQuery(""); setPickerError(""); setAdding(w.id); }}>Existing projects…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          : <Button variant="outline" disabled={disabled} onClick={e => { addTrigger.current = e.currentTarget; setQuery(""); setPickerError(""); setAdding(w.id); }}><Plus size={14}/>Add projects</Button>}
        <Button variant="ghost" size="icon" aria-label={`Delete workspace ${w.name}`} title="Delete workspace" disabled={disabled} onClick={() => askConfirm({ kind: "workspace", workspace: w })}><Trash2 size={16}/></Button>
      </div>
      {open && <div id={`workspace-body-${w.id}`} className="workspace-body">
        <div className="workspace-edit">
          <Input key={`${w.id}:${w.name}`} className="flex-1" aria-label={`Name for ${w.name}`} defaultValue={w.name} disabled={disabled} onBlur={e => {
          const value = e.target.value.trim();
          if (value && value !== w.name) void update({ ...w, name: value });
          else e.target.value = w.name;
        }} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}/>
        <ColorField compact label={`Color for ${w.name}`} value={w.color} disabled={disabled} onChange={color => void update({ ...w, color })}/>
        </div>
        {googleCommand && <EmailAccountsField variant="workspace" label={`Email accounts for ${w.name}`} value={w.email_accounts ?? []} disabled={disabled}
          accounts={emailChoices.accounts ?? []} others={emailChoices.others} loading={emailChoices.loading} status={emailChoices.status} loadError={emailChoices.error || undefined} onOpenAccounts={onOpenAccounts}
          onChange={email_accounts => void update({ ...w, email_accounts })} />}
        {rows(w.id, members, w)}
        {!members.length && <p className="workspace-help">No projects yet. Use Add project, or drag a project here.</p>}
      </div>}
    </section>; })}
    {!workspaces.length && <p className="workspace-help">Create your first workspace to group projects in the sidebar.</p>}
    <section data-workspace-id="" aria-label="No workspace" className={`workspace-card workspace-section workspace-none ${hot("") ? "workspace-drop-target" : ""}`}>
      <div className="workspace-header">
        {toggleButton("", isOpen("", true), true, <><span className="workspace-title">No workspace</span><span className="workspace-badge">{countLabel(unassigned.length)}</span></>)}
        {onAddProject && <Button variant="outline" disabled={disabled} onClick={() => onAddProject(null)}><Plus size={14}/><span className="workspace-action-label">Add project</span></Button>}
      </div>
      <p className="workspace-help workspace-none-help">Projects that are not in a workspace.</p>
      {isOpen("", true) && <div id="workspace-body-none" className="workspace-body">
        {rows("", unassigned)}
        {!unassigned.length && <p className="workspace-help">{projects.length ? "Every project is in a workspace. Drop a project here to take it out of one." : "No projects yet. Use Add project."}</p>}
      </div>}
    </section>
    <Dialog open={!!confirm} onOpenChange={open => { if (!open && !confirming) setConfirm(null); }}>
      <DialogContent showCloseButton={false} className="workspace-confirm" onOpenAutoFocus={e => { e.preventDefault(); cancelButton.current?.focus(); }}>
        <DialogHeader><DialogTitle>{confirmText?.title}</DialogTitle><DialogDescription>{confirmText?.body}</DialogDescription></DialogHeader>
        {confirmError && <p role="alert" className="inline-error">{confirmError}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" ref={cancelButton} onClick={() => setConfirm(null)}>Cancel</Button>
          <Button type="button" variant="destructive" disabled={confirming || disabled} onClick={() => void runConfirm()}>{confirmText?.action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Sheet open={!!pickerWorkspace} onOpenChange={open => { if (!open) setAdding(null); }}>
      <SheetContent side="bottom" className="workspace-project-sheet" showCloseButton={false}
        onOpenAutoFocus={e => { e.preventDefault(); pickerHeading.current?.focus(); }}
        onCloseAutoFocus={e => { e.preventDefault(); addTrigger.current?.focus(); }}>
        <SheetHeader><SheetTitle ref={pickerHeading} tabIndex={-1}>Add projects to {pickerWorkspace?.name}</SheetTitle><SheetDescription>Tap a project to add it. Changes save immediately.</SheetDescription></SheetHeader>
        <div className="workspace-project-search"><Input aria-label="Search projects" placeholder="Search projects…" value={query} onChange={e => setQuery(e.target.value)}/></div>
        <div className="workspace-project-options">
          {projects.filter(p => p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(p => {
            const added = !!pickerWorkspace?.projects.includes(p.id);
            return <button type="button" key={p.id} className="workspace-project-option" aria-label={`${p.name}${added ? ', added' : ''}`} disabled={disabled || added || !!savingProject}
              onClick={async () => {
                if (!pickerWorkspace || saving.current || disabled || added) return;
                saving.current = true; setSavingProject(p.id); setPickerError("");
                try {
                  const result = await onSave(workspaces.map(w => w.id === pickerWorkspace.id ? { ...pickerWorkspace, projects: [...pickerWorkspace.projects, p.id] } : w));
                  if (result === false) setPickerError(`Could not add ${p.name}. Try again.`);
                } catch (error) { setPickerError(error instanceof Error ? error.message : String(error)); }
                finally { saving.current = false; setSavingProject(null); }
              }}>
              <span className="workspace-project-dot" style={{ background: p.color }}/><span>{p.name}</span>
              <span className="workspace-project-status">{added ? <><Check size={18}/>Added</> : savingProject === p.id ? 'Adding…' : <Plus size={18}/>}</span>
            </button>;
          })}
          {!projects.length ? <p>Add a project folder first, then choose it here.</p> : !projects.some(p => p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) && <p>No projects match “{query}”.</p>}
        </div>
        <SheetFooter>{pickerError && <p role="alert">{pickerError}</p>}<p role="status">{pickerWorkspace?.projects.filter(id => projects.some(p => p.id === id)).length ?? 0} projects in this workspace</p><Button onClick={() => setAdding(null)}>Done</Button></SheetFooter>
      </SheetContent>
    </Sheet>
  </div>;
}
