import { importRefusal, type ImportResult, type NeedsReconnect, type UnresolvedRef } from "./import-api";

const text = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
/** The host's own detail after `scout.import.<reason>: `, kept so a failure still says exactly what the host found. */
const detail = (e: unknown) => text(e).replace(/^.*?scout\.import\.[a-z_]+:\s*/s, "");

/** One specific sentence per refusal reason; any other error is shown as the host wrote it. */
export function importErrorMessage(e: unknown): string {
  switch (importRefusal(e)) {
    case "scout_running": return "Quit the Scout app, then try again.";
    case "scout_not_found": return "The Scout app's data was not found on this Mac, so there is nothing to import.";
    case "already_imported": return "Scout already has data here. The import never overwrites it.";
    case "nothing_to_import": return "The Scout app has no inbox to import yet.";
    case "validation_failed": return `The Scout app's data did not pass checks, so nothing was imported. ${detail(e)}`;
    case "land_failed": return `Could not save the imported data, so nothing was imported. ${detail(e)}`;
    default: return `Could not import from the Scout app: ${text(e)}`;
  }
}

/** Where a button in the import summary goes: Freddai's Connected accounts, Scout's model settings, Scout's Sources page or Scout's Rules (buckets) page. */
export type ImportTarget = "google" | "scoutmodel" | "sources" | "rules";
export interface ReconnectGroup { title: string; where: string; /** Absent for kinds this build does not know: there is no page to link to. */ target?: ImportTarget; entries: NeedsReconnect[] }
const GROUPS: { kinds: string[]; title: string; where: string; target: ImportTarget }[] = [
  { kinds: ["composio_connection", "provider"], title: "Connected services", where: "Settings > Connected services", target: "google" },
  { kinds: ["google_account"], title: "Google accounts", where: "Settings > Google accounts", target: "google" },
  { kinds: ["openrouter_key"], title: "Scout model", where: "Settings > Scout model (OpenRouter)", target: "scoutmodel" },
  { kinds: ["imap_account", "connector_file"], title: "Mail accounts", where: "Settings > Scout > Sources", target: "sources" },
];
/** `needs_reconnect` grouped by where the user fixes it. Kinds this build does not know get their own group, never dropped. */
export function reconnectGroups(list: readonly NeedsReconnect[]): ReconnectGroup[] {
  const known = new Set(GROUPS.flatMap(g => g.kinds));
  const out = GROUPS.map(g => ({ title: g.title, where: g.where, target: g.target, entries: list.filter(n => g.kinds.includes(n.kind)) })).filter(g => g.entries.length);
  const other = list.filter(n => !known.has(n.kind));
  return other.length ? [...out, { title: "Other", where: "Settings", entries: other }] : out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The unresolved list, summarised per kind: "3 buckets point at an agent account that doesn't exist here ...". */
export function unresolvedSummary(list: readonly UnresolvedRef[]): string[] {
  const agentUses = [...new Set(list.filter(u => u.kind === "agent_account").map(u => u.used_by))];
  const agentBuckets = agentUses.filter(u => /bucket/i.test(u)).length;
  const agentOther = agentUses.length - agentBuckets;
  const projects = new Set(list.filter(u => u.kind === "project").map(u => u.used_by)).size;
  const threads = list.filter(u => u.kind === "thread");
  const others = list.filter(u => !["agent_account", "project", "thread"].includes(u.kind));
  const lines: string[] = [];
  if (agentBuckets) lines.push(`${plural(agentBuckets, "bucket points", "buckets point")} at an agent account that doesn't exist here: pick an agent on each.`);
  if (agentOther) lines.push(`${plural(agentOther, "other setting points", "other settings point")} at an agent account that doesn't exist here: pick an agent on each.`);
  if (projects) lines.push(`${plural(projects, "bucket points", "buckets point")} at a project that doesn't exist here: pick a project on each.`);
  if (threads.length) lines.push("Chat links stay with the Scout app, so old thread links will not open here.");
  if (others.length) lines.push(`${plural(others.length, "reference", "references")} could not be matched here (${others.map(o => `${o.kind} ${o.id}`).join(", ")}).`);
  return lines;
}

/** True when the unresolved list holds references the user fixes on the buckets (an agent account or a project to pick on each). */
export const unresolvedNeedsBuckets = (list: readonly UnresolvedRef[]): boolean => list.some(u => u.kind === "agent_account" || u.kind === "project");

/** Items in the copy summary: top-level files and folders the import copied. */
export function copiedLine(r: ImportResult): string {
  return `Copied ${plural(r.copied.length, "item", "items")} from the Scout app. The Scout app's own data was not changed.`;
}
export function pausedLine(n: number): string {
  return `${plural(n, "bucket", "buckets")} imported paused: turn each back on when you're ready.`;
}
