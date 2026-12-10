import { useMemo, useRef, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import type { Item, ItemPanelContext, Source } from "../types";
import { groupBySource, isUnreadItem, suggestBucketsFromItems } from "./inflow-model";
import { decodeHtmlEntities } from "../html-entities";

const timeFmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
/** Gmail list date: the time for today, "Nov 16" for older mail. */
export const fmtListDate = (ts: number, now: number): string => (new Date(ts).toDateString() === new Date(now).toDateString() ? timeFmt : dayFmt).format(new Date(ts));

export interface NoBucketListProps {
  items: Item[];
  /** Source records, for the group headers (account email). */
  sources?: Source[];
  now: number;
  onOpenItem(ctx: ItemPanelContext): void;
  /** The picked emails, in list order. */
  onCreateBucket(items: Item[]): void;
}

const Check = ({ all, some, label, onChange }: { all: boolean; some: boolean; label: string; onChange(on: boolean): void }) => (
  <input type="checkbox" aria-label={label} checked={all} ref={el => { if (el) el.indeterminate = some; }} onChange={e => onChange(e.target.checked)} />
);

/** "<name> 34%?" for the classifier's best real bucket when it was at least 20% likely. */
const hint = (i: Item): string | null => {
  const t = i.classifier?.top?.find(x => x.bucketId);
  return t && t.p >= 0.2 ? `${t.name} ${Math.round(t.p * 100)}%?` : null;
};

/** "No bucket yet": emails nothing owns, grouped by source account as a compact Gmail-style list with multi-select, Create bucket and suggested buckets. */
export function NoBucketList({ items, sources = [], now, onOpenItem, onCreateBucket }: NoBucketListProps) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const last = useRef<number>(-1);
  const groups = useMemo(() => groupBySource(items, sources), [items, sources]);
  const ordered = useMemo(() => groups.flatMap(g => g.items), [groups]); // visual order: range select and Previous / Next follow it
  const queue = useMemo(() => ordered.map(i => i.id), [ordered]);
  const suggestions = useMemo(() => suggestBucketsFromItems(ordered), [ordered]);
  const chosen = ordered.filter(i => selected.has(i.id));
  const allChosen = ordered.length > 0 && chosen.length === ordered.length;
  const someChosen = chosen.length > 0 && !allChosen;

  const toggle = (index: number, on: boolean, range: boolean) => setSelected(prev => {
    const next = new Set(prev);
    const from = range && last.current >= 0 ? Math.min(last.current, index) : index;
    const to = range && last.current >= 0 ? Math.max(last.current, index) : index;
    for (let k = from; k <= to; k++) { const id = ordered[k]?.id; if (id) { if (on) next.add(id); else next.delete(id); } }
    last.current = index;
    return next;
  });
  const setGroup = (list: Item[], on: boolean) => setSelected(prev => { const next = new Set(prev); for (const i of list) { if (on) next.add(i.id); else next.delete(i.id); } return next; });

  return (
    <div className="ifc-card ifc-nb" data-testid="no-bucket-list">
      <div className="ifc-nb-bar">
        <Check all={allChosen} some={someChosen} label="Select all emails without a bucket" onChange={on => setSelected(on ? new Set(queue) : new Set())} />
        {chosen.length > 0 ? (
          <div className="ifc-nb-tools" role="toolbar" aria-label="Selected emails" data-testid="no-bucket-toolbar">
            <span className="ifc-nb-count">{chosen.length} selected</span>
            <Button size="sm" onClick={() => onCreateBucket(chosen)}>Create bucket</Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
          </div>
        ) : <span className="ifc-muted">Select emails that belong together to make a bucket from them.</span>}
      </div>
      <div className="ifc-nb-rows">
        {groups.map(g => {
          const n = g.items.filter(i => selected.has(i.id)).length;
          return (
            <section key={g.sourceId} className="ifc-nb-group" aria-label={g.label} data-testid={`nb-group-${g.sourceId}`}>
              <div className="ifc-nb-ghead">
                <Check all={n === g.items.length} some={n > 0 && n < g.items.length} label={`Select all from ${g.label}`} onChange={on => setGroup(g.items, on)} />
                <span className="ifc-nb-gname">{g.label}</span>
                <span className="ifc-count">{g.items.length}</span>
              </div>
              <ul className="ifc-nb-list">
                {g.items.map(i => {
                  const index = queue.indexOf(i.id);
                  const unread = isUnreadItem(i);
                  const on = selected.has(i.id);
                  return (
                    <li key={i.id} className="ifc-nb-row" data-selected={on || undefined} data-unread={unread || undefined} data-testid={`nb-row-${i.id}`}>
                      <input type="checkbox" aria-label={`Select ${i.title}`} checked={on} onChange={() => { /* handled in onClick to read shiftKey */ }}
                        onClick={e => toggle(index, e.currentTarget.checked, e.shiftKey)} />
                      <button type="button" className="ifc-nb-open" onClick={() => onOpenItem({ itemId: i.id, queue })}>
                        <span className="ifc-nb-sender">{decodeHtmlEntities(i.from?.name ?? i.from?.email ?? "Unknown sender")}</span>
                        <span className="ifc-nb-text"><span className="ifc-nb-subject">{decodeHtmlEntities(i.title)}</span>{i.preview && <span className="ifc-nb-snippet"> – {decodeHtmlEntities(i.preview)}</span>}{hint(i) && <span className="ifc-nb-snippet" data-testid={`nb-hint-${i.id}`}> · {hint(i)}</span>}</span>
                        <span className="ifc-nb-date">{fmtListDate(i.receivedAt, now)}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      {suggestions.length > 0 && (
        <div className="ifc-nb-sugg" role="region" aria-label="Suggested buckets" data-testid="no-bucket-suggestions">
          <div className="ifc-nb-sugg-head">Suggested buckets</div>
          {suggestions.map(s => {
            const picks = ordered.filter(i => s.itemIds.includes(i.id));
            return (
              <div key={s.key} className="ifc-nb-sugg-row" data-testid={`nb-sugg-${s.key}`}>
                <div className="ifc-nb-sugg-text"><span className="ifc-nb-gname">{s.label}</span><span className="ifc-muted">{s.itemIds.length} emails · {s.reason}</span></div>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(s.itemIds))}>Select</Button>
                <Button size="sm" onClick={() => onCreateBucket(picks)}>Create bucket</Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
