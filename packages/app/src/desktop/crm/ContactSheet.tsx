import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Building2, Calendar, CheckCircle2, CheckSquare, ChevronDown, ChevronRight, ExternalLink, FileText, Loader2, Mail, Paperclip, Pencil, Phone, Star, Trash2, Video } from "lucide-react";
import { Badge } from "@freddai/ui/components/badge";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@freddai/ui/components/sheet";
import { Skeleton } from "@freddai/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@freddai/ui/components/tabs";
import { Textarea } from "@freddai/ui/components/textarea";
import { errorText } from "../../google";
import { crmApi } from "./crm-api";
import { ContactForm } from "./ContactForm";
import { dayOffset, daysFromToday, formatDate, formatDue, fromDatetimeLocal, toDatetimeLocal } from "./format";
import { fullName, kindIcon, openTasks } from "./shared";
import type { Activity, Contact, ContactHistory, GcalMeeting, GmailEmail, GmailMessage, HistoryEntry } from "./types";

type Composer = "note" | "email" | "call" | "meeting" | "task";
type Filter = "all" | "emails" | "meetings" | "notes" | "tasks" | "calls";
type Mutated = () => Promise<void>;

const composerTabs: { id: Composer; label: string; icon: typeof FileText; prompt: string; save: string }[] = [
  { id: "note", label: "Note", icon: FileText, prompt: "Take a note…", save: "Save note" },
  { id: "email", label: "Email", icon: Mail, prompt: "Log an email…", save: "Log email" },
  { id: "call", label: "Call", icon: Phone, prompt: "Log a call…", save: "Save call" },
  { id: "meeting", label: "Meeting", icon: Calendar, prompt: "Log a meeting…", save: "Save meeting" },
  { id: "task", label: "Task", icon: CheckSquare, prompt: "Add a to-do…", save: "Save to-do" },
];

const filterOf = (e: HistoryEntry): Exclude<Filter, "all"> =>
  e.kind === "email" || e.kind === "gmail" ? "emails" : e.kind === "meeting" || e.kind === "gcal" ? "meetings" : e.kind === "note" ? "notes" : e.kind === "task" ? "tasks" : "calls";

/** Merge local activity rows with Google emails and meetings. Open tasks live in the To-do list, not the timeline. */
export function mergeHistory(activities: Activity[], google: ContactHistory | null): HistoryEntry[] {
  const local: HistoryEntry[] = activities.filter(a => a.kind !== "task" || a.completedAt != null)
    .map(a => ({ kind: a.kind, id: a.id, at: a.kind === "task" ? a.completedAt ?? a.at : a.at, activity: a }));
  const emails: HistoryEntry[] = (google?.emails ?? []).map(email => ({ kind: "gmail", id: `gmail:${email.account}:${email.id}`, at: email.date, email }));
  const meetings: HistoryEntry[] = (google?.meetings ?? []).map(meeting => ({ kind: "gcal", id: `gcal:${meeting.account}:${meeting.id}`, at: meeting.start, meeting }));
  return [...local, ...emails, ...meetings].sort((a, b) => b.at - a.at);
}

