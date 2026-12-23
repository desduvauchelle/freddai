import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CodeXml, FileText, PenTool, PencilLine, Search } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import catalog from "./catalog.json";

export type CatalogRequest = { action: "list"; project: string } | { action: "install"; project: string; source: string };
export type CatalogClient = (request: CatalogRequest) => Promise<string[]>;
type Project = { id: string; name: string; kind?: string | null };
const icons: Record<string, typeof PenTool> = { Design: PenTool, Development: CodeXml, Documents: FileText, Writing: PencilLine };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function SkillCatalog({ projects, client, initialProject = "", onBack }: {
  projects: Project[];
  client?: CatalogClient;
  initialProject?: string;
  onBack?: (project: string) => void;
}) {
  const [project, setProject] = useState(initialProject);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState("");
  const [inventory, setInventory] = useState<{ project: string; sources: string[] }>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) alert.current?.scrollIntoView?.({ block: "nearest" }); }, [error]);
  const [notice, setNotice] = useState("");
  const options = projects.filter(p => !p.kind);
  const available = !project || options.some(p => p.id === project);
  const installed = inventory?.project === project && available && client ? inventory.sources : undefined;

  useEffect(() => {
    if (!client || !available) return;
    let active = true;
    client({ action: "list", project }).then(sources => {
      if (active) setInventory({ project, sources });
    }).catch(e => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [client, project, retry, available]);

  async function install(source: string, title: string) {
    if (!client || pending || !installed || installed.includes(source)) return;
    setPending(source);
    setError("");
    setNotice("");
    try {
      const sources = await client({ action: "install", project, source });
      if (!sources.includes(source)) throw new Error("Install could not be verified. Refresh installed skills.");
      setInventory({ project, sources });
      setNotice(title + " installed. Available in new agent sessions.");
    } catch (e) {
      setError(title + " · " + message(e));
      setInventory(undefined);
    } finally {
      setPending("");
    }
  }

  const words = query.trim().toLowerCase().split(/\s+/);
  const results = catalog.filter(entry => {
    const text = Object.values(entry).join(" ").toLowerCase() + (installed?.includes(entry.source) ? " installed" : "");
    return words.every(word => text.includes(word));
  });
  return <div><section aria-label="Skills catalog" className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Browse skills</h3>
      {onBack && <Button variant="ghost" size="sm" disabled={!!pending} onClick={() => onBack(project)}><ArrowLeft />My skills</Button>}
    </div>
    <p className="text-sm text-muted-foreground">Review the linked instructions and scripts before installing. Git is required on your Mac. Install any extra tools separately.</p>
    {client ? <label className="flex flex-wrap items-center gap-2 text-sm">Install for
      <select className="min-w-0 max-w-full rounded-md border bg-background px-2 py-1.5" value={project} disabled={!!pending} onChange={e => {
        setProject(e.target.value); setInventory(undefined); setError(""); setNotice("");
      }}>
        <option value="">Global · all projects</option>
        {!available && <option value={project} disabled>Project unavailable</option>}
        {options.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label> : <p role="status" className="text-sm">Connect to your Mac to check and install skills.</p>}
    <div className="relative">
      <Search aria-hidden className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input className="pl-9" type="search" aria-label="Search catalog" placeholder="Search by name, task or publisher" value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    {error && <div ref={alert} role="alert" className="break-words text-sm text-destructive">{error} <Button size="sm" variant="outline" onClick={() => { setError(""); setRetry(n => n + 1); }}>Refresh installed skills</Button></div>}
    {client && !error && (!installed || notice) && <div role="status" className="text-sm text-muted-foreground">
      {!available ? "Choose another project." : !installed ? "Checking installed skills…" : notice}
    </div>}
    {results.length ? <ul className="divide-y rounded-md border">
      {results.map(entry => {
        const Icon = icons[entry.category];
        const [owner, repo, ...path] = entry.source.split("/");
        const url = `https://github.com/${owner}/${repo}/tree/main/${path.join("/")}`;
        return <li key={entry.source} className="flex flex-wrap items-center gap-3 p-3 max-sm:items-start">
          <Icon aria-hidden className="size-5 text-muted-foreground max-sm:hidden" />
          <div className="min-w-40 flex-1 space-y-1 max-sm:basis-full">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <strong className="text-sm font-medium">{entry.title}</strong>
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{entry.requires}</span>
            </div>
            <p className="text-sm text-muted-foreground">{entry.description}</p>
            <p className="break-all font-mono text-xs text-muted-foreground">{entry.publisher} · <a className="underline underline-offset-2" href={url} target="_blank" rel="noreferrer" onClick={event => {
              if (!isTauri()) return;
              event.preventDefault();
              void openUrl(url).catch(e => setError("Could not open GitHub: " + message(e)));
            }}>{entry.source}</a></p>
          </div>
          {client && (installed?.includes(entry.source)
            ? <span className="text-xs font-medium">Installed · {project ? "project" : "global"}</span>
            : <Button size="sm" variant="outline" className="max-sm:min-h-10 max-sm:w-full" disabled={!installed || !!pending} aria-label={`Install ${entry.title}`} onClick={() => void install(entry.source, entry.title)}>{pending === entry.source ? "Installing…" : "Install"}</Button>)}
        </li>;
      })}
    </ul> : <div role="status" className="text-sm">No skills found. <Button size="sm" variant="ghost" onClick={() => setQuery("")}>Clear search</Button></div>}
  </section></div>;
}

export function CompanionSkills({ projects, client }: { projects: Project[]; client?: CatalogClient }) {
  const [open, setOpen] = useState(false);
  return <details className="companion-settings-group" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Skills<span>Browse and install agent skills</span></summary>
    {open && <div><SkillCatalog projects={projects} client={client} /></div>}
  </details>;
}
