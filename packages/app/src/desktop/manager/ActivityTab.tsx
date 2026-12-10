import { useMemo, useState } from "react";
import { CircleAlert } from "lucide-react";
import type { ActivityEntry } from "../commander/api";
import { ACTIVITY_FILTERS, activityTime, collapseActivity, decisionNote, filterActivity, rawArgs, groupActivityByDay, type ActivityContext, type ActivityFilter, type ActivityRow } from "./activity";
import "../commander/commander.css";

function Row({ row }: { row: ActivityRow }) {
  const [open, setOpen] = useState(false);
  const { entry, pill } = row, failed = entry.ok === false;
  const raw = row.entries.map(e => rawArgs(e)).filter(Boolean);
  const note = decisionNote(entry);
  const inner = <>
    <time className="chief-act-time" dateTime={entry.at}>{activityTime(entry.at)}</time>
    <span className="chief-act-sentence">{row.sentence}{row.showCount && <span className="chief-act-count" aria-label={`${row.count} times`}> ×{row.count}</span>}</span>
    {pill && <span className="chief-badge" data-tone={pill.tone} title={pill.title}>{pill.label}</span>}
    {row.snippet && <span className="chief-act-snippet">{row.snippet}</span>}
  </>;
  return <li className="chief-act" data-ok={failed ? "false" : undefined} data-kind={row.kind === "checkin" ? "checkin" : row.read ? "read" : "action"} data-open={open || undefined}>
    {row.expandable
      ? <button type="button" className="chief-act-row" aria-expanded={open} onClick={() => setOpen(v => !v)}>{inner}</button>
      : <div className="chief-act-row">{inner}</div>}
    {open && <dl className="chief-act-details">
      {row.lines.length > 0 && <><dt>{row.kind === "checkin" ? "Check-ins" : "Covers"}</dt><dd><ul>{row.lines.map((l, i) => <li key={i}>{l}</li>)}</ul></dd></>}
      {row.kind === "action" && <><dt>Tool</dt><dd><code>{entry.tool}</code></dd></>}
      {raw.length > 0 && row.kind === "action" && <><dt>Arguments</dt>{raw.map((r, i) => <dd key={i}><code>{r}</code></dd>)}</>}
      {row.kind === "action" && <><dt>Decision</dt><dd>{String(entry.decision).replace(/_/g, " ")}{note && `: ${note}`}</dd></>}
      {failed && <><dt>Error</dt><dd className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{entry.error || "Failed with no error message."}</dd></>}
    </dl>}
  </li>;
}

/** Reverse-chronological log of what the manager did, grouped by day, with All / Actions / Needs approval / Failed filters. */
export function ActivityTab({ entries, error = "", now = Date.now(), threads, projects, todos }: { entries: readonly ActivityEntry[]; error?: string; now?: number } & ActivityContext) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const groups = useMemo(() => {
    const ctx: ActivityContext = { threads, projects, todos };
    return groupActivityByDay(filterActivity(entries, filter), now).map(g => ({ ...g, rows: collapseActivity(g.entries, ctx) }));
  }, [entries, filter, now, threads, projects, todos]);
  return <div className="commander-stack chief-activity">
    <div className="chief-filters" role="group" aria-label="Filter activity">
      {ACTIVITY_FILTERS.map(f => <button key={f.id} type="button" className="chief-filter" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
    </div>
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />Couldn't load activity: {error}</p>}
    {!entries.length && !error && <p className="commander-empty">Nothing yet. Everything the manager does is listed here.</p>}
    {entries.length > 0 && !groups.length && <p className="commander-empty">No {filter} entries.</p>}
    {groups.map(g => <section key={g.key} className="chief-day" aria-label={g.label}>
      <h3 className="chief-section-head">{g.label}</h3>
      <ul className="commander-list chief-acts">{g.rows.map(r => <Row key={r.key} row={r} />)}</ul>
    </section>)}
  </div>;
}
