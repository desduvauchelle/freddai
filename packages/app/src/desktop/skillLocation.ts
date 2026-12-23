/** Where a skill is actually installed, computed from the scan (`managed`, `foundOn`, canonical `path`). */
export type LocItem = { managed: boolean; path: string; foundOn?: { agents: string[]; shared: boolean } };
export type SkillLocation = { freddy: boolean; shared: boolean; agents: string[]; label: string; detail: string };

const SHARED_DIR = /\/\.agents\/skills\//;

/**
 * The scan dedupes by canonical path, so one item can list several locations. When the real folder is the shared
 * agents folder, agent dirs listing it are links to it, not separate installs. Only a real folder inside an
 * agent's own dir counts as that agent's copy.
 */
export function classifyLocation(items: LocItem[], agentLabel: (id: string) => string = id => id, assistantName = "Master Chief"): SkillLocation {
  let freddy = false; let shared = false; const agents: string[] = [];
  for (const i of items) {
    if (i.managed) { freddy = true; continue; }
    const f = i.foundOn; if (!f) continue;
    const realInShared = f.shared && (SHARED_DIR.test(i.path) || f.agents.length === 0);
    if (f.shared) shared = true;
    if (!realInShared) for (const a of f.agents) if (!agents.includes(a)) agents.push(a);
  }
  const names = agents.map(agentLabel);
  const copy = names.length ? `${names.join(", ")} ${names.length > 1 ? "copies" : "copy"}` : "";
  const parts: string[] = [];
  if (freddy) parts.push(`${assistantName} library`);
  if (shared) parts.push("Shared folder");
  const only = !freddy && !shared;
  let label = parts.join(" + ");
  if (only) label = names.length === 1 ? `${names[0]} only` : names.length ? names.join(", ") : "On agent";
  else if (copy) label += ` + ${copy}`;
  else if (shared && !freddy) label = "Shared folder · all agents";
  const detail = freddy && !shared && !names.length ? `Stored in ${assistantName}'s library and linked into every agent.`
    : shared && !freddy && !names.length ? "Stored in the shared agents folder, which every agent that supports it reads. Not installed separately on each agent."
    : only ? `Installed separately in ${names.join(", ") || "an agent folder"}.` : label;
  return { freddy, shared, agents, label, detail };
}

export type LocFilter = "all" | "freddy" | "shared" | "agent" | "problems";
export const matchesLocFilter = (f: LocFilter, loc: SkillLocation, problem: boolean) =>
  f === "all" ? true : f === "freddy" ? loc.freddy : f === "shared" ? loc.shared : f === "agent" ? loc.agents.length > 0 : problem;

/** How a visible cell should read: via the assistant, via the shared folder, an agent's own copy, or the plain status. */
export function cellVia(loc: SkillLocation, harness: string, status: string): "freddy" | "shared" | "own" | null {
  if (status !== "native" && status !== "linked") return null;
  if (loc.agents.includes(harness)) return "own";
  if (loc.freddy) return "freddy";
  if (loc.shared) return "shared";
  return null;
}

export const visibleToAgent = (status: string | undefined) => status === "native" || status === "linked" || status === "conflict";
