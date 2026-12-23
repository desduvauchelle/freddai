import { useState } from "react";
import { BookOpen, Boxes, Bug, CodeXml, CreditCard, FileText, Layers, PenTool, Search } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";

// Reviewed against the vendor guides linked in docs/spec.md. Never fetch a registry or run packages.
export const catalog = [
  { name: "deepwiki", title: "DeepWiki", icon: CodeXml, detail: "Explore public GitHub repositories and ask about code.", url: "https://mcp.deepwiki.com/mcp", public: true },
  { name: "microsoft-learn", title: "Microsoft Learn", icon: BookOpen, detail: "Search Microsoft docs and Azure code samples.", url: "https://learn.microsoft.com/api/mcp", public: true },
  { name: "openai-docs", title: "OpenAI Docs", icon: Boxes, detail: "Look up API references and developer guides.", url: "https://developers.openai.com/mcp", public: true },
  { name: "notion", title: "Notion", icon: FileText, detail: "Find and edit workspace pages and databases.", url: "https://mcp.notion.com/mcp", public: false },
  { name: "linear", title: "Linear", icon: Layers, detail: "Track projects and update issues.", url: "https://mcp.linear.app/mcp", public: false },
  { name: "figma", title: "Figma", icon: PenTool, detail: "Inspect designs. Usage varies by plan and seat.", url: "https://mcp.figma.com/mcp", public: false },
  { name: "sentry", title: "Sentry", icon: Bug, detail: "Investigate errors and performance issues.", url: "https://mcp.sentry.dev/mcp", public: false },
  { name: "stripe", title: "Stripe", icon: CreditCard, detail: "Work with customers, payments and invoices.", url: "https://mcp.stripe.com/", public: false },
];
export type CatalogEntry = typeof catalog[number];
type Existing = { name: string; url: string; enabled: boolean | null; scope: string };
function endpoint(raw: string) {
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.href.replace(/\/+$/, "");
  } catch { return ""; } // Local commands have no endpoint.
}
export function entryForUrl(url: string) {
  const target = endpoint(url);
  return target ? catalog.find(entry => endpoint(entry.url) === target) : undefined;
}

export function McpCatalog({ servers = [], busy, onConnect, onAccounts }: {
  servers?: Existing[];
  busy?: boolean;
  onConnect?: (entry: CatalogEntry) => void;
  onAccounts?: () => void;
}) {
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().trim().split(/\s+/);
  const matches = (text: string) => words.every(word => text.toLowerCase().includes(word));
  const endpoints = servers.map(server => ({ server, entry: entryForUrl(server.url) }));
  const results = catalog.filter(e => matches([e.title, e.detail, e.url, e.public ? "public no sign-in" : "oauth sign-in login"].join(" ")));
  const services = ["Gmail", "Google Calendar", "Google Drive", "Google Meet", "Slack", "GitHub"]
    .filter(title => matches(title + " Composio provider API key sign-in"));
  return <section aria-label="MCP catalog" className="min-w-0 space-y-3">
    <h3 className="font-medium">Browse integrations</h3>
    {!onConnect && <p className="text-sm text-muted-foreground">To connect, open Settings → MCP connections on your Mac and choose an agent profile.</p>}
    <div className="relative">
      <Search aria-hidden className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input className="pl-9" type="search" aria-label="Search integrations" placeholder="Search by name or task" value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    {results.length > 0 && <ul className="divide-y rounded-md border">
      {results.map(entry => {
        const existing = endpoints.find(item => item.entry === entry)?.server;
        const collision = servers.some(s => s.name.toLowerCase() === entry.name);
        return <li key={entry.name} className="flex flex-wrap items-center gap-3 p-3">
          <entry.icon aria-hidden className="size-5 text-muted-foreground" />
          <div className="min-w-40 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <strong className="text-sm font-medium">{entry.title}</strong>
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{entry.public ? "No sign-in" : "Sign in with " + entry.title}</span>
            </div>
            <p className="text-sm text-muted-foreground">{entry.detail}</p>
            <p className="break-all font-mono text-xs text-muted-foreground">{entry.url}</p>
          </div>
          {onConnect && (existing || collision
            ? <span className="text-xs font-medium">{existing ? (existing.enabled === false ? "Disabled" : "Added") + " · " + existing.scope : "Name in use"}</span>
            : <Button size="sm" variant="outline" disabled={busy} aria-label={`Connect ${entry.title}`} onClick={() => onConnect(entry)}>Connect</Button>)}
        </li>;
      })}
    </ul>}
    {services.length > 0 && <div className="space-y-1 rounded-md border p-3 text-sm">
      <h4 className="font-medium">Freddai connected services</h4>
      <p>{services.join(" · ")}</p>
      <p className="text-muted-foreground">Shared across profiles through Composio. Requires a Composio API key and service sign-in.</p>
      {onAccounts ? <Button size="sm" variant="outline" onClick={onAccounts}>Open connected accounts</Button>
        : <p>Manage in Settings → Connected accounts on Mac.</p>}
    </div>}
    {!results.length && !services.length && <div role="status" className="text-sm">No integrations found. <Button size="sm" variant="ghost" onClick={() => setQuery("")}>Clear search</Button></div>}
  </section>;
}