export function ContactSheet({ contactId, onClose, onChanged }: { contactId: string; onClose: () => void; onChanged: () => void }) {
  const [view, setView] = useState<"activity" | "details">("activity");
  const [detail, setDetail] = useState<{ contact: Contact; activities: Activity[] } | null>(null);
  const [localError, setLocalError] = useState("");
  const [google, setGoogle] = useState<ContactHistory | null>(null);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleError, setGoogleError] = useState("");
  const [monthsBack, setMonthsBack] = useState<number | undefined>(undefined);

  const loadLocal = useCallback(async () => {
    try { setDetail(await crmApi.getContact({ id: contactId })); setLocalError(""); }
    catch (e) { setLocalError(`Cannot load contact: ${errorText(e)}`); }
  }, [contactId]);
  useEffect(() => { void loadLocal(); }, [loadLocal]);

  /** Reload the sheet, and the list behind it. Throws nothing: callers surface their own errors before calling this. */
  const mutated = useCallback<Mutated>(async () => { onChanged(); await loadLocal(); }, [onChanged, loadLocal]);

  const email = detail?.contact.email ?? null;
  useEffect(() => {
    setGoogle(null); setGoogleError("");
    if (!email) return;
    let live = true;
    setGoogleLoading(true);
    crmApi.contactHistory({ email, ...(monthsBack ? { monthsBack } : {}) })
      .then(h => { if (live) setGoogle(h); })
      .catch(e => { if (live) setGoogleError(`Could not load emails and meetings: ${errorText(e)}`); })
      .finally(() => { if (live) setGoogleLoading(false); });
    return () => { live = false; };
  }, [email, monthsBack]);

  const contact = detail?.contact ?? null;
  const lastTouch = detail ? Math.max(0, ...detail.activities.filter(a => a.kind !== "task").map(a => a.at)) : 0;
  const quiet = lastTouch ? -daysFromToday(lastTouch) : 0;

  return <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-[1100px]">
      <header className="border-b px-6 pb-4 pt-5">
        <div className="flex items-start justify-between gap-4 pr-8">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle className="text-2xl font-semibold">{contact ? fullName(contact) : "Contact"}</SheetTitle>
              {contact?.doNotContact && <Badge variant="destructive">Do not contact</Badge>}
              {contact?.archivedAt != null && <Badge variant="outline">Archived</Badge>}
            </div>
            <SheetDescription className="mt-1 text-sm text-muted-foreground">{contact ? ([contact.jobTitle, contact.company].filter(Boolean).join(" · ") || "No role or company yet") : "Loading contact"}</SheetDescription>
          </div>
          {quiet > 21 && <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">Quiet for {quiet} days</span>}
        </div>
        <div className="mt-3 flex gap-2 lg:hidden" role="group" aria-label="Section">
          {(["activity", "details"] as const).map(v => <Button key={v} size="sm" variant={view === v ? "default" : "outline"} aria-pressed={view === v} onClick={() => setView(v)}>{v === "activity" ? "Activity" : "Details"}</Button>)}
        </div>
      </header>
      {localError && <p role="alert" className="inline-error m-5">{localError}</p>}
      {!detail && !localError && <div aria-busy="true" aria-label="Loading contact" className="space-y-3 p-6"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>}
      {detail && contact && <div className="grid min-h-0 flex-1 lg:grid-cols-[320px_minmax(0,1fr)]">
        <ScrollArea className={`min-h-0 border-r bg-background ${view === "details" ? "" : "hidden lg:block"}`}>
          <Details contact={contact} onMutated={mutated} onDeleted={() => { onChanged(); onClose(); }} />
        </ScrollArea>
        <ScrollArea className={`min-h-0 bg-muted/40 ${view === "activity" ? "" : "hidden lg:block"}`}>
          <ActivityPane
            contact={contact} activities={detail.activities} google={google} googleLoading={googleLoading} googleError={googleError}
            onMutated={mutated} onLoadOlder={() => setMonthsBack(m => (m ?? 12) + 12)}
          />
        </ScrollArea>
      </div>}
    </SheetContent>
  </Sheet>;
}

