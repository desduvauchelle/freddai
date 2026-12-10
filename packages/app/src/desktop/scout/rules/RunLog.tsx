import { useCallback, useEffect, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import type { Item } from "../types";
import { scoutAutoApi, type NotePass, type Proposal, type ScoutAutoApi } from "../auto-api";
import { evid, howRan, notePassView, resultOutcome, stepKindOf, WAITING } from "./run-log-model";
import { isNoteProposal, stepSummary } from "../proposals/proposals-model";

const PAGE = 20;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface RunLogProps {
  bucketId: string;
  items: Item[];
  api?: ScoutAutoApi;
  /** Bump to reload (after a Run now). */
  refreshKey?: number;
  /** Called after an undo from this log. */
  onUndone?(): void;
  /** The tab above already says "Activity". */
  hideHeading?: boolean;
}

function stepLines(p: Proposal): { text: string; tone?: "warn" | "bad" }[] {
  return p.results.map(r => {
    const k = stepKindOf(p, r.step_id);
    const o = resultOutcome(r, k, p.undone_at);
    if (o.state === "done") return { text: `✓ ${stepSummary(p.actions.find(a => a.step_id === r.step_id) ?? { kind: k, args: null }, r) ?? k}` };
    if (o.state === "undone") return { text: `↺ ${k} undone` };
    if (o.note) return { text: `⚠ ${o.note}`, tone: "warn" as const };
    if (o.state === "failed") return { text: `✗ ${k}: ${o.error}`, tone: "bad" as const };
    return { text: `— ${k} skipped` };
  });
}

/** Activity log of what this bucket has done, newest first, so the owner can double check. */
export function RunLog({ bucketId, items, api = scoutAutoApi, refreshKey = 0, onUndone, hideHeading }: RunLogProps) {
  const [list, setList] = useState<Proposal[] | undefined>();
  const [passes, setPasses] = useState<NotePass[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [shown, setShown] = useState(PAGE);
  const [busy, setBusy] = useState<string | undefined>();

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const [r, np] = await Promise.all([api.proposals({ bucket_id: bucketId }), api.notePasses({ bucket_id: bucketId })]);
      setList([...r.proposals].sort((a, b) => b.created_at - a.created_at));
      setPasses(np.passes);
    } catch (e) {
      console.error("scout-run-log.load_failed", { bucketId, message: msg(e) });
      setError(msg(e));
    }
  }, [api, bucketId]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const undo = async (p: Proposal) => {
    setBusy(p.id); setError(undefined);
    try { await api.undo(p.id); onUndone?.(); await load(); }
    catch (e) { console.error("scout-run-log.undo_failed", { proposal: p.id, message: msg(e) }); setError(`Could not undo: ${msg(e)}`); }
    finally { setBusy(undefined); }
  };

  return (
    <section className="rl-section rl-log" aria-label="Activity" data-testid="run-log">
      {!hideHeading && <h3 className="rl-section-h">Activity</h3>}
      {error && (
        <div className="rl-log-err" role="alert"><span>{error}</span><Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button></div>
      )}
      {!list && !error && <p className="rl-muted">Loading…</p>}
      {list && list.length === 0 && passes.length === 0 && <p className="rl-muted" data-testid="run-log-empty">Nothing has run yet.</p>}
      {passes.length > 0 && (
        <ul className="rl-log-list" aria-label="Note updates">
          {passes.slice(0, shown).map(n => (
            <li key={`${n.thread}-${n.at}`} className="rl-log-item" data-testid={`log-note-${n.thread}`}>
              <div className="rl-log-head"><span className="rl-muted">{new Date(n.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span></div>
              <span className="rl-muted">Note pass</span>
              <div className="rl-log-steps"><span>{notePassView(n, list).text}</span></div>
            </li>
          ))}
        </ul>
      )}
      {list && list.length > 0 && (
        <ul className="rl-log-list">
          {list.slice(0, shown).map(p => {
            const it = items.find(i => i.id === p.item_id);
            const noteUpdate = isNoteProposal(p);
            const sender = noteUpdate ? "Note update" : it ? (it.from?.name ?? it.from?.email ?? "Unknown sender") : (evid(p, "From") ?? "Unknown sender");
            const subject = noteUpdate ? "Proposed note update" : it?.title ?? evid(p, "Subject") ?? p.item_id;
            return (
              <li key={p.id} className="rl-log-item" data-testid={`log-row-${p.id}`}>
                <div className="rl-log-head">
                  <span className="rl-muted">{new Date(p.created_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span>
                  <span className="rl-log-who">{sender}</span><span className="rl-muted">{subject}</span>
                </div>
                <span className="rl-muted">{WAITING.has(p.state) || p.held_reason ? "Waiting for your OK" : howRan(p)}</span>
                {!WAITING.has(p.state) && (
                  <div className="rl-log-steps">{stepLines(p).map((l, i) => <span key={i} className={l.tone ? `rl-log-${l.tone}` : undefined}>{l.text}</span>)}</div>
                )}
                {p.undoable && !p.undone_at && <div><Button size="sm" variant="outline" disabled={busy === p.id} onClick={() => void undo(p)}>Undo</Button></div>}
              </li>
            );
          })}
        </ul>
      )}
      {list && list.length > shown && <div><Button size="sm" variant="ghost" onClick={() => setShown(s => s + PAGE)}>Show more</Button></div>}
    </section>
  );
}
