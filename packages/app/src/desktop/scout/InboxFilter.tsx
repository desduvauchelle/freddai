import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { CalendarDays, GitBranch, Mail, MessageSquare, Video } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { Source, SourceKind } from "./types";
import { ALL_INBOXES, inboxFilterName, inboxOptions, inboxShortName, readInboxFilter, resolveInboxFilter, writeInboxFilter, INBOX_FILTER_KEY, type InboxOption } from "./inbox-filter";
import "./inbox-filter.css";

/** The inbox filter every Scout page reads: one selection ("all" or a source id), shared and persisted (see inbox-filter.ts). */
export interface InboxScope {
  /** "all" or the id of one listed inbox. Always valid: a stored id of a removed or switched-off source reads as "all". */
  selected: string;
  /** The inboxes one can pick (switched-on mail sources). */
  options: InboxOption[];
  /** Every source (listed or not), to name a row's inbox even when it is off. */
  sources: readonly Source[];
  select(id: string): void;
  /** Back to "all". */
  reset(): void;
}

const NO_SCOPE: InboxScope = { selected: ALL_INBOXES, options: [], sources: [], select() {}, reset() {} };
const InboxScopeContext = createContext<InboxScope>(NO_SCOPE);
export const InboxScopeProvider = InboxScopeContext.Provider;
/** The shared inbox filter. Outside a provider (a page rendered alone) it is "all" with no inboxes: nothing is filtered and no chips show. */
export const useInboxScope = (): InboxScope => useContext(InboxScopeContext);

/**
 * Owns the selection for the whole pane. `sources` is undefined until Scout's data has loaded: nothing is validated or rewritten before that,
 * so a stored choice is not lost to a slow load (an empty source list counts as not loaded). Once loaded, a stored id that is no longer a listed inbox falls back to "all" and the store is rewritten.
 */
export function useInboxFilterState(sources: readonly Source[] | undefined): InboxScope {
  const storage = typeof localStorage === "undefined" ? undefined : localStorage;
  const [raw, setRaw] = useState(() => readInboxFilter(storage));
  const options = useMemo(() => inboxOptions(sources), [sources]);
  const selected = sources ? resolveInboxFilter(raw, options) : ALL_INBOXES;
  const persist = useCallback((id: string) => {
    const err = writeInboxFilter(storage, id);
    if (err) console.error("scout.inbox_filter.write_failed", { key: INBOX_FILTER_KEY, value: id, message: err });
  }, [storage]);
  useEffect(() => {
    if (!sources?.length || selected === raw) return; // an empty list is "not loaded yet", never evidence that the inbox is gone
    console.warn("scout.inbox_filter.reset", { stored: raw, reason: "that inbox is not listed any more" });
    setRaw(selected); persist(selected);
  }, [sources, selected, raw, persist]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === INBOX_FILTER_KEY) setRaw(e.newValue || ALL_INBOXES); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const select = useCallback((id: string) => { setRaw(id); persist(id); }, [persist]);
  const reset = useCallback(() => select(ALL_INBOXES), [select]);
  return useMemo(() => ({ selected, options, sources: sources ?? [], select, reset }), [selected, options, sources, select, reset]);
}

const KIND_ICON: Partial<Record<SourceKind, typeof Mail>> = { gmail: Mail, slack: MessageSquare, discord: MessageSquare, calendar: CalendarDays, meet: Video, zoom: Video, github: GitBranch, linear: GitBranch };
const hueStyle = (hue: number) => ({ "--ibf-hue": hue } as CSSProperties);

/** Below this width, or when the options would not fit, the filter collapses to one select. */
export const INBOX_FILTER_NARROW_PX = 560;
const optionWidth = (name: string) => Math.min(190, 62 + name.length * 6.5);
export function shouldCollapseInboxFilter(width: number, options: readonly Pick<InboxOption, "name">[]): boolean {
  if (!(width > 0)) return false; // not measured (first paint, tests): show the full control
  return width < INBOX_FILTER_NARROW_PX || 70 + options.reduce((n, o) => n + optionWidth(o.name), 0) > width;
}

export interface InboxFilterProps {
  /** A count to show on each option (and under "all" at key "all"), e.g. the need-you count. Absent = no counts. */
  counts?: Record<string, number>;
  /** What the count means, for the tooltip: "need you". */
  countLabel?: string;
}