function Collapsible({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  const Chevron = open ? ChevronDown : ChevronRight;
  return <section className="space-y-3">
    <div className="flex items-center justify-between gap-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className="flex flex-1 items-center gap-1.5 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Chevron aria-hidden="true" className="size-4 text-muted-foreground" />{title}
      </button>
      {action}
    </div>
    {open && children}
  </section>;
}

const Add = ({ label, onClick }: { label: string; onClick: () => void }) => <button type="button" onClick={onClick} className="text-left text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">{label}</button>;
const Row = ({ label, children }: { label: string; children: ReactNode }) => <div className="grid grid-cols-[84px_1fr] gap-2 text-sm"><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 break-words">{children}</dd></div>;

/** Two-step confirm: the first click arms it for 4 s, the second runs `onConfirm`. Failures show inline. */
function ConfirmButton({ label, armedLabel = "Delete?", onConfirm, icon, size = "sm", variant = "outline" }: {
  label: string; armedLabel?: string; onConfirm: () => Promise<void>; icon?: ReactNode; size?: "sm" | "icon-sm"; variant?: "outline" | "ghost";
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const click = async () => {
    if (!armed) { setArmed(true); setError(""); clearTimeout(timer.current); timer.current = setTimeout(() => setArmed(false), 4000); return; }
    clearTimeout(timer.current); setBusy(true);
    try { await onConfirm(); } catch (e) { setError(`${label} failed: ${errorText(e)}`); setArmed(false); setBusy(false); }
  };
  return <span className="inline-flex flex-col items-end gap-1">
    <Button type="button" size={size as "sm"} variant={variant} disabled={busy} aria-label={armed ? `Confirm: ${label}` : label} title={armed ? undefined : label} onClick={() => void click()}>
      {armed ? armedLabel : icon ?? label}
    </Button>
    {error && <span role="alert" className="inline-error text-xs">{error}</span>}
  </span>;
}

function Details({ contact: c, onMutated, onDeleted }: { contact: Contact; onMutated: Mutated; onDeleted: () => void }) {
  const [editing, setEditing] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const edit = () => setEditing(true);
  const archived = c.archivedAt != null;
  return <div className="space-y-6 p-5">
    <Collapsible title="Summary" action={!editing && <Button type="button" variant="ghost" size="icon-sm" aria-label="Edit contact" title="Edit contact" onClick={edit}><Pencil /></Button>}>
      {editing ? <ContactForm contact={c} submitLabel="Save changes" onCancel={() => setEditing(false)} onSubmit={async input => { await crmApi.saveContact(input); await onMutated(); setEditing(false); }} /> : <dl className="space-y-2">
        <Row label="Email">{c.email ? <a className="text-primary hover:underline" href={`mailto:${c.email}`}>{c.email}</a> : <Add label="Add email" onClick={edit} />}</Row>
        <Row label="Phone">{c.phone ? <a className="hover:underline" href={`tel:${c.phone}`}>{c.phone}</a> : <Add label="Add phone" onClick={edit} />}</Row>
        <Row label="Job title">{c.jobTitle ?? <Add label="Add job title" onClick={edit} />}</Row>
        <Row label="Company">{c.company ?? <Add label="Add company" onClick={edit} />}</Row>
        <Row label="LinkedIn">{c.linkedin ? <a className="inline-flex items-center gap-1 text-primary hover:underline" href={c.linkedin} target="_blank" rel="noreferrer">Profile<ExternalLink aria-hidden="true" className="size-3" /></a> : <Add label="Add LinkedIn" onClick={edit} />}</Row>
        <Row label="Location">{c.location ?? <Add label="Add location" onClick={edit} />}</Row>
        <Row label="Owner">{c.owner ?? <Add label="Add owner" onClick={edit} />}</Row>
        <Row label="Labels">{c.tags.length ? <span className="flex flex-wrap gap-1">{c.tags.map(t => <Badge key={t} variant="secondary">{t}</Badge>)}</span> : <Add label="Add label" onClick={edit} />}</Row>
        <Row label="Source">{c.source ?? <Add label="Add source" onClick={edit} />}</Row>
        <Row label="Added">{formatDate(c.createdAt, true)}</Row>
        <Row label="Note">{c.notes ? <span className="whitespace-pre-wrap">{c.notes}</span> : <Add label="Add note" onClick={edit} />}</Row>
      </dl>}
    </Collapsible>
    <Collapsible title="Organization">
      {c.company ? <div className="space-y-2">
        <p className="flex items-center gap-2 text-sm font-medium"><Building2 aria-hidden="true" className="size-4 text-muted-foreground" />{c.company}</p>
        {c.location && <p className="text-sm text-muted-foreground">{c.location}</p>}
      </div> : <p className="text-sm text-muted-foreground">No organization is linked</p>}
    </Collapsible>
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none">Manage contact</summary>
      <div className="mt-2 flex flex-wrap items-start gap-2">
        <Button size="sm" variant="outline" onClick={() => { setArchiveError(""); crmApi.archiveContact(c.id, !archived).then(onMutated).catch(e => setArchiveError(`Could not ${archived ? "restore" : "archive"} contact: ${errorText(e)}`)); }}>{archived ? "Restore" : "Archive"}</Button>
        <ConfirmButton label="Delete contact" onConfirm={async () => { await crmApi.deleteContact(c.id); onDeleted(); }} />
      </div>
      {archiveError && <p role="alert" className="inline-error mt-2">{archiveError}</p>}
    </details>
  </div>;
}

function ActivityPane({ contact, activities, google, googleLoading, googleError, onMutated, onLoadOlder }: {
  contact: Contact; activities: Activity[]; google: ContactHistory | null; googleLoading: boolean; googleError: string; onMutated: Mutated; onLoadOlder: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const todo = openTasks(activities);
  const items = useMemo(() => mergeHistory(activities, google), [activities, google]);
  const counts = useMemo(() => { const m: Record<string, number> = {}; for (const e of items) m[filterOf(e)] = (m[filterOf(e)] ?? 0) + 1; return m; }, [items]);
  const shown = filter === "all" ? items : items.filter(e => filterOf(e) === filter);
  const allOpen = shown.length > 0 && shown.every(e => expanded.has(e.id));
  const toggle = (id: string) => setExpanded(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const pills: [Filter, string, number][] = [["all", "All", items.length], ["emails", "Emails", counts.emails ?? 0], ["meetings", "Meetings", counts.meetings ?? 0], ["notes", "Notes", counts.notes ?? 0], ["tasks", "Tasks", counts.tasks ?? 0], ["calls", "Calls", counts.calls ?? 0]];

  return <div className="mx-auto max-w-3xl space-y-6 p-6">
    <ComposerBox contactId={contact.id} onSaved={onMutated} />
    <section className="space-y-2" aria-labelledby="crm-todo">
      <h3 id="crm-todo" className="text-sm font-semibold">To-do ({todo.length})</h3>
      {todo.length === 0 ? <p className="text-sm text-muted-foreground">No open follow-ups</p> : <ul className="space-y-1.5">
        {todo.map(t => <TodoRow key={t.id} task={t} onMutated={onMutated} />)}
      </ul>}
    </section>
    <section className="space-y-3" aria-labelledby="crm-history">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          <h3 id="crm-history" className="mr-2 text-sm font-semibold">History</h3>
          {pills.filter(([id, , n]) => id === "all" || n > 0).map(([id, label, n]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)} className={`rounded-full px-2.5 py-1 text-xs ${filter === id ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent"}`}>{id === "all" ? label : `${label} (${n})`}</button>)}
        </div>
        <Button variant="ghost" size="sm" onClick={() => setExpanded(allOpen ? new Set() : new Set(shown.map(e => e.id)))}>{allOpen ? "Collapse all" : "Expand all"}</Button>
      </div>
      <GoogleStatus email={contact.email} google={google} loading={googleLoading} error={googleError} />
      {shown.length === 0 ? <p className="text-sm text-muted-foreground">Nothing here yet.</p> : <ol className="relative space-y-3 before:absolute before:bottom-0 before:left-4 before:top-0 before:w-px before:bg-border">
        {shown.map(e => <HistoryItem key={e.id} entry={e} open={expanded.has(e.id)} onToggle={() => toggle(e.id)} onMutated={onMutated} />)}
      </ol>}
      {google?.connected && <Button variant="outline" className="w-full" disabled={googleLoading} onClick={onLoadOlder}>Load older history</Button>}
    </section>
  </div>;
}

function GoogleStatus({ email, google, loading, error }: { email: string | null; google: ContactHistory | null; loading: boolean; error: string }) {
  return <div className="space-y-2">
    {loading && <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 aria-hidden="true" className="size-3.5 animate-spin" />Loading emails and meetings…</p>}
    {!email && <p className="text-xs text-muted-foreground">Add an email address to this contact to see emails and meetings.</p>}
    {error && <p role="alert" className="inline-error">{error}</p>}
    {google && !google.connected && <p className="text-xs text-muted-foreground">Connect a Google account in Settings → Connected accounts to see emails and meetings.</p>}
    {email && google && google.connected && google.emails.length === 0 && google.meetings.length === 0 && google.errors.length === 0 && <p className="text-xs text-muted-foreground">No emails or meetings with {email} in {google.accounts.length} connected account{google.accounts.length === 1 ? "" : "s"}.</p>}
    {google && google.errors.length > 0 && <div role="alert" className="inline-error">
      <p className="font-medium">Some Google data could not be loaded.</p>
      <ul>{google.errors.map((e, i) => <li key={i}>{e.account} · {e.service}: {e.message}</li>)}</ul>
    </div>}
  </div>;
}

function TodoRow({ task, onMutated }: { task: Activity; onMutated: Mutated }) {
  const [error, setError] = useState("");
  const due = formatDue(task.dueAt);
  const done = async () => {
    setError("");
    try { await crmApi.updateActivity(task.id, { completedAt: Date.now() }); await onMutated(); }
    catch (e) { setError(`Could not complete to-do: ${errorText(e)}`); }
  };
  return <li className="flex items-start gap-3 rounded-lg border bg-card px-3 py-2.5">
    <input type="checkbox" aria-label={`Complete: ${task.title ?? "to-do"}`} className="mt-1 size-4 accent-primary" checked={false} onChange={() => void done()} />
    <div className="min-w-0 flex-1">
      <p className="text-sm font-medium">{task.title}</p>
      <p className={`text-xs ${due.overdue ? "text-destructive" : "text-muted-foreground"}`}>{task.dueAt != null ? `Due ${formatDate(task.dueAt)} · ${due.label}` : "No due date"}</p>
      {task.body && <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{task.body}</p>}
      {error && <p role="alert" className="inline-error mt-1">{error}</p>}
    </div>
  </li>;
}

const duePresets = ["Today", "Tomorrow", "Next week", "Pick date"] as const;

function ComposerBox({ contactId, onSaved }: { contactId: string; onSaved: Mutated }) {
  const [tab, setTab] = useState<Composer>("note");
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [due, setDue] = useState<(typeof duePresets)[number] | null>(null);
  const [pickedDue, setPickedDue] = useState("");
  const [at, setAt] = useState(() => toDatetimeLocal(Date.now()));
  const [duration, setDuration] = useState("");
  const [direction, setDirection] = useState<"sent" | "received">("sent");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const collapsed = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => { if (!open && refocus.current) { refocus.current = false; collapsed.current?.focus(); } }, [open]);

  const cfg = composerTabs.find(t => t.id === tab)!;
  const canSave = tab === "note" ? !!text.trim() : tab === "email" ? !!(title.trim() || text.trim()) : !!title.trim();
  const reset = () => { setOpen(false); setTitle(""); setText(""); setDue(null); setPickedDue(""); setDuration(""); setError(""); setDirection("sent"); setAt(toDatetimeLocal(Date.now())); };

  const dueAt = (): number | undefined => {
    if (due === "Today") return dayOffset(0);
    if (due === "Tomorrow") return dayOffset(1);
    if (due === "Next week") return dayOffset(7);
    if (due === "Pick date" && pickedDue) { const [y, m, d] = pickedDue.split("-").map(Number); return new Date(y, m - 1, d, 9).getTime(); }
    return undefined;
  };

  async function save() {
    const body = text.trim() || undefined;
    const name = title.trim() || undefined;
    const mins = Number.parseInt(duration, 10);
    setSaving(true); setError("");
    try {
      if (tab === "note") await crmApi.addActivity({ contactId, kind: "note", body });
      else if (tab === "task") await crmApi.addActivity({ contactId, kind: "task", title: name, body, dueAt: dueAt() });
      else if (tab === "email") await crmApi.addActivity({ contactId, kind: "email", title: name, body, direction });
      else await crmApi.addActivity({ contactId, kind: tab, title: name, body, at: fromDatetimeLocal(at) ?? Date.now(), ...(mins > 0 ? { durationMin: mins } : {}) });
    } catch (e) { setError(`Could not save ${cfg.label.toLowerCase()}: ${errorText(e)}`); setSaving(false); return; }
    setSaving(false); refocus.current = true; reset();
    await onSaved();
  }

  return <section aria-label="Add to timeline" className="space-y-3">
    <Tabs value={tab} onValueChange={v => { setTab(v as Composer); reset(); }}>
      <TabsList>{composerTabs.map(t => <TabsTrigger key={t.id} value={t.id}><t.icon aria-hidden="true" />{t.label}</TabsTrigger>)}</TabsList>
    </Tabs>
    {!open ? <button ref={collapsed} type="button" onClick={() => setOpen(true)} className="w-full rounded-lg border bg-card px-4 py-2.5 text-left text-sm text-muted-foreground hover:bg-accent">{cfg.prompt}</button> : <div className="space-y-3 rounded-lg border bg-card p-4">
      {tab !== "note" && <Input aria-label={tab === "email" ? "Subject" : "Title"} autoFocus placeholder={tab === "email" ? "Subject" : "Title"} value={title} onChange={e => setTitle(e.target.value)} />}
      <Textarea aria-label={tab === "call" || tab === "meeting" ? "Summary" : "Details"} autoFocus={tab === "note"} rows={4} placeholder={tab === "note" ? "Write something…" : tab === "call" || tab === "meeting" ? "Summary…" : "Write something…"} value={text} onChange={e => setText(e.target.value)} />
      {tab === "task" && <div className="space-y-2">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Due date">
          {duePresets.map(p => <button key={p} type="button" aria-pressed={due === p} onClick={() => setDue(d => (d === p ? null : p))} className={`rounded-full border px-2.5 py-1 text-xs ${due === p ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent"}`}>{p}</button>)}
        </div>
        {due === "Pick date" && <Input type="date" aria-label="Due date" className="w-48" value={pickedDue} onChange={e => setPickedDue(e.target.value)} />}
      </div>}
      {(tab === "call" || tab === "meeting") && <div className="flex flex-wrap gap-3">
        <label className="space-y-1 text-xs text-muted-foreground">When<Input type="datetime-local" aria-label="When" className="w-56" value={at} onChange={e => setAt(e.target.value)} /></label>
        <label className="space-y-1 text-xs text-muted-foreground">Duration (min)<Input type="number" min={0} aria-label="Duration in minutes" className="w-28" value={duration} onChange={e => setDuration(e.target.value)} /></label>
      </div>}
      {tab === "email" && <div role="radiogroup" aria-label="Direction" className="flex gap-4 text-sm">
        {(["sent", "received"] as const).map(d => <label key={d} className="flex items-center gap-1.5"><input type="radio" name="crm-direction" checked={direction === d} onChange={() => setDirection(d)} />{d === "sent" ? "Sent" : "Received"}</label>)}
      </div>}
      {error && <p role="alert" className="inline-error">{error}</p>}
      <div className="flex gap-2">
        <Button disabled={!canSave || saving} onClick={() => void save()}>{saving ? "Saving…" : cfg.save}</Button>
        <Button variant="ghost" onClick={() => { refocus.current = true; reset(); }}>Cancel</Button>
      </div>
    </div>}
  </section>;
}

function Rail({ icon: Icon }: { icon: typeof FileText }) {
  return <span aria-hidden="true" className="absolute left-0 top-1 flex size-8 items-center justify-center rounded-full border bg-background text-muted-foreground"><Icon className="size-4" /></span>;
}

function Chevron({ open }: { open: boolean }) { return open ? <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />; }

const card = "rounded-lg border bg-card px-4 py-3 shadow-sm";

function Head({ title, meta, extra, open, onToggle, actions }: { title: string; meta: string; extra?: ReactNode; open: boolean; onToggle: () => void; actions?: ReactNode }) {
  return <div className="flex items-start gap-1">
    <button type="button" aria-expanded={open} onClick={onToggle} className="flex min-w-0 flex-1 items-start justify-between gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <span className="min-w-0"><span className="flex items-center gap-1.5 text-sm font-semibold">{title}{extra}</span><span className="block text-xs text-muted-foreground">{meta}</span></span>
      <Chevron open={open} />
    </button>
    {actions}
  </div>;
}

const DeleteActivity = ({ id, onMutated }: { id: string; onMutated: Mutated }) =>
  <ConfirmButton label="Delete entry" variant="ghost" size="icon-sm" icon={<Trash2 />} onConfirm={async () => { await crmApi.deleteActivity(id); await onMutated(); }} />;

const names = (list: { name: string; email: string }[]) => list.map(a => a.name || a.email).join(", ");

function HistoryItem({ entry: e, open, onToggle, onMutated }: { entry: HistoryEntry; open: boolean; onToggle: () => void; onMutated: Mutated }) {
  if (e.kind === "gmail") return <GmailCard email={e.email} open={open} onToggle={onToggle} />;
  if (e.kind === "gcal") return <GcalCard meeting={e.meeting} open={open} onToggle={onToggle} />;
  return <LocalItem activity={e.activity} open={open} onToggle={onToggle} onMutated={onMutated} />;
}

function LocalItem({ activity: a, open, onToggle, onMutated }: { activity: Activity; open: boolean; onToggle: () => void; onMutated: Mutated }) {
  const [error, setError] = useState("");
  const del = <DeleteActivity id={a.id} onMutated={onMutated} />;

  if (a.kind === "task") return <li className="relative pl-11">
    <span aria-hidden="true" className="absolute left-0 top-0 flex size-8 items-center justify-center rounded-full border bg-background text-muted-foreground"><CheckCircle2 className="size-4" /></span>
    <div className="flex min-h-8 items-center justify-between gap-2 text-sm text-muted-foreground">
      <span>Completed to-do: {a.title}</span>
      <span className="flex shrink-0 items-center gap-1 text-xs">{formatDate(a.completedAt ?? a.at)}
        <Button size="sm" variant="ghost" onClick={() => { setError(""); crmApi.updateActivity(a.id, { completedAt: null }).then(onMutated).catch(err => setError(`Could not reopen to-do: ${errorText(err)}`)); }}>Reopen</Button>
        {del}
      </span>
    </div>
    {error && <p role="alert" className="inline-error">{error}</p>}
  </li>;

  if (a.kind === "email") {
    const sent = a.direction !== "received";
    return <li className="relative pl-11"><Rail icon={Mail} /><div className={card}>
      <Head title={a.title || "(no subject)"} meta={`${formatDate(a.at)} · Logged email · ${sent ? "sent" : "received"}`} open={open} onToggle={onToggle} actions={del} />
      {open && a.body && <p className="mt-3 whitespace-pre-wrap text-sm">{a.body}</p>}
      {!open && a.body && <p className="mt-2 line-clamp-2 text-sm text-muted-foreground">{a.body}</p>}
    </div></li>;
  }

  if (a.kind === "meeting" || a.kind === "call") {
    const Icon = kindIcon[a.kind];
    const meta = [formatDate(a.at), a.durationMin != null ? `${a.durationMin} min` : null, a.kind === "meeting" && a.attendees.length ? `${a.attendees.length} attendees` : null].filter(Boolean).join(" · ");
    return <li className="relative pl-11"><Rail icon={Icon} /><div className={card}>
      <Head title={a.title || (a.kind === "call" ? "Call" : "Meeting")} meta={meta} open={open} onToggle={onToggle} actions={del} />
      {open && <div className="mt-3 space-y-2">
        {a.body && <p className="whitespace-pre-wrap text-sm">{a.body}</p>}
        {a.attendees.length > 0 && <div className="flex flex-wrap gap-1">{a.attendees.map(x => <Badge key={x} variant="outline">{x}</Badge>)}</div>}
      </div>}
    </div></li>;
  }

  return <li className="relative pl-11"><Rail icon={FileText} /><div className="rounded-lg border bg-amber-500/10 px-4 py-3 shadow-sm">
    <div className="mb-1 flex items-center justify-between gap-2">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">{formatDate(a.at)}{a.important && <Star aria-label="Important" className="size-3.5 fill-amber-500 text-amber-500" />}{a.createdBy === "agent" && <Badge variant="outline">Agent</Badge>}</p>
      {del}
    </div>
    <p className="whitespace-pre-wrap text-sm">{a.body}</p>
  </div></li>;
}

function GmailCard({ email: e, open, onToggle }: { email: GmailEmail; open: boolean; onToggle: () => void }) {
  const [state, setState] = useState<{ status: "idle" | "loading" | "ready" | "error"; message?: GmailMessage; error?: string }>({ status: "idle" });
  useEffect(() => {
    if (!open || state.status !== "idle") return;
    setState({ status: "loading" });
    crmApi.gmailMessage(e.account, e.id)
      .then(message => setState({ status: "ready", message }))
      .catch(err => setState({ status: "error", error: `Could not load message: ${errorText(err)}` }));
  }, [open, state.status, e.account, e.id]);
  const Icon = e.direction === "sent" ? Mail : kindIcon.gmail;
  const link = state.message?.htmlLink;
  return <li className="relative pl-11"><Rail icon={Icon} /><div className={card}>
    <Head title={e.subject || "(no subject)"} meta={`${formatDate(e.date)} · ${names([e.from])} → ${names(e.to)}`} open={open} onToggle={onToggle}
      extra={e.hasAttachments ? <Paperclip aria-label="Has attachments" className="size-3.5 text-muted-foreground" /> : undefined} />
    {open ? <div className="mt-3 space-y-3">
      {state.status === "loading" && <p role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="size-3.5 animate-spin" />Loading message…</p>}
      {state.status === "error" && <p role="alert" className="inline-error">{state.error}</p>}
      {state.status === "ready" && <p className="whitespace-pre-wrap text-sm">{state.message?.body}</p>}
      <div className="flex flex-wrap items-center gap-1">
        {["Reply", "Reply all", "Forward"].map(l => <Button key={l} size="sm" variant="ghost" disabled title="Coming soon">{l}</Button>)}
        {link && <a className="inline-flex items-center gap-1 px-2 text-sm text-primary hover:underline" href={link} target="_blank" rel="noreferrer">Open in Gmail<ExternalLink aria-hidden="true" className="size-3" /></a>}
      </div>
    </div> : <p className="mt-2 line-clamp-2 text-sm text-muted-foreground">{e.snippet}</p>}
  </div></li>;
}

function GcalCard({ meeting: m, open, onToggle }: { meeting: GcalMeeting; open: boolean; onToggle: () => void }) {
  const mins = Math.max(0, Math.round((m.end - m.start) / 60000));
  const meta = [formatDate(m.start), m.allDay ? "All day" : mins ? `${mins} min` : null, `${m.attendees.length} attendees`].filter(Boolean).join(" · ");
  return <li className="relative pl-11"><Rail icon={kindIcon.gcal} /><div className={card}>
    <Head title={m.title || "(no title)"} meta={meta} open={open} onToggle={onToggle} />
    {open && <div className="mt-3 space-y-2">
      {m.location && <p className="text-sm text-muted-foreground">{m.location}</p>}
      {m.description && <p className="whitespace-pre-wrap text-sm">{m.description}</p>}
      <div className="flex flex-wrap gap-1">{m.attendees.map(a => <Badge key={a.email} variant="outline">{a.name || a.email}</Badge>)}</div>
      <div className="flex flex-wrap gap-3 text-sm">
        {m.htmlLink && <a className="inline-flex items-center gap-1 text-primary hover:underline" href={m.htmlLink} target="_blank" rel="noreferrer">Open in Google Calendar<ExternalLink aria-hidden="true" className="size-3" /></a>}
        {m.hangoutLink && <a className="inline-flex items-center gap-1 text-primary hover:underline" href={m.hangoutLink} target="_blank" rel="noreferrer"><Video aria-hidden="true" className="size-3" />Join</a>}
      </div>
    </div>}
  </div></li>;
}
