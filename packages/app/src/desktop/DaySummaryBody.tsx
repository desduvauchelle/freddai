import { Fragment, useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Circle, Sparkles } from "lucide-react";
import { MessageMarkdown } from "../conversation/MessageMarkdown";
import { parseDaySummary, stripThreadRefs, type ParsedSummary, type SummaryEntry } from "./day-summary-parse";

/** A thread the summary's prompt numbered (`T7`); stored with the summary so bullets can link back to it. */
export interface DayThreadRef { ref: string; thread_id: string; title: string; project: string }
type OpenThread = (threadId: string) => void;

const STORAGE_PREFIX = "freddai:day-summaries:open:";

export function readStoredOpen(key: string, fallback: boolean): boolean {
  try {
    const v = window.localStorage.getItem(STORAGE_PREFIX + key);
    return v === "1" ? true : v === "0" ? false : fallback;
  } catch { return fallback; }
}
export function writeStoredOpen(key: string, open: boolean) {
  try { window.localStorage.setItem(STORAGE_PREFIX + key, open ? "1" : "0"); } catch { /* storage unavailable: state stays in memory */ }
}
/** Open/closed state persisted per key; a stored value wins over the default. */
export function useStoredOpen(key: string, fallback: boolean): [boolean, (next: boolean | ((o: boolean) => boolean)) => void] {
  const [open, setOpenState] = useState(() => readStoredOpen(key, fallback));
  const setOpen = useCallback((next: boolean | ((o: boolean) => boolean)) => {
    setOpenState(prev => {
      const value = typeof next === "function" ? next(prev) : next;
      writeStoredOpen(key, value);
      return value;
    });
  }, [key]);
  return [open, setOpen];
}

/** Backtick code and **bold** only: ~60 items per card are too many Streamdown instances. */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return <>{parts.map((p, i) => p.startsWith("`") && p.endsWith("`") && p.length > 1 ? <code key={i}>{p.slice(1, -1)}</code>
    : p.startsWith("**") && p.endsWith("**") && p.length > 4 ? <strong key={i}>{p.slice(2, -2)}</strong>
    : <Fragment key={i}>{p}</Fragment>)}</>;
}

function ThreadLinks({ refs, onOpen, quiet }: { refs: DayThreadRef[]; onOpen: OpenThread; quiet?: boolean }) {
  return <>{refs.map(r => (
    <button key={r.ref} type="button" className={quiet ? "day-thread-link day-thread-link--quiet" : "day-thread-link"} title={r.title} aria-label={`Open thread: ${r.title}`} onClick={() => onOpen(r.thread_id)}>
      <ArrowUpRight size={12} aria-hidden="true"/><span className="day-thread-link-title">{r.title}</span>
    </button>
  ))}</>;
}

/** Links only exist for open and done project items, and only for refs the summary can resolve. */
type Links = { byRef: Map<string, DayThreadRef>; onOpen: OpenThread };

