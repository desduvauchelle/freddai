import { ContextMenuItem } from "@freddai/ui/components/context-menu";
import { DropdownMenuItem } from "@freddai/ui/components/dropdown-menu";
import { toast } from "@freddai/ui/components/sonner";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FolderSearch } from "lucide-react";
import { useSatelliteMode } from "./satellite";

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Checks the project's root folder, then reveals it in Finder; every failure is logged and shown as a toast. */
export async function revealProjectFolder(project: { name: string; path?: string | null }): Promise<void> {
  const fail = (reason: string, message: string, detail?: unknown) => {
    console.error("project_reveal_in_finder_failed", { reason, project: project.name, path: project.path ?? null, detail: detail === undefined ? undefined : errorText(detail) });
    toast.error(message, { id: "project-reveal", duration: 8000 });
  };
  const path = project.path?.trim();
  if (!path) return fail("no_root", `Can't reveal “${project.name}”: this project has no local folder.`);
  let status: string;
  try { status = await invoke<string>("project_folder_status", { path }); }
  catch (e) { return fail("status_check_failed", `Can't reveal “${project.name}”: couldn't check ${path} (${errorText(e)}).`, e); }
  if (status === "missing") return fail("folder_missing", `Can't reveal “${project.name}”: folder not found at ${path}.`);
  if (status !== "directory") return fail("not_a_directory", `Can't reveal “${project.name}”: ${path} is not a folder.`);
  try { await revealItemInDir(path); }
  catch (e) { fail("reveal_failed", `Can't reveal “${project.name}” in Finder: ${errorText(e)}`, e); }
}

/**
 * "Reveal in Finder" for a project card menu: selects the project's root folder in its parent Finder window.
 * macOS desktop only (the caller gates on native; this also hides it on non-Mac and satellite Macs, whose folders live elsewhere).
 */
export function ProjectRevealAction({ project, menu = "context" }: { project: { name: string; path?: string | null }; menu?: "context" | "dropdown" }) {
  const satellite = useSatelliteMode();
  if (typeof navigator === "undefined" || !/Mac/.test(navigator.platform) || satellite !== false) return null;
  const Item = menu === "dropdown" ? DropdownMenuItem : ContextMenuItem;
  return <Item onSelect={() => { void revealProjectFolder(project); }}><FolderSearch size={14} />Reveal in Finder</Item>;
}
