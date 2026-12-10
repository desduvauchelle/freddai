import { PinIcon } from "../../conversation/PinControl";
import { useCallback, useEffect, useState } from "react";
import { CircleAlert, ChevronDown, ChevronRight } from "lucide-react";
import { commanderApi, type Memory } from "./api";

export const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Loads a list once on mount; exposes loud errors and a reload. */
export function useLoad<T>(load: () => Promise<T>, empty: T) {
  const [value, setValue] = useState<T>(empty), [error, setError] = useState("");
  const reload = useCallback(async () => { try { setValue(await load()); setError(""); } catch (e) { setError(msg(e)); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, [reload]);
  return { value, error, reload };
}

type Trust = "you" | "source" | "inferred" | "verified" | "unverified";
const TRUST_LABEL: Record<Trust, string> = { you: "You said", source: "From a source", inferred: "Inferred", verified: "Verified by run", unverified: "Unverified" };
export function memoryTrust(m: Memory): Trust {
  if (m.confirmed_by_owner) return "you";
  switch (m.source?.kind) {
    case "owner_message": return "you";
    case "external": return "source";
    case "assistant_inference": return "inferred";
    case "execution_evidence": return "verified";
    default: return "unverified";
  }
}
type Filter = "all" | "you" | "evidence" | "unverified";
const FILTERS: { id: Filter; label: string }[] = [{ id: "all", label: "All" }, { id: "you", label: "You said" }, { id: "evidence", label: "Evidence" }, { id: "unverified", label: "Unverified" }];
const matches = (f: Filter, t: Trust) => f === "all" || (f === "you" && t === "you") || (f === "evidence" && t === "verified") || (f === "unverified" && (t === "unverified" || t === "inferred"));
const day = (n?: number | null) => n == null ? null : new Date(n < 1e12 ? n * 1000 : n).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

function Details({ m, all }: { m: Memory; all: Memory[] }) {
  const s = m.source;
  const replaces = all.find(x => x.id === m.supersedes || x.superseded_by === m.id);
  const replacedBy = m.superseded_by ? all.find(x => x.id === m.superseded_by) : undefined;
  const from = day(m.valid_from), until = day(m.valid_until), verified = day(s?.verified_at);
  return <div className="commander-memory-details">
    {s?.quote && <blockquote>{s.quote}</blockquote>}
    {s?.thread && <p>Source thread: <a href={`freddai://thread/${s.thread}`}>{s.thread}</a></p>}
    {s?.message_id && <p>Message: <code>{s.message_id}</code></p>}
    {s?.claim_id && <p>Claim: <code>{s.claim_id}</code></p>}
    {s?.note && <p>{s.note}</p>}
    {verified && <p>Verified {verified}</p>}
    {(from || until) && <p>Valid {from ? `from ${from}` : ""}{from && until ? " " : ""}{until ? `until ${until}` : ""}</p>}
    {m.supersedes && <p>Replaces: {replaces ? replaces.text : <code>{m.supersedes}</code>}</p>}
    {m.superseded_by && <p>Replaced by: {replacedBy ? replacedBy.text : <code>{m.superseded_by}</code>}</p>}
    {!s && !m.supersedes && !m.superseded_by && !from && !until && <p>No source recorded.</p>}
  </div>;
}

export function MemoryTab() {
  const mem = useLoad<Memory[]>(() => commanderApi.memory(), []);
  const [error, setError] = useState(""), [filter, setFilter] = useState<Filter>("all"), [showReplaced, setShowReplaced] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set()), [busy, setBusy] = useState<string | null>(null);
  async function patch(m: Memory, p: Partial<Memory>, label = "update") {
    setError(""); setBusy(m.id);
    try { await commanderApi.memorySave({ id: m.id, ...p }); await mem.reload(); } catch (e) { setError(`Couldn't ${label} memory: ${msg(e)}`); } finally { setBusy(null); }
  }
  const live = mem.value.filter(m => m.status !== "forgotten");
  const replacedCount = live.filter(m => m.superseded_by).length;
  const items = live.filter(m => showReplaced || !m.superseded_by).filter(m => matches(filter, memoryTrust(m)))
    .sort((a, b) => Number(!!a.superseded_by) - Number(!!b.superseded_by) || Number(b.pinned) - Number(a.pinned));
  const toggle = (id: string) => setOpen(o => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; });
  return <div className="commander-stack">
    {(error || mem.error) && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error || mem.error}</p>}
    <div className="commander-memory-filters">
      <div role="group" aria-label="Filter memories">{FILTERS.map(f => <button key={f.id} type="button" className="commander-chip" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}</div>
      {replacedCount > 0 && <label className="commander-check"><input type="checkbox" checked={showReplaced} onChange={e => setShowReplaced(e.target.checked)} />Show replaced ({replacedCount})</label>}
    </div>
    {!items.length && !mem.error && <p className="commander-empty">{live.length ? "No memories match this filter." : "Nothing remembered yet."}</p>}
    <ul className="commander-list">{items.map(m => {
      const trust = memoryTrust(m), expanded = open.has(m.id), canConfirm = !m.superseded_by && (trust === "unverified" || trust === "inferred" || trust === "source");
      return <li key={m.id} className="commander-memory" data-status={m.status} data-replaced={m.superseded_by ? "true" : undefined}>
        <div className="commander-memory-main">
          <div className="commander-memory-head">
            <span className="commander-chip" data-muted>{m.kind}</span>
            <span className="commander-chip commander-trust" data-trust={trust}>{TRUST_LABEL[trust]}</span>
            {m.status === "stale" && <span className="commander-chip" data-muted>stale</span>}
            {m.superseded_by && <span className="commander-chip" data-muted>Replaced</span>}
          </div>
          <p>{m.text}</p>
          <button type="button" className="commander-link" aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} source for memory: ${m.text}`} onClick={() => toggle(m.id)}>
            {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}Source
          </button>
          {expanded && <Details m={m} all={mem.value} />}
        </div>
        <div className="commander-card-actions">
          {canConfirm && <button type="button" className="commander-btn" data-variant="yes" disabled={busy === m.id} aria-label={`Confirm memory: ${m.text}`} onClick={() => void patch(m, { confirmed_by_owner: true }, "confirm")}>Confirm</button>}
          <button type="button" className="commander-btn" data-variant="ghost" aria-pressed={m.pinned} aria-label={`${m.pinned ? "Unpin" : "Pin"} memory: ${m.text}`} onClick={() => void patch(m, { pinned: !m.pinned })}><PinIcon pinned={m.pinned} size={13} />{m.pinned ? "Unpin" : "Pin"}</button>
          <button type="button" className="commander-btn" data-variant="no" aria-label={`Forget memory: ${m.text}`} onClick={() => void patch(m, { status: "forgotten" })}>Forget</button>
        </div>
      </li>;
    })}</ul>
  </div>;
}