function Items({ items, kind, links }: { items: SummaryEntry[]; kind: "done" | "open" | "highlight"; links?: Links }) {
  return (
    <ul className="day-items">
      {items.map((item, i) => {
        const resolved = links && kind !== "highlight" ? item.refs.flatMap(r => links.byRef.get(r) ?? []) : [];
        const single = kind === "open" && resolved.length === 1 ? resolved[0] : null;
        return (
          <li key={i} className={`day-item day-item--${kind}`}>
            <span className="day-item-icon" aria-hidden="true">
              {kind === "done" ? <Check size={12}/> : kind === "open" ? <Circle size={11}/> : <Sparkles size={12}/>}
            </span>
            <span className="day-item-body">
              <span className="day-item-text">
                {single && links
                  ? <button type="button" className="day-item-textlink" onClick={() => links.onOpen(single.thread_id)}><Inline text={item.text}/></button>
                  : <Inline text={item.text}/>}
              </span>
              {resolved.length > 0 && links && <ThreadLinks refs={resolved} onOpen={links.onOpen} quiet={kind === "done"}/>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Collapsible({ title, count, strong, open, onToggle, meta, children }: { title: string; count?: number; strong?: boolean; open: boolean; onToggle: () => void; meta?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <div className={`day-collapse${open ? " is-open" : ""}`}>
      <button type="button" className="day-collapse-head" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        {open ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}
        <span className={strong ? "day-collapse-title day-collapse-title--strong" : "day-collapse-title"}>{title}</span>
        {count !== undefined && <span className="day-badge">{count}</span>}
        {meta && <span className="day-collapse-meta">{meta}</span>}
      </button>
      {open && <div id={id} className="day-collapse-body">{children}</div>}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: "neutral" | "done" | "open" | "projects" }) {
  return <div className={`day-stat day-stat--${tone}`}><span className="day-stat-value">{value}</span><span className="day-stat-label">{label}</span></div>;
}

export function recapLine(p: ParsedSummary): string {
  return `${p.doneCount} done · ${p.openCount} open · ${p.projects.length} ${p.projects.length === 1 ? "project" : "projects"}`;
}

function StructuredBody({ date, threads, parsed, refs, onOpenThread }: { date: string; threads: number; parsed: ParsedSummary; refs: DayThreadRef[]; onOpenThread?: OpenThread }) {
  const { highlights, overallOpen, projects, doneCount, openCount } = parsed;
  const byRef = useMemo(() => new Map(refs.map(r => [r.ref, r])), [refs]);
  const links = useMemo<Links | undefined>(() => (onOpenThread && byRef.size ? { byRef, onOpen: onOpenThread } : undefined), [onOpenThread, byRef]);
  // A ref the model invented (not in the stored table) renders nothing; say so once per summary.
  useEffect(() => {
    if (!byRef.size) return;
    const unknown = new Set<string>();
    for (const p of projects) for (const i of [...p.done, ...p.open]) for (const r of i.refs) if (!byRef.has(r)) unknown.add(r);
    for (const r of overallOpen.flatMap(i => i.refs)) if (!byRef.has(r)) unknown.add(r);
    for (const ref of unknown) console.warn("day-summary: unknown thread ref", { date, ref });
  }, [byRef, projects, overallOpen, date]);
  const total = doneCount + openCount;
  const [stillOpen, setStillOpen] = useStoredOpen(`${date}:still-open`, true);
  const defaultProject = projects.length === 1;
  const keyOf = useCallback((name: string) => `${date}:project:${name}`, [date]);
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(() => Object.fromEntries(projects.map(p => [p.name, readStoredOpen(keyOf(p.name), defaultProject)])));
  const isOpen = (name: string) => openMap[name] ?? readStoredOpen(keyOf(name), defaultProject);
  const setProject = (name: string, value: boolean) => { writeStoredOpen(keyOf(name), value); setOpenMap(m => ({ ...m, [name]: value })); };
  const allOpen = projects.length > 0 && projects.every(p => isOpen(p.name));
  const setAll = (value: boolean) => projects.forEach(p => setProject(p.name, value));
  const openGroups = projects.filter(p => p.open.length > 0);

  return (
    <div className="day-structured">
      <div className="day-stats">
        <Stat label="Conversations" value={threads} tone="neutral"/>
        <Stat label="Completed" value={doneCount} tone="done"/>
        <Stat label="Still open" value={openCount} tone="open"/>
        <Stat label="Projects" value={projects.length} tone="projects"/>
      </div>
      {total > 0 && (
        <div className="day-progress" role="progressbar" aria-label={`${doneCount} of ${total} items completed`} aria-valuemin={0} aria-valuemax={total} aria-valuenow={doneCount}>
          <span className="day-progress-fill" style={{ width: `${(doneCount / total) * 100}%` }}/>
        </div>
      )}
      {highlights.length > 0 && (
        <div className="day-highlights">
          <div className="day-label">Highlights</div>
          <Items items={highlights} kind="highlight"/>
        </div>
      )}
      {openCount > 0 && (
        <Collapsible title="Still open" count={openCount} open={stillOpen} onToggle={() => setStillOpen(o => !o)}>
          {onOpenThread && !byRef.size && <p className="day-refs-hint">Refresh this summary to get links to each thread.</p>}
          {openGroups.length > 0
            ? openGroups.map(p => (
              <div key={p.name} className="day-open-group">
                <div className="day-group-name">{p.name}</div>
                <Items items={p.open} kind="open" links={links}/>
              </div>
            ))
            : <Items items={overallOpen} kind="open"/>}
        </Collapsible>
      )}
      {projects.length > 0 && (
        <div className="day-projects">
          <div className="day-projects-head">
            <span className="day-label">By project</span>
            <button type="button" className="day-link" onClick={() => setAll(!allOpen)}>{allOpen ? "Collapse all" : "Expand all"}</button>
          </div>
          {projects.map(p => (
            <Collapsible key={p.name} title={p.name} strong open={isOpen(p.name)} onToggle={() => setProject(p.name, !isOpen(p.name))}
              meta={<><span className="day-count day-count--done">{p.done.length} done</span>{p.open.length > 0 && <span className="day-count day-count--open">{p.open.length} open</span>}</>}>
              {p.done.length > 0 && <Items items={p.done} kind="done" links={links}/>}
              {p.open.length > 0 && <Items items={p.open} kind="open" links={links}/>}
            </Collapsible>
          ))}
        </div>
      )}
    </div>
  );
}

const NO_REFS: DayThreadRef[] = [];

/** Structured view of a day summary; falls back to the raw markdown (with a console warning) when it does not parse. */
export function DaySummaryContent({ date, markdown, threads, refs, onOpenThread }: { date: string; markdown: string; threads: number; refs?: DayThreadRef[]; onOpenThread?: OpenThread }) {
  const parsed = useMemo(() => parseDaySummary(markdown), [markdown]);
  useEffect(() => { if (!parsed) console.warn("day-summary: unstructured markdown, showing raw", { date }); }, [parsed, date]);
  if (!parsed) return <div className="day-summary-md"><MessageMarkdown text={stripThreadRefs(markdown)}/></div>;
  return <StructuredBody date={date} threads={threads} parsed={parsed} refs={refs ?? NO_REFS} onOpenThread={onOpenThread}/>;
}
