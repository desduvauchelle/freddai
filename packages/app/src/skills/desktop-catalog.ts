import { invoke } from "@tauri-apps/api/core";
import type { Project } from "../desktop/types";
import type { Skill } from "../desktop/SkillsSettings";
import type { CatalogRequest } from "./SkillCatalog";
import catalog from "./catalog.json";

export async function desktopCatalog(projects: Project[], request: CatalogRequest) {
  const project = request.project ? projects.find(p => p.id === request.project && !p.kind)?.path : null;
  if (request.project && !project) throw new Error("Skill project unavailable");
  const scope = project ? "project" : "global";
  const list = async () => {
    const { skills } = await invoke<{ skills: Skill[] }>("skills", { request: { action: "list", project } });
    const names = new Set(skills.filter(s => s.scope === scope)
      .flatMap(s => [s.name.toLowerCase(), s.folder?.toLowerCase()]));
    return catalog.filter(entry => names.has(entry.source.split("/").pop()!) || (entry.name && names.has(entry.name)))
      .map(entry => entry.source);
  };
  const installed = await list();
  if (request.action === "list") return installed;

  const { source } = request;
  if (!catalog.some(entry => entry.source === source)) throw new Error("Unknown skill catalog source");
  if (installed.includes(source)) throw new Error("skill_exists: " + source);
  const skill = source.split("/").slice(2).join("/");
  const result = await invoke<Skill | { candidates: unknown[] }>("skills", {
    request: { action: "install", project, scope, source, skill, replace: false },
  });
  if ("candidates" in result) throw new Error("Source changed. Review it using Install from GitHub.");
  return list();
}