/**
 * The filter control: "All" plus one button per inbox (a radio group, arrow keys move and select), collapsing to a native select when narrow.
 * Renders nothing with fewer than two inboxes (there is nothing to choose).
 */
export function InboxFilter({ counts, countLabel = "need you" }: InboxFilterProps) {
  const { selected, options, select } = useInboxScope();
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(entries => { const w = entries[0]?.contentRect.width; if (typeof w === "number") setWidth(w); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [options.length]);
  if (options.length < 2) return null;
  const all = [{ id: ALL_INBOXES, name: "All inboxes" } as { id: string; name: string } & Partial<InboxOption>, ...options];
  const collapsed = shouldCollapseInboxFilter(width, options);
  const countOf = (id: string) => counts?.[id];
  const titleOf = (id: string, name: string) => countOf(id) === undefined ? name : `${name}: ${countOf(id)} ${countLabel}`;
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : e.key === "Home" ? "first" : e.key === "End" ? "last" : 0;
    if (!step) return;
    e.preventDefault();
    const at = all.findIndex(o => o.id === selected);
    const next = step === "first" ? 0 : step === "last" ? all.length - 1 : (at + step + all.length) % all.length;
    select(all[next]!.id);
    requestAnimationFrame(() => host.current?.querySelector<HTMLElement>(`[data-inbox="${CSS.escape(all[next]!.id)}"]`)?.focus());
  };
  return (
    <div ref={host} className="ibf" data-testid="inbox-filter" data-collapsed={collapsed || undefined}>
      {collapsed ? (
        <select className="ibf-select" aria-label="Inbox" value={selected} onChange={e => select(e.target.value)} data-testid="inbox-select">
          {all.map(o => <option key={o.id} value={o.id}>{o.name}{countOf(o.id) === undefined ? "" : ` (${countOf(o.id)})`}</option>)}
        </select>
      ) : (
        <div className="ibf-group" role="radiogroup" aria-label="Inbox" data-testid="inbox-toggle" onKeyDown={onKey}>
          {all.map(o => {
            const on = selected === o.id;
            const Icon = o.kind ? KIND_ICON[o.kind] ?? Mail : undefined;
            const n = countOf(o.id);
            return (
              <button key={o.id} type="button" role="radio" aria-checked={on} aria-label={o.name} title={titleOf(o.id, o.name)} data-inbox={o.id} tabIndex={on ? 0 : -1}
                className={`ibf-opt${on ? " ibf-on" : ""}`} onClick={() => select(o.id)}>
                {Icon && <span className="ibf-av" aria-hidden style={hueStyle(o.hue!)}><Icon size={11} /></span>}
                <span className="ibf-name">{o.id === ALL_INBOXES ? "All" : o.name}</span>
                {n !== undefined && n > 0 && <span className="ibf-n" aria-hidden>{n}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The small chip that names the inbox of a row. Shown only under "All inboxes" (with a specific inbox picked it would repeat the filter) and only
 * when there is more than one inbox to tell apart. Pass the row's own source id, or the mail address when that is all the row has.
 */
export function InboxChip({ sourceId, account }: { sourceId?: string; account?: string }) {
  const { selected, options, sources } = useInboxScope();
  if (selected !== ALL_INBOXES || options.length < 2) return null;
  const src = (sourceId ? sources.find(s => s.id === sourceId) : undefined) ?? (account ? sources.find(s => s.account.trim().toLowerCase() === account.trim().toLowerCase()) : undefined);
  if (!src) return null;
  return <span className="ibf-chip" data-testid="inbox-chip" title={`Inbox: ${inboxShortName(src)}`}>{inboxShortName(src)}</span>;
}

/** The "why is this empty" line under a selected inbox, with the button back to "all". Under "all" it renders `children` (the page's own empty text). */
export function InboxEmpty({ what, children, testId = "inbox-empty" }: { what: string; children?: ReactNode; testId?: string }) {
  const { selected, options, reset } = useInboxScope();
  const name = inboxFilterName(selected, options);
  if (!name) return <>{children}</>;
  return (
    <div className="ibf-empty" role="status" data-testid={testId}>
      <p>No {what} from {name} yet.</p>
      <Button size="sm" variant="outline" onClick={reset}>Show all inboxes</Button>
    </div>
  );
}
