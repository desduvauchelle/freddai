import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, Trash2, TriangleAlert } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { Switch } from "@freddai/ui/components/switch";
import { Textarea } from "@freddai/ui/components/textarea";
import { SkillCatalog, type CatalogClient } from "../skills/SkillCatalog";
import { desktopCatalog } from "../skills/desktop-catalog";
import { classifyLocation, matchesLocFilter, cellVia, visibleToAgent, type LocFilter, type SkillLocation } from "./skillLocation";
import type { Project } from "./types";

type Status = "native" | "linked" | "hidden" | "conflict" | "unsupported";
export type Skill = { id: string; name: string; folder?: string; description: string; scope: "global" | "project"; managed: boolean; enabled?: boolean; locations?: string[]; foundOn?: { agents: string[]; shared: boolean }; source: { kind: "local" | "git" | "adopted" | "plugin" | "external"; url?: string; commit?: string; subdir?: string; originalPath?: string; path: string }; path: string; harnesses: Record<string, { status: Status; path?: string; detail?: string; enabled?: boolean | null }>; lint: string[]; descriptionChars: number; updatedAt?: string };
type Harness = { id: string; label: string; readsAgentsDir: boolean; supported: boolean; supportsToggle: boolean };
type BrokenLink = { kind: "broken_link"; name: string; path: string; dir: string; target: string };
type SkillList = { storePath: string; trashPath?: string; brokenLinks?: BrokenLink[]; skills: Skill[]; harnesses: Harness[]; budget: { perHarness: Record<string, number>; caps: { claude: number; codex: number } }; errors: string[] };
type Candidate = { name: string; description: string; subdir: string };
type Detail = { frontmatter: Record<string, unknown>; body: string; files: string[] };

const NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const TEMPLATE = "## When to use\n\n## Steps\n";
const home = (p: string) => p.replace(/^\/(?:Users|home)\/[^/]+/, "~");
const FREDDY_HOW = (s: Skill) => s.source.kind === "git" ? `Installed from GitHub ${s.source.url ?? ""}`.trim() : s.source.kind === "adopted" ? `Moved from ${s.source.originalPath ? home(s.source.originalPath) : "an agent folder"}` : "Created here";
const NO_TOGGLE = (label: string) => `${label} has no per-skill setting. Use the switch at the start of the row to turn this skill on or off for all agents.`;
const CELL: Record<Status, { text: string; cls: string }> = {
  native: { text: "native", cls: "text-green-600" }, linked: { text: "linked", cls: "text-blue-500" }, hidden: { text: "hidden", cls: "text-muted-foreground" },
  conflict: { text: "conflict", cls: "text-red-600 font-semibold" }, unsupported: { text: "–", cls: "text-muted-foreground" },
};
const SHORT: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", cursor: "Cursor", opencode: "OpenCode", copilot: "Copilot" };
const PAGE = 100;
const RANK: Record<Status, number> = { native: 4, linked: 3, conflict: 2, hidden: 1, unsupported: 0 };
type Cell = Skill["harnesses"][string];
type Group = { key: string; name: string; description: string; scope: Skill["scope"]; items: Skill[]; kinds: Skill["source"]["kind"][]; cells: Record<string, { id: string; cell: Cell }>; lint: string[]; differs: boolean; problem: boolean; managed: boolean; loc: SkillLocation };
const filtersFor = (name: string): { id: LocFilter; label: string }[] => [{ id: "all", label: "All" }, { id: "freddy", label: `${name} library` }, { id: "shared", label: "Shared folder" }, { id: "agent", label: "Single agent" }, { id: "problems", label: "Problems" }];
const viaFor = (name: string): Record<"freddy" | "shared" | "own", { text: string; title: string }> => ({ freddy: { text: `via ${name}`, title: `Linked from ${name}'s library` }, shared: { text: "via shared", title: "Read from the shared agents folder" }, own: { text: "own copy", title: "Installed in this agent's own folder" } });
/** One group per (scope, name): cells are the union of every copy, best status wins. */
export function groupSkills(skills: Skill[], agentLabel: (id: string) => string = id => SHORT[id] ?? id, assistantName = "Master Chief"): Group[] {
  const map = new Map<string, Group>();
  for (const s of skills) {
    const key = `${s.scope}\u0000${s.name}`; let g = map.get(key);
    if (!g) { g = { key, name: s.name, description: s.description, scope: s.scope, items: [], kinds: [], cells: {}, lint: [], differs: false, problem: false, managed: false, loc: undefined as unknown as SkillLocation }; map.set(key, g); }
    g.items.push(s); if (!g.kinds.includes(s.source.kind)) g.kinds.push(s.source.kind);
    if (s.managed) { g.managed = true; g.description = s.description; }
    for (const l of s.lint) if (!g.lint.includes(l)) g.lint.push(l);
    for (const [h, c] of Object.entries(s.harnesses)) { if (c.status === "conflict") g.differs = true; if (c.enabled === false) g.problem = true; const cur = g.cells[h]; if (!cur || RANK[c.status] > RANK[cur.cell.status]) g.cells[h] = { id: s.id, cell: c }; }
  }
  const out = [...map.values()]; for (const g of out) { if (g.differs || g.lint.length) g.problem = true; g.loc = classifyLocation(g.items, agentLabel, assistantName); }
  return out.sort((a, b) => Number(b.managed) - Number(a.managed) || a.name.localeCompare(b.name));
}
const fail = (e: unknown) => String(e instanceof Error ? e.message : e);
export const validateSkillName = (n: string) => !n ? "" : n.length > 64 ? "Name must be 64 characters or fewer." : NAME_RE.test(n) ? "" : "Use lowercase letters, digits and hyphens; start and end with a letter or digit.";
const fmt = (n: number) => n.toLocaleString("en-US");
const Err = ({ error }: { error: string }) => error ? <p role="alert" className="text-sm text-destructive whitespace-pre-wrap">{error}</p> : null;
const ScopeRadio = ({ scope, setScope, hasProject }: { scope: string; setScope: (s: "global" | "project") => void; hasProject: boolean }) => <fieldset className="flex gap-4 text-sm"><legend className="sr-only">Scope</legend>
  <label className="flex items-center gap-1"><input type="radio" name="skill-scope" checked={scope === "global"} onChange={() => setScope("global")} />Global</label>
  <label className="flex items-center gap-1"><input type="radio" name="skill-scope" disabled={!hasProject} checked={scope === "project"} onChange={() => setScope("project")} />This project{!hasProject && " (select a project first)"}</label></fieldset>;

