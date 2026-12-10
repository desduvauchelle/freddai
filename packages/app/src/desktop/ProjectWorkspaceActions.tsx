import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from '@freddai/ui/components/context-menu';
import { DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@freddai/ui/components/dropdown-menu';
import { FolderInput, Folders } from 'lucide-react';
import type { Workspace } from './types';

/** Confirmation copy shared by the workspace settings page and the project card menus. */
export function removeFromWorkspaceText(projectName: string, workspaceName: string, leavesAllWorkspaces: boolean) {
  return { title: `Remove ${projectName} from ${workspaceName}?`, body: `${projectName} stays in Freddai with all its threads, and its folder on disk is not touched. It only leaves this workspace${leavesAllWorkspaces ? " and moves to No workspace." : "."}`, action: "Remove from workspace" };
}

/** Props for ProjectTile's confirmed "Remove from workspace" item (shown last, in red). */
export function removeFromWorkspaceRequest(project: { id: string; name: string }, source: string | null, workspaces: readonly Workspace[], onConfirm: () => void) {
  if (!source) return undefined;
  const from = workspaces.find(w => w.id === source);
  return { ...removeFromWorkspaceText(project.name, from?.name ?? 'this workspace', !workspaces.some(w => w.id !== source && w.projects.includes(project.id))), onConfirm };
}

/** The source is the card's section, not every workspace containing this project. `menu` picks the matching primitives. */
export function ProjectWorkspaceActions({ workspaces, source, onMove, menu = "context" }: {
  workspaces: readonly Workspace[]; source: string | null; onMove: (target: string | null) => void; menu?: "context" | "dropdown";
}) {
  const dropdown = menu === "dropdown";
  const Item = dropdown ? DropdownMenuItem : ContextMenuItem;
  const Sub = dropdown ? DropdownMenuSub : ContextMenuSub;
  const SubTrigger = dropdown ? DropdownMenuSubTrigger : ContextMenuSubTrigger;
  const SubContent = dropdown ? DropdownMenuSubContent : ContextMenuSubContent;
  const targets = workspaces.filter(w => w.id !== source);
  return <>
    {targets.length > 0 && <Sub>
      <SubTrigger><FolderInput size={14} />Move to workspace</SubTrigger>
      <SubContent>{targets.map(w => <Item key={w.id} onSelect={() => onMove(w.id)}><Folders size={14} />{w.name}</Item>)}</SubContent>
    </Sub>}
  </>;
}
