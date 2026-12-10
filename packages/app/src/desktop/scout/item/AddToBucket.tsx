import { FolderPlus, Loader2, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import { scoutAutoApi, type Proposal, type ScoutAutoApi } from "../auto-api";
import { bucketCoversSource } from "../model";
import { BucketBadge } from "../buckets/BucketBadge";
import { enabledSteps, msg, runBucketOnItems, sendingSteps, stepKind, VERB, type RunProgress } from "../rules/run-bucket";
import type { Bucket, Item, Source } from "../types";

const GERUND: Record<string, string> = { archive: "Archiving", delete: "Moving to Trash", label: "Labelling", unsubscribe: "Unsubscribing", draft_reply: "Drafting a reply", create_task: "Adding a task", update_note: "Updating the note", send: "Sending", forward: "Forwarding" };
const SEND_VERB: Record<string, string> = { send: "send email", forward: "forward email", reply_send: "send replies", "reply-send": "send replies" };
const DID: Record<string, string> = { ...VERB, send: "sent", forward: "forwarded" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Buckets this email can be added to: real ones (not pending or dismissed suggestions) that may act on the email's account. Adding runs the bucket's steps through the host's strict guard, so unscoped and foreign-account buckets are never offered. */
export const addableBuckets = (all: Bucket[], item: Pick<Item, "id" | "sourceId">) => all.filter(b => !b.suggested && b.suggestion?.status !== "dismissed" && bucketCoversSource(b, item.sourceId));
const stepSummary = (b: Bucket) => enabledSteps(b).map(s => s.label).join(" · ") || "No steps";

type Phase =
  | { name: "idle" }
  | { name: "working"; bucket: Bucket; text: string }
  | { name: "confirm"; bucket: Bucket }
  | { name: "done"; text: string; tone: "ok" | "warn"; proposal?: Proposal }
  | { name: "undoing" }
  | { name: "error"; text: string };

export interface AddToBucketProps {
  item: Item;
  buckets: Bucket[];
  source?: Source;
  api?: ScoutAutoApi;
  /** False in the browser / with sample data: the email is still added as an example. */
  hostAvailable?: boolean;
  /** Adds the email as a positive example and sets its owner bucket, then resolves with the save error (if any). */
  onAdd(bucketId: string): Promise<string | undefined>;
  /** "New bucket from this email". */
  onNewBucket(): void;
  /** Reload Scout from disk after a run or undo. */
  onFinished?(): void | Promise<void>;
  /** Go to the next email of the review queue; undefined on the last one. */
  onAdvance?(): void;
  /** Called when a run finished with something undoable, so the app can keep an Undo toast alive after the panel moves to the next email. */
  onResult?(r: { text: string; proposal: Proposal }): void;
  /** Bumped by the panel's "b" shortcut. */
  openRequest?: number;
  advanceDelayMs?: number;
}

/** "Add to bucket": picks a bucket, records the email as its example and runs the bucket's steps on it (same path as Run now). */
export function AddToBucket({ item, buckets, source, api = scoutAutoApi, hostAvailable = true, onAdd, onNewBucket, onFinished, onAdvance, onResult, openRequest = 0, advanceDelayMs = 1000 }: AddToBucketProps) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [phase, setPhase] = useState<Phase>({ name: "idle" });
  const rootRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  const list = useMemo(() => addableBuckets(buckets, { id: item.id, sourceId: item.sourceId }), [buckets, item.id, item.sourceId]);
  const shown = useMemo(() => list.filter(b => b.name.toLowerCase().includes(q.trim().toLowerCase())), [list, q]);
  const busy = phase.name === "working" || phase.name === "undoing";

  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(timer.current); }; }, []);
  useEffect(() => { if (openRequest > 0) { setQ(""); setOpen(true); } }, [openRequest]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const set = (p: Phase) => { if (alive.current) setPhase(p); };
  const reload = async () => { try { await onFinished?.(); } catch (e) { console.error("scout-add-to-bucket.reload_failed", { message: msg(e) }); set({ name: "error", text: `Could not reload Scout: ${msg(e)}` }); return false; } return true; };

  const run = async (bucket: Bucket) => {
    const label = (p: RunProgress) => (p.name === "note" ? `Adding to ${bucket.name}… Updating the note…` : `Adding to ${bucket.name}…${p.name === "running" ? ` ${enabledSteps(bucket).map(s => GERUND[s.kind]).filter(Boolean).join(", ")}…` : ""}`);
    const accounts = source?.account ? [source.account] : [];
    set({ name: "working", bucket, text: `Adding to ${bucket.name}…` });
    const r = await runBucketOnItems({ api, bucket, targets: [item], accounts, logPrefix: "scout-add-to-bucket", onProgress: p => set({ name: "working", bucket, text: label(p) }) });
    if (!alive.current) return;
    if (!r.started) { set({ name: "error", text: `Added to ${bucket.name} as an example, but it did not run: ${r.error}` }); return; }
    const row = r.rows[0];
    const problems = [...r.noteLines.filter(l => l.tone === "error").map(l => l.text), ...(row?.kind === "error" ? row.lines : []), ...(r.error ? [r.error] : [])];
    if (problems.length) { await reload(); set({ name: "error", text: `Added to ${bucket.name}, but: ${problems.join("; ")}` }); return; }
    const did = (row?.proposal?.results ?? []).filter(s => s.state === "executed").map(s => cap(DID[stepKind(bucket, row!.proposal, s.step_id)] ?? stepKind(bucket, row!.proposal, s.step_id)));
    const notes = r.noteLines.filter(l => l.tone === "ok" && l.text.startsWith("Note ")).length ? ["Note updated"] : [];
    const warn = row?.kind === "warn" ? row.lines : [];
    const ok = await reload();
    if (!ok) return;
    const text = [`Added to ${bucket.name}`, ...notes, ...did, ...warn].join(" · ");
    const undoable = row?.proposal?.undoable ? row.proposal : undefined;
    set({ name: "done", text, tone: warn.length ? "warn" : "ok", proposal: undoable });
    if (undoable) onResult?.({ text, proposal: undoable });
    if (!warn.length && onAdvance) timer.current = setTimeout(() => { if (alive.current) onAdvance(); }, advanceDelayMs);
  };

  const pick = async (bucket: Bucket) => {
    setOpen(false); setQ(""); clearTimeout(timer.current);
    set({ name: "working", bucket, text: `Adding to ${bucket.name}…` });
    let err: string | undefined;
    try { err = await onAdd(bucket.id); } catch (e) { err = msg(e); }
    if (err) { console.error("scout-add-to-bucket.add_failed", { bucketId: bucket.id, itemId: item.id, message: err }); set({ name: "error", text: `Could not add to ${bucket.name}: ${err}` }); return; }
    if (!hostAvailable) { set({ name: "done", text: "Added as example · running needs the Scout app", tone: "warn" }); return; }
    if (sendingSteps(bucket).length) { set({ name: "confirm", bucket }); return; }
    await run(bucket);
  };

  const undo = async (proposal: Proposal) => {
    clearTimeout(timer.current);
    set({ name: "undoing" });
    try { await api.undo(proposal.id); } catch (e) { console.error("scout-add-to-bucket.undo_failed", { proposal: proposal.id, message: msg(e) }); set({ name: "error", text: `Could not undo: ${msg(e)}` }); return; }
    if (await reload()) set({ name: "done", text: "Undone · back in your inbox", tone: "ok" });
  };

  const sendText = (b: Bucket) => sendingSteps(b).map(s => SEND_VERB[s.kind] ?? s.label).filter((v, i, a) => a.indexOf(v) === i).join(" and ");

  return (
    <span className="sit-atb" ref={rootRef} data-testid="add-to-bucket">
      <Button type="button" size="xs" variant="outline" aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={() => { setQ(""); setOpen(o => !o); }}><FolderPlus size={12} aria-hidden="true" />Add to bucket</Button>
      {open && (
        <div className="sit-atb-pop" role="menu" aria-label="Add to bucket" onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } }}>
          <label className="sit-atb-search"><Search size={13} aria-hidden="true" /><input autoFocus type="search" placeholder="Search buckets" aria-label="Search buckets" value={q} onChange={e => setQ(e.target.value)} /></label>
          <ul className="sit-atb-list">
            {shown.map(b => (
              <li key={b.id}>
                <button type="button" role="menuitem" className="sit-atb-opt" onClick={() => void pick(b)}>
                  <BucketBadge bucket={b} size={26} />
                  <span className="sit-atb-txt"><b>{b.name}</b><span className="sit-muted">{stepSummary(b)}</span></span>
                  {item.ownerBucketId === b.id && <span className="sit-muted sit-atb-cur">Current</span>}
                </button>
              </li>
            ))}
            {shown.length === 0 && <li className="sit-muted sit-atb-empty">{list.length ? "No bucket matches." : buckets.some(b => !b.suggested) ? "No buckets cover this email's account." : "No buckets yet."}</li>}
          </ul>
          <button type="button" role="menuitem" className="sit-atb-opt sit-atb-new" onClick={() => { setOpen(false); onNewBucket(); }}><Plus size={14} aria-hidden="true" />New bucket from this email</button>
        </div>
      )}
      {phase.name === "working" && <span className="sit-atb-status" role="status" data-testid="add-to-bucket-status"><Loader2 size={13} className="sit-atb-spin" aria-hidden="true" />{phase.text}</span>}
      {phase.name === "undoing" && <span className="sit-atb-status" role="status" data-testid="add-to-bucket-status"><Loader2 size={13} className="sit-atb-spin" aria-hidden="true" />Undoing…</span>}
      {phase.name === "done" && (
        <span className={`sit-atb-status${phase.tone === "warn" ? " sit-atb-warn" : ""}`} role="status" data-testid="add-to-bucket-status">
          {phase.text}
          {phase.proposal && <> · <button type="button" className="sit-link" onClick={() => void undo(phase.proposal!)}>Undo</button></>}
        </span>
      )}
      {phase.name === "error" && <span className="sit-atb-status sit-atb-err" role="alert" data-testid="add-to-bucket-status">{phase.text}</span>}
      {phase.name === "confirm" && (
        <span className="sit-atb-confirm" role="group" aria-label="Confirm run" data-testid="add-to-bucket-confirm">
          <span>{phase.bucket.name} will also {sendText(phase.bucket)}. Run now?</span>
          <Button type="button" size="sm" onClick={() => void run(phase.bucket)}>Run</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => set({ name: "done", text: `Added to ${phase.bucket.name} · not run`, tone: "ok" })}>Just add</Button>
        </span>
      )}
    </span>
  );
}