export function SkillsSettings({ native, projects, assistantName = "Master Chief" }: { native: boolean; projects: Project[]; assistantName?: string }) {
  const FILTERS = useMemo(() => filtersFor(assistantName), [assistantName]); const VIA = useMemo(() => viaFor(assistantName), [assistantName]);
  const [browsing, setBrowsing] = useState(false);
  const catalogClient = useCallback<CatalogClient>(req => desktopCatalog(projects, req), [projects]);
  const [projectId, setProjectId] = useState("");
  const [data, setData] = useState<SkillList | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [linkError, setLinkError] = useState("");
  const [mode, setMode] = useState<"create" | "install" | { edit: Skill } | null>(null);
  const project = projects.find(p => p.id === projectId)?.path ?? null;
  // The backend adds the Claude and Codex homes of every real account itself.
  const call = useCallback(<T,>(fields: Record<string, unknown>) => invoke<T>("skills", { request: { project, ...fields } }), [project]);
  const refresh = useCallback(async () => { try { setData(await call<SkillList>({ action: "list" })); } catch (e) { setError(fail(e)); } }, [call]);
  useEffect(() => { if (native) void refresh(); }, [native, refresh]);
  /** Runs a mutation, then re-lists. Failures stay visible verbatim. */
  const run = async (fields: Record<string, unknown>, after?: () => void) => {
    setBusy(true); setError("");
    try { const r = await call<unknown>(fields); if (fields.action === "relink") setData(r as SkillList); else await refresh(); after?.(); return r; } catch (e) { setError(fail(e)); } finally { setBusy(false); }
  };
  const agentLabel = useCallback((id: string) => SHORT[id] ?? data?.harnesses.find(h => h.id === id)?.label ?? id, [data]);
  const groups = useMemo(() => groupSkills((data?.skills ?? []).filter(s => s.source.kind !== "plugin"), agentLabel, assistantName), [data, agentLabel, assistantName]); // plugin skills live in Agent config → Plugins
  const [query, setQuery] = useState(""); const [filter, setFilter] = useState<LocFilter>("all"); const [agentFilter, setAgentFilter] = useState(""); const [limit, setLimit] = useState(PAGE); const [open, setOpen] = useState<Set<string>>(new Set());
  const shown = useMemo(() => { const q = query.trim().toLowerCase(); return groups.filter(g => matchesLocFilter(filter, g.loc, g.problem) && (!agentFilter || visibleToAgent(g.cells[agentFilter]?.cell.status)) && (!q || g.items.some(i => i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)))); }, [groups, query, filter, agentFilter]);
  const toggleOpen = (k: string) => setOpen(o => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const trashPath = data?.trashPath ?? `${(data?.storePath ?? "").replace(/\/skills\/?$/, "")}/trash/skills`;
  const locsOf = (s: Skill) => s.locations?.length ? s.locations : [s.path];
  const removeLinks = async (paths: string[]) => {
    setBusy(true); setLinkError(""); const fails: string[] = [];
    for (const p of paths) { try { await call({ action: "removeBrokenLink", path: p }); } catch (e) { fails.push(fail(e)); } }
    await refresh(); setLinkError(fails.join("\n")); setBusy(false);
  };
  const deleteItems = (name: string, items: Skill[]) => {
    const paths = items.flatMap(locsOf);
    if (!window.confirm(`Delete "${name}" from the agent folders?\n\n${paths.join("\n")}\n\nFolders are moved to ${assistantName}'s trash folder and can be restored from there: ${trashPath}`)) return;
    void (async () => {
      setBusy(true); setError("");
      try { for (const i of items) await call({ action: "deleteExternal", id: i.id, paths: locsOf(i) }); } catch (e) { setError(fail(e)); } finally { await refresh(); setBusy(false); }
    })();
  };
  const masterToggle = async (g: Group, on: boolean) => {
    const m = g.items.find(i => i.managed);
    if (m) { void run({ action: "setAllEnabled", id: m.id, enabled: on }); return; }
    if (on) return;
    if (!window.confirm(`To switch ${g.name} off for every agent, ${assistantName} first moves it into its library (the files are kept, the agent folders get links). Move to ${assistantName} and turn off?`)) return;
    setBusy(true); setError("");
    try { const moved = await call<Skill>({ action: "adopt", id: g.items[0].id }); await call({ action: "setAllEnabled", id: moved.id, enabled: false }); } catch (e) { setError(fail(e)); } finally { await refresh(); setBusy(false); }
  };
  const moveBlocked = (g: Group, s: Skill) => g.managed ? `"${g.name}" already exists in ${assistantName}'s library. Delete this copy or remove the library one first.`
    : g.differs ? "Copies of this skill in different folders differ. Delete the extra copies first, then move it." : s.folder && !NAME_RE.test(s.folder) ? "The folder name must be lowercase letters, digits and hyphens. Rename the folder first." : "";
  const Actions = ({ s, g }: { s: Skill; g: Group }) => { const ext = s.source.kind === "external"; const why = ext ? moveBlocked(g, s) : ""; return <span className="flex w-full justify-end gap-1">
    {(s.managed || ext) && <Button variant="outline" size="sm" className="h-6 px-2 text-xs" disabled={busy} onClick={() => setMode({ edit: s })}>Edit</Button>}
    {s.source.kind === "git" && <Button variant="outline" size="sm" className="h-6 px-2 text-xs" disabled={busy} onClick={() => void run({ action: "update", id: s.id })}>Update</Button>}
    {ext && <Button variant="outline" size="sm" className="h-6 px-2 text-xs" aria-label={`Move to ${assistantName}`} title={why || `Move into ${assistantName}'s library and link it into every agent`} disabled={busy || !!why} onClick={() => void run({ action: "adopt", id: s.id })}>Move to {assistantName}</Button>}
    {ext && <Button variant="outline" size="sm" className="h-6 px-2 text-destructive" aria-label="Delete from agent folders" title="Delete from agent folders" disabled={busy} onClick={() => deleteItems(s.name, [s])}><Trash2 size={13} /></Button>}
    {s.managed && <Button variant="outline" size="sm" className="h-6 px-2 text-destructive" aria-label={`Remove from ${assistantName}'s library`} title={`Remove from ${assistantName}'s library`} disabled={busy} onClick={() => { if (window.confirm(`Remove skill "${s.name}" from every agent?`)) void run({ action: "remove", id: s.id }); }}><Trash2 size={13} /></Button>}
  </span>; };
  const cols = (data?.harnesses ?? []).filter(h => h.supported !== false); const unsupported = (data?.harnesses ?? []).filter(h => h.supported === false);
  if (!native) return <><p>Skills need the Mac app.</p><SkillCatalog projects={projects} /></>;
  if (browsing) return <SkillCatalog projects={projects} client={catalogClient} initialProject={projectId} onBack={id => {
    setBrowsing(false);
    setData(null);
    setError("");
    if (id === projectId) void refresh();
    else setProjectId(id);
  }} />;
  return <section className="space-y-4">
    <p className="capture-help">{`Each skill lives in one of three places. ${assistantName} library skills are stored by ${assistantName} and linked into every agent. Shared folder skills sit in the shared agents folder, which every agent that supports it reads, so they are not installed separately per agent. "Claude only" style skills sit in a single agent's own folder until you move them into ${assistantName}'s library or delete them. Changes apply to new agent sessions.`}</p>
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">Project
        <select aria-label="Skills project" className="rounded-md border bg-background px-2 py-1" value={projectId} onChange={e => { setProjectId(e.target.value); setMode(null); }}>
          <option value="">Global only</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
      <Button disabled={busy || mode !== null} onClick={() => setBrowsing(true)}>Browse skills</Button>
      <Button variant="outline" disabled={busy} onClick={() => setMode("create")}>Create skill</Button>
      <Button variant="outline" disabled={busy} onClick={() => setMode("install")}>Install from GitHub</Button>
      <Button variant="outline" disabled={busy} onClick={() => void run({ action: "relink" })}>Relink</Button>
    </div>
    <Err error={error} />
    {data && <BrokenLinks links={data.brokenLinks ?? []} busy={busy} error={linkError} onRemove={paths => void removeLinks(paths)} />}
    {data && (() => { const others = data.brokenLinks ? data.errors.filter(e => !e.startsWith("broken_link:")) : data.errors; return others.length > 0 && <div role="alert" className="rounded-md border border-red-600 bg-red-600/10 p-3 text-sm text-red-600"><strong>Skill problems</strong><ul className="list-disc pl-5">{others.map((e, i) => <li key={i} className="whitespace-pre-wrap">{e}</li>)}</ul></div>; })()}
    {data && <Budget data={data} />}
    {mode === "create" && <CreateForm busy={busy} hasProject={!!project} onCancel={() => setMode(null)} onSubmit={f => void run({ action: "create", ...f }, () => setMode(null))} />}
    {mode === "install" && <InstallForm busy={busy} hasProject={!!project} call={call} onCancel={() => setMode(null)} onDone={() => { setMode(null); void refresh(); }} />}
    {typeof mode === "object" && mode && <EditPanel key={mode.edit.id} skill={mode.edit} call={call} onCancel={() => setMode(null)} onSaved={() => { setMode(null); void refresh(); }} />}
    {!data && !error && <p>Loading…</p>}
    {data && (groups.length === 0 ? <p className="capture-help">No skills yet. Create one or install one from GitHub.</p> : <>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Search skills" type="search" className="h-8 w-56" placeholder="Search name or description" value={query} onChange={e => { setQuery(e.target.value); setLimit(PAGE); }} />
        <select aria-label="Filter by agent" className="h-8 rounded-md border bg-background px-2 text-xs" value={agentFilter} onChange={e => { setAgentFilter(e.target.value); setLimit(PAGE); }}><option value="">Any agent</option>{cols.map(h => <option key={h.id} value={h.id}>{SHORT[h.id] ?? h.label}</option>)}</select>
        {FILTERS.map(f => <button key={f.id} type="button" aria-pressed={filter === f.id} className={`rounded-full border px-2.5 py-0.5 text-xs ${filter === f.id ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted"}`} onClick={() => { setFilter(f.id); setLimit(PAGE); }}>{f.label}</button>)}
        <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">Showing {fmt(shown.length)} of {fmt(groups.length)}</span>
      </div>
      <p className="text-xs text-muted-foreground">Plugin skills are managed in Agent config → Plugins.</p>
      <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead><tr className="text-left text-xs text-muted-foreground"><th className="sticky left-0 z-10 bg-background p-1">On</th><th className="sticky left-10 z-10 bg-background p-1">Skill</th>{cols.map(h => <th key={h.id} className="p-1 font-medium" title={h.label}>{SHORT[h.id] ?? h.label}</th>)}<th className="p-1" /><th className="p-1">Actions</th></tr></thead>
        <tbody>{shown.length === 0 && <tr><td colSpan={cols.length + 4} className="p-3 text-center text-muted-foreground">No skills match.</td></tr>}
          {shown.slice(0, limit).map(g => { const multi = g.items.length > 1; const isOpen = open.has(g.key); const lead = g.items.find(i => i.managed) ?? g.items[0]; const rowOn = lead.managed ? lead.enabled !== false : true; const managedItem = g.items.find(i => i.managed); const onlyExternal = g.items.every(i => i.source.kind === "external");
            return <Fragment key={g.key}><tr className="group/row border-t align-middle">
              <td className="sticky left-0 z-10 w-10 min-w-10 bg-background p-1"><Switch size="sm" aria-label={`Turn ${g.name} on/off for all agents`} checked={rowOn} disabled={busy} onCheckedChange={v => void masterToggle(g, v)} /></td>
              <td className="sticky left-10 z-10 w-full min-w-[200px] max-w-0 bg-background p-1" title={g.description}><span className="flex items-center gap-1.5"><strong className={`truncate${rowOn ? "" : " font-medium text-muted-foreground line-through decoration-muted-foreground/40"}`}>{g.name}</strong>
                {g.scope === "project" && <span className="shrink-0 rounded border px-1 text-xs">project</span>}
                <span className="shrink-0 whitespace-nowrap rounded border px-1 text-xs" data-testid="installed-in" title={[g.loc.detail, managedItem ? FREDDY_HOW(managedItem) : ""].filter(Boolean).join("\n")}>{g.loc.label}</span>
                {g.differs && <span className="shrink-0 rounded border border-red-600 bg-red-600/10 px-1 text-xs text-red-600" title="Copies of this skill in different folders differ">differs</span>}</span></td>
              {cols.map(h => { const c = g.cells[h.id]; const m = CELL[c?.cell.status ?? "unsupported"]; const via = c ? cellVia(g.loc, h.id, c.cell.status) : null; const rowOff = !rowOn; const off = c?.cell.enabled === false; const toggle = !rowOff && h.supportsToggle && c?.cell.enabled != null; const noToggle = !h.supportsToggle && !rowOff;
                return <td key={h.id} className={`whitespace-nowrap p-1 text-xs ${rowOff || (via && via !== "own") ? "text-muted-foreground" : m.cls} ${off || rowOff ? "opacity-50" : ""}`} title={rowOff ? "Turned off for all agents" : off ? `Disabled for ${h.label}` : via ? `${VIA[via].title}${c?.cell.path ? `\n${c.cell.path}` : ""}` : c?.cell.detail ?? c?.cell.path ?? ""} data-status={c?.cell.status ?? "unsupported"}>
                  <span className="flex items-center gap-1" title={noToggle ? NO_TOGGLE(h.label) : undefined}>{rowOff ? "off" : via ? VIA[via].text : m.text}{toggle && <Switch size="sm" aria-label={`${g.name} enabled for ${h.label}`} checked={c.cell.enabled === true} disabled={busy} onCheckedChange={v => void run({ action: "setEnabled", id: c.id, harness: h.id, enabled: v })} />}</span></td>; })}
              <td className="p-1">{g.lint.length > 0 && <span title={g.lint.join("\n")} aria-label={`Lint warnings: ${g.lint.join("; ")}`} className="text-amber-500"><TriangleAlert size={14} /></span>}</td>
              <td className="whitespace-nowrap p-1">{multi ? <span className="flex w-full justify-end gap-1"><Button variant="outline" size="sm" className="h-6 px-2 text-xs" aria-expanded={isOpen} aria-label={`${g.name} locations`} onClick={() => toggleOpen(g.key)}>{isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{g.items.length} locations</Button>
                {onlyExternal && <Button variant="outline" size="sm" className="h-6 px-2 text-destructive" aria-label="Delete all locations" title="Delete from agent folders" disabled={busy} onClick={() => deleteItems(g.name, g.items)}><Trash2 size={13} /></Button>}</span> : <Actions s={lead} g={g} />}</td></tr>
              {multi && isOpen && <tr className="bg-muted/30"><td colSpan={cols.length + 4} className="p-2"><p className="mb-1 text-xs text-muted-foreground">{g.description}</p><ul className="space-y-1" aria-label={`${g.name} locations`}>{g.items.map(i => <li key={i.id} className="flex items-center gap-2 text-xs"><span className="shrink-0 rounded border px-1">{classifyLocation([i], agentLabel, assistantName).label}</span><span className="min-w-0 flex-1 truncate font-mono" title={i.source.path}>{i.source.path}</span><Actions s={i} g={g} /></li>)}</ul></td></tr>}
            </Fragment>; })}</tbody></table></div>
      {shown.length > limit && <Button variant="outline" size="sm" onClick={() => setLimit(l => l + PAGE)}>Show more ({fmt(shown.length - limit)} remaining)</Button>}
      {unsupported.length > 0 && <p className="text-xs text-muted-foreground">{unsupported.map(h => h.label).join(" and ")} {unsupported.length > 1 ? "have" : "has"} no skills directory yet.</p>}
    </>)}
  </section>;
}

function BrokenLinks({ links, busy, error, onRemove }: { links: BrokenLink[]; busy: boolean; error: string; onRemove: (paths: string[]) => void }) {
  if (links.length === 0 && !error) return null;
  return <div role="group" aria-label="Broken links" className="space-y-2 rounded-md border border-red-600 bg-red-600/10 p-3 text-sm">
    <div className="flex items-center gap-2"><strong className="text-red-600">Broken links ({links.length})</strong>
      {links.length > 1 && <Button variant="outline" size="sm" className="ml-auto h-6 px-2 text-xs" disabled={busy} onClick={() => onRemove(links.map(l => l.path))}>Remove all</Button>}</div>
    {links.length > 0 && <ul className="space-y-1">{links.map(l => <li key={l.path} className="flex items-center gap-2 text-xs">
      <strong className="shrink-0">{l.name}</strong><span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={l.path}>{home(l.dir)}</span>
      <span className="shrink-0" title={`Points to: ${l.target}`}>points to a folder that no longer exists</span>
      <Button variant="outline" size="sm" className="h-6 shrink-0 px-2 text-xs" aria-label={`Remove link ${l.name} in ${home(l.dir)}`} disabled={busy} onClick={() => onRemove([l.path])}>Remove link</Button></li>)}</ul>}
    {error && <p role="alert" className="whitespace-pre-wrap text-xs text-red-600">{error}</p>}
  </div>;
}

function Budget({ data }: { data: SkillList }) {
  const caps = data.budget.caps as Record<string, number>;
  return <div className="space-y-1"><div className="flex flex-wrap gap-3 text-xs" aria-label="Skill listing budget">{data.harnesses.filter(h => h.supported !== false).map(h => {
    const used = data.budget.perHarness[h.id] ?? 0; const cap = caps[h.id];
    const cls = !cap ? "" : used > cap ? "text-red-600 font-semibold" : used > cap * 0.8 ? "text-amber-500" : "";
    return <span key={h.id} className={cls}>{h.label} listing ≈ {fmt(used)}{cap ? ` / ${fmt(cap)}` : ""} chars</span>;
  })}</div><p className="text-xs text-muted-foreground">Claude Code lists only name and description, about 1% of context; beyond that it drops descriptions, least-used first. Codex caps at 2%. Switch skills to name-only or off per harness to stay under.</p></div>;
}

function CreateForm({ busy, hasProject, onSubmit, onCancel }: { busy: boolean; hasProject: boolean; onSubmit: (f: { name: string; description: string; body: string; scope: string }) => void; onCancel: () => void }) {
  const [name, setName] = useState(""); const [description, setDescription] = useState(""); const [body, setBody] = useState(TEMPLATE); const [scope, setScope] = useState<"global" | "project">("global"); const [touched, setTouched] = useState(false);
  const nameErr = validateSkillName(name);
  return <form className="grid gap-3 rounded-md border p-3" aria-label="Create skill" onSubmit={e => { e.preventDefault(); setTouched(true); if (!name || nameErr) return; onSubmit({ name, description, body, scope }); }}>
    <label className="grid gap-1 text-sm">Name<Input aria-label="Skill name" value={name} onChange={e => setName(e.target.value)} onBlur={() => setTouched(true)} /></label>
    {(nameErr || (touched && !name)) && <p role="alert" className="text-sm text-destructive">{nameErr || "Name is required."}</p>}
    <label className="grid gap-1 text-sm">Description<Textarea aria-label="Skill description" rows={2} value={description} onChange={e => setDescription(e.target.value)} /></label>
    <p className={`text-xs ${description.length > 1536 ? "text-amber-500" : "text-muted-foreground"}`}>{description.length} / 1536 characters{description.length > 1536 && " (too long, agents may truncate the listing)"}</p>
    <label className="grid gap-1 text-sm">Instructions<Textarea aria-label="Skill body" className="font-mono" rows={8} value={body} onChange={e => setBody(e.target.value)} /></label>
    <ScopeRadio scope={scope} setScope={setScope} hasProject={hasProject} />
    <div className="flex gap-2"><Button disabled={busy}>Create</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
  </form>;
}

function InstallForm({ busy, hasProject, call, onCancel, onDone }: { busy: boolean; hasProject: boolean; call: <T,>(f: Record<string, unknown>) => Promise<T>; onCancel: () => void; onDone: () => void }) {
  const [source, setSource] = useState(""); const [scope, setScope] = useState<"global" | "project">("global");
  const [candidates, setCandidates] = useState<Candidate[] | null>(null); const [err, setErr] = useState(""); const [working, setWorking] = useState(false); const [replace, setReplace] = useState<string | null>(null);
  const install = async (extra: Record<string, unknown> = {}) => {
    setWorking(true); setErr("");
    try {
      const r = await call<Skill | { candidates: Candidate[] }>({ action: "install", source: source.trim(), scope, ...extra });
      if ("candidates" in r) { setCandidates(r.candidates); setReplace(null); } else onDone();
    } catch (e) { const m = fail(e); setErr(m); setReplace(m.includes("skill_exists") ? (typeof extra.skill === "string" ? extra.skill : "") : null); } finally { setWorking(false); }
  };
  const off = busy || working;
  return <div className="grid gap-3 rounded-md border p-3">
    <form className="grid gap-3" aria-label="Install skill" onSubmit={e => { e.preventDefault(); if (source.trim()) void install(); }}>
      <label className="grid gap-1 text-sm">Source<Input aria-label="Skill source" className="font-mono" placeholder="owner/repo or owner/repo/path/to/skill or git URL" value={source} onChange={e => { setSource(e.target.value); setCandidates(null); }} /></label>
      <ScopeRadio scope={scope} setScope={setScope} hasProject={hasProject} />
      <div className="flex gap-2"><Button disabled={off || !source.trim()}>Install</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
    </form>
    {candidates && <ul className="space-y-1" aria-label="Skills found in source">{candidates.map(c => <li key={c.subdir || c.name} className="flex items-center gap-2 text-sm"><span className="flex-1"><strong>{c.name}</strong> <span className="text-muted-foreground">{c.description}</span></span><Button size="sm" variant="outline" disabled={off} onClick={() => void install({ skill: c.subdir || c.name })}>Install</Button></li>)}</ul>}
    <Err error={err} />
    {replace !== null && <div><Button variant="outline" size="sm" disabled={off} onClick={() => void install({ replace: true, ...(replace ? { skill: replace } : {}) })}>Replace existing skill</Button></div>}
  </div>;
}

function EditPanel({ skill, call, onCancel, onSaved }: { skill: Skill; call: <T,>(f: Record<string, unknown>) => Promise<T>; onCancel: () => void; onSaved: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null); const [description, setDescription] = useState(skill.description); const [body, setBody] = useState("");
  const [err, setErr] = useState(""); const [busy, setBusy] = useState(false);
  useEffect(() => { let live = true; call<Detail>({ action: "read", id: skill.id }).then(d => { if (!live) return; setDetail(d); setBody(d.body); if (typeof d.frontmatter.description === "string") setDescription(d.frontmatter.description); }).catch(e => { if (live) setErr(fail(e)); }); return () => { live = false; }; }, [skill.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return <form className="grid gap-3 rounded-md border p-3" aria-label={`Edit ${skill.name}`} onSubmit={async e => { e.preventDefault(); setBusy(true); setErr(""); try { await call({ action: "save", id: skill.id, description, body }); onSaved(); } catch (x) { setErr(fail(x)); } finally { setBusy(false); } }}>
    <strong>{skill.name}</strong>
    <Err error={err} />
    {!detail && !err && <p>Loading…</p>}
    {detail && <>
      <label className="grid gap-1 text-sm">Description<Textarea aria-label="Edit description" rows={2} value={description} onChange={e => setDescription(e.target.value)} /></label>
      <p className={`text-xs ${description.length > 1536 ? "text-amber-500" : "text-muted-foreground"}`}>{description.length} / 1536 characters</p>
      <label className="grid gap-1 text-sm">Instructions<Textarea aria-label="Edit body" className="font-mono" rows={12} value={body} onChange={e => setBody(e.target.value)} /></label>
      {detail.files.length > 0 && <div className="text-xs"><span className="text-muted-foreground">Files</span><ul className="font-mono">{detail.files.map(f => <li key={f}>{f}</li>)}</ul></div>}
    </>}
    <div className="flex gap-2"><Button disabled={busy || !detail}>Save</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
  </form>;
}
