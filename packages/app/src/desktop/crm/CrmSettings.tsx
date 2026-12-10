import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { Badge } from "@freddai/ui/components/badge";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { Input } from "@freddai/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@freddai/ui/components/select";
import { Skeleton } from "@freddai/ui/components/skeleton";
import { Switch } from "@freddai/ui/components/switch";
import { errorText } from "../../google";
import { crmApi } from "./crm-api";
import { ContactForm } from "./ContactForm";
import { ContactSheet } from "./ContactSheet";
import { formatAgo, formatDue } from "./format";
import { fullName, kindIcon } from "./shared";
import type { ContactListItem } from "./types";

export function CrmSettings() {
  const native = isTauri();
  const [items, setItems] = useState<ContactListItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [source, setSource] = useState("all");
  const [followUp, setFollowUp] = useState(false);
  const [archived, setArchived] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [tick, setTick] = useState(0);
  const request = useRef(0);
  const refresh = useCallback(() => setTick(t => t + 1), []);

  useEffect(() => { const t = setTimeout(() => setDebounced(query.trim()), 200); return () => clearTimeout(t); }, [query]);

  useEffect(() => {
    if (!native) return;
    const id = ++request.current;
    crmApi.listContacts({ ...(debounced ? { query: debounced } : {}), includeArchived: archived })
      .then(next => { if (id === request.current) { setItems(next); setError(""); } })
      .catch(e => { if (id === request.current) setError(`Cannot load contacts: ${errorText(e)}`); })
      .finally(() => { if (id === request.current) setLoaded(true); });
  }, [native, debounced, archived, tick]);

  const sources = useMemo(() => [...new Set([...items.map(i => i.contact.source).filter((s): s is string => !!s), ...(source !== "all" ? [source] : [])])].sort(), [items, source]);
  const rows = useMemo(() => items.filter(i => (source === "all" || i.contact.source === source) && (!followUp || i.openTaskCount > 0)), [items, source, followUp]);

  if (!native) return <section aria-labelledby="crm-heading" className="space-y-2">
    <h2 id="crm-heading" className="sr-only">Contacts</h2>
    <p className="text-sm text-muted-foreground">Contacts live in the Freddai desktop app. Open this screen there to see and manage them.</p>
  </section>;

  return <section aria-labelledby="crm-heading" className="space-y-4">
    <h2 id="crm-heading" className="sr-only">Contacts</h2>
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-56 flex-1">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input aria-label="Search contacts" className="pl-8" placeholder="Search by name, email or company" value={query} onChange={e => setQuery(e.target.value)} />
      </div>
      <Select value={source} onValueChange={setSource}>
        <SelectTrigger aria-label="Filter by source" className="w-40"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All sources</SelectItem>
          {sources.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
        </SelectContent>
      </Select>
      <label className="flex items-center gap-2 text-sm"><Switch checked={followUp} onCheckedChange={setFollowUp} aria-label="Needs follow-up" />Needs follow-up</label>
      <label className="flex items-center gap-2 text-sm"><Switch checked={archived} onCheckedChange={setArchived} aria-label="Archived" />Archived</label>
      <Button onClick={() => setCreating(true)}><Plus />New contact</Button>
    </div>

    {error && <p role="alert" className="inline-error">{error}</p>}

    <div className="overflow-hidden rounded-lg border">
      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_72px] gap-3 border-b bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground">
        <span>Contact</span><span>Next step</span><span>Last touch</span><span>Owner</span>
      </div>
      {!loaded && <div aria-busy="true" aria-label="Loading contacts" className="space-y-3 px-4 py-4">{[0, 1, 2].map(i => <Skeleton key={i} className="h-10 w-full" />)}</div>}
      {loaded && rows.length === 0 && !error && <p className="px-4 py-10 text-center text-sm text-muted-foreground">
        {items.length === 0 && !debounced && !archived ? "No contacts yet. Add one, or ask an agent to." : "No contacts match your search."}
      </p>}
      <ul>{rows.map(i => <ContactRow key={i.contact.id} item={i} onOpen={() => setOpenId(i.contact.id)} />)}</ul>
    </div>
    {loaded && <p className="text-xs text-muted-foreground">{rows.length} {rows.length === 1 ? "contact" : "contacts"}</p>}

    <Dialog open={creating} onOpenChange={setCreating}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader><DialogTitle>New contact</DialogTitle><DialogDescription>Add a person to your CRM.</DialogDescription></DialogHeader>
        <ContactForm submitLabel="Create contact" onCancel={() => setCreating(false)} onSubmit={async input => {
          const saved = await crmApi.saveContact(input);
          setCreating(false); refresh(); setOpenId(saved.id);
        }} />
      </DialogContent>
    </Dialog>

    {openId && <ContactSheet key={openId} contactId={openId} onChanged={refresh} onClose={() => setOpenId(null)} />}
  </section>;
}

function ContactRow({ item, onOpen }: { item: ContactListItem; onOpen: () => void }) {
  const { contact: c, nextTask: next, lastActivity: last } = item;
  const due = next ? formatDue(next.dueAt) : null;
  const Icon = last ? kindIcon[last.kind] : null;
  return <li className="border-b last:border-b-0">
    <button type="button" onClick={onOpen} className="grid w-full grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_72px] items-center gap-3 px-4 py-3 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none">
      <span className="min-w-0">
        <span className="block truncate text-sm font-semibold">{fullName(c)}</span>
        <span className="block truncate text-xs text-muted-foreground">{[c.email, c.company].filter(Boolean).join(" · ")}</span>
        <span className="mt-1 flex flex-wrap gap-1">
          {c.archivedAt != null && <Badge variant="outline">Archived</Badge>}
          {c.doNotContact && <Badge variant="destructive">Do not contact</Badge>}
          {!c.doNotContact && c.tags.map(t => <Badge key={t} variant="secondary">{t}</Badge>)}
        </span>
      </span>
      <span className="min-w-0 text-sm">
        {next && due ? <>
          <span className="flex items-center gap-1.5"><span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${due.overdue ? "bg-destructive" : due.today ? "bg-amber-500" : "bg-primary"}`} /><span className={due.overdue ? "text-destructive" : ""}>{due.label}</span></span>
          <span className="block truncate text-xs text-muted-foreground">{next.title}</span>
        </> : <span className="text-muted-foreground">—</span>}
      </span>
      <span className="flex items-center gap-1.5 text-sm text-muted-foreground">{last ? <>{Icon && <Icon aria-hidden="true" className="size-3.5 shrink-0" />}{formatAgo(last.at)}</> : "—"}</span>
      <span className="truncate text-sm text-muted-foreground">{c.owner ?? "—"}</span>
    </button>
  </li>;
}
