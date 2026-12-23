import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight } from "lucide-react";
import { Badge } from "@freddai/ui/components/badge";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import type { ExampleRestore } from "../scout-reducer";
import { bucketsAssignableTo } from "../model";
import type { Bucket, Decision, InflowCheck as InflowCheckData, Item, ItemPanelContext, ScoutState } from "../types";
import {
  checkGroups, checkTotals, groupByBucket, openCheckItems, noBucketItems, fmtTime, handledBuckets, pct, queueOf,
  waitingItems, workspaceStats, type CheckGroup, type HandledBucket,
} from "./inflow-model";
import { OrphanProposal, ProposalRow, ProposalToast, UndoButton } from "../proposals/ProposalParts";
import { actionChain, isStaleError, orphanProposals, type ProposalView } from "../proposals/proposals-model";
import type { ProposalsController } from "../proposals/useProposals";
import { FailedActions } from "./FailedActions";
import { approveWithoutProposal, bulkFailureText, classifyProposal, needsHostRun, retryNeedsCurrentSteps, watchRunningProposal, type ApproveRunApi } from "./approve-item";
import { MODE_ICON } from "../buckets/mode-icon";
import { MODE_NAME } from "../buckets/mode-model";
import { NoBucketList } from "./NoBucketList";
import { InflowSummary, SegBar } from "./InflowSummary";
import "./inflow.css";
import { sourceDisplayName } from "../source-display";

export interface InflowCheckProps {
  state: ScoutState;
  now: number;
  check: InflowCheckData;
  onOpenItem(ctx: ItemPanelContext): void;
  onDecision(itemId: string, action: Decision): void;
  /** "Not this bucket": moves the email to another bucket (null = no bucket), teaching both buckets. Resolves with an error message when it did not save. */
  /** `restore` (Undo only): put each bucket's example membership back exactly, instead of the normal negative/positive teaching. */
  onMoveItem?(itemId: string, fromBucketId: string, toBucketId: string | null, restore?: ExampleRestore[]): Promise<string | undefined>;
  onOpenBucket(bucketId: string): void;
  onEditBucket(bucketId: string): void;
  onFinish(): void;
  /** `scout_auto_undo` for an executed proposal (Training rows, Handled for you). The shell toasts and reloads. */
  onUndo?: (proposalId: string) => void;
  onAutomatic?: (bucketId: string) => void;
  automaticBlocker?: (bucketId: string) => string | undefined;
  /** Buckets the host runs as Baby monitor; their groups get a "Baby monitor" badge. */
  trainingBucketIds?: ReadonlySet<string>;
  /** Host proposals (scout_auto_*). When a card has one, it replaces the free-text "My call". */
  proposals?: ProposalsController;
  /** "Create bucket" in the "No bucket yet" list: opens the bucket drawer for the picked emails. Absent = no multi-select toolbar action. */
  onCreateBucket?(items: Item[]): void;
  /** Host client used to run a bucket's steps when a row without a proposal is approved. Absent = approve only marks the email done. */
  runApi?: ApproveRunApi;
}

export function InflowCheck(props: InflowCheckProps) {
  const { state, now, check, onFinish } = props;
  const groups = useMemo(() => checkGroups(state, check), [state, check]);
  const totals = checkTotals(state, check);
  // "To double-check" is the open Inflow set, the same number as "N left to check" and the Overview button.
  const c = { ...check.counts, toCheck: totals.left };
  const stats = useMemo(() => workspaceStats(state, check), [state, check]);
  const handled = useMemo(() => handledBuckets(state, check), [state, check]);
  const waiting = useMemo(() => waitingItems(state, check), [state, check]);
  const queue = useMemo(() => queueOf(groups), [groups]);
  const unowned = useMemo(() => noBucketItems(state, check), [state, check]);
  const pc = props.proposals;
  const orphans = useMemo(() => (pc ? orphanProposals(pc.proposals, new Set(state.items.items.map(i => i.id)), new Set(queue)) : []), [pc, state, queue]);
  const training = props.trainingBucketIds ?? new Set<string>();
  // Groups stay on screen after their last email is decided (rows keep their place and show the outcome); they go when the view closes.
  const [note, setNote] = useState<{ text: string; training: boolean } | undefined>();
  const kept = useRef(new Map<string, CheckGroup>());
  for (const g of groups) kept.current.set(g.key, g);
  const renderReview = (inTraining: boolean) => {
    // Items no bucket owns have their own "No bucket yet" section below.
    const inSection = (g: CheckGroup) => training.has(g.bucketId) === inTraining && (inTraining || !!g.bucket);
    const entries = [...kept.current.values()].filter(inSection);
    const unmatched = orphans.filter(p => training.has(p.bucket_id) === inTraining);
    const ids = [...new Set([...entries.map(g => g.bucketId), ...unmatched.map(p => p.bucket_id)])];
    const title = inTraining ? "Baby monitor" : "Needs review";
    return (
      <section aria-label={title} className="ifc-stack">
        <div className="ifc-calls-head">
          <h2 className="ifc-h2">{inTraining && <MODE_ICON.training size={16} aria-hidden="true" />}{title} <span className="ifc-count">{groups.filter(inSection).reduce((n, g) => n + g.items.length, 0) + unmatched.length}</span></h2>
        </div>
        {note?.training === inTraining && <div className="prp-batch" role="status" data-testid="move-note">{note.text}</div>}
        {ids.length === 0 && <div className="ifc-card ifc-empty">{inTraining ? "Nothing for the baby monitor to confirm." : "Nothing else needs review."}</div>}
        {ids.map((id, i) => {
          const bucket = state.buckets.buckets.find(b => b.id === id);
          const mine = entries.filter(g => g.bucketId === id);
          return <section key={id} className="ifc-stack" aria-label={bucket?.name ?? "Unsorted"}>
            {mine.length === 0 && <header className="ifc-calls-head"><h3 className="font-semibold">{bucket?.name ?? "Unsorted"}</h3></header>}
            {mine.map((g, j) => <GroupBlock key={g.key} {...props} group={g} defaultOpen={i === 0 && j === 0} queue={queue} onMoved={text => setNote(text ? { text, training: inTraining } : undefined)} />)}
            {unmatched.filter(p => p.bucket_id === id).map(p => <OrphanProposal key={p.id} proposal={p} controller={pc!} bucketName={bucket?.name} onOpenBucket={props.onOpenBucket} />)}
          </section>;
        })}
      </section>
    );
  };
  return (
    <div className="ifc" data-testid="inflow-check">
      <InflowSummary state={state} now={now} check={check} proposals={pc?.history} proposalsError={pc?.historyError} onOpenBucket={props.onOpenBucket} />
      <FailedActions state={state} controller={pc} runApi={props.runApi} isListed={id => queue.includes(id)} />

      <section aria-label="By workspace">
        <h2 className="ifc-section">By workspace <span className="ifc-muted">· {c.workspaces} workspaces · {c.sources} inboxes</span></h2>
        <div className="ifc-ws-grid">
          {stats.map(w => (
            <div key={w.workspace.id} className="ifc-card ifc-ws" data-testid={`ws-${w.workspace.id}`}>
              <div className="ifc-ws-top"><span className="ifc-dot" style={{ background: w.workspace.color }} /><strong className="ifc-ws-name">{w.workspace.name}</strong><span className="ifc-muted">{w.total} in</span></div>
              <SegBar parts={[{ cls: "handled", w: pct(w.handled, w.total) }, { cls: "waiting", w: pct(w.waiting, w.total) }, { cls: "check", w: pct(w.needYou, w.total) }]} />
              <div className="ifc-ws-line">{w.handled} handled · {w.waiting} waiting · <span className="ifc-orange">{w.needYou} need you</span></div>
              <div className="ifc-chips">{w.inboxes.map(p => <span key={p.id} className="ifc-chip">{p.name}</span>)}</div>
            </div>
          ))}
        </div>
      </section>

      {(state.items.unreadable ?? []).length > 0 && (
        <div className="ifc-card ifc-empty prp-error" role="alert" data-testid="unreadable-sources">
          {(state.items.unreadable ?? []).map(u => <div key={u.sourceId}>Couldn&apos;t read {state.items.sources.find(s => s.id === u.sourceId)?.account || u.sourceId}: {u.error}</div>)}
        </div>
      )}
      {pc?.loadError && <div className="ifc-card ifc-empty prp-error" role="alert">{pc.loadError}</div>}
      {renderReview(true)}
      {renderReview(false)}
      {unowned.length > 0 && (
        <section aria-label="No bucket yet" className="ifc-stack">
          <div className="ifc-calls-head">
            <h2 className="ifc-h2">No bucket yet <span className="ifc-count">{unowned.length}</span></h2>
            <span className="ifc-muted">No bucket owns these. Pick a few that belong together and make a bucket from them.</span>
          </div>
          <NoBucketList items={unowned} sources={state.items.sources} now={now} onOpenItem={props.onOpenItem} onCreateBucket={items => props.onCreateBucket?.(items)} />
        </section>
      )}
      {pc && <ProposalToast controller={pc} />}

      <section aria-label="Handled for you">
        <div className="ifc-calls-head">
          <h2 className="ifc-h2">Handled for you <span className="ifc-count">{handled.reduce((n, h) => n + h.items.length, 0)}</span></h2>
          <span className="ifc-muted">Every step is logged. Open any line to see how it was done.</span>
        </div>
        <div className="ifc-stack">
          {handled.map(h => <HandledRow key={h.bucketId} row={h} state={state} onEditBucket={props.onEditBucket} onOpenItem={props.onOpenItem} onUndo={props.onUndo} />)}
        </div>
      </section>

      <section aria-label="Waiting on others">
        <div className="ifc-card ifc-waiting">
          <h2 className="ifc-h2">Waiting on others <span className="ifc-count">{c.waiting}</span></h2>
          <div className="ifc-waiting-list">
            {[...groupByBucket(waiting)].map(([id, items]) => <div key={id}>
              <strong>{state.buckets.buckets.find(b => b.id === id)?.name ?? "Unsorted"}</strong>
              {items.map(item => <button type="button" className="ifc-link" key={item.id} onClick={() => props.onOpenItem({ itemId: item.id })}>{item.title}</button>)}
            </div>)}
          </div>
          <span className="ifc-muted ifc-nowrap">I nudge after 2 days</span>
        </div>
      </section>

      <footer className="ifc-footer">
        <div>
          <strong>{totals.left} left to check</strong>
          <div className="ifc-footer-sub">When you&apos;re done you get the wrap-up: what you checked, new bucket refinements, and what still needs review. Then your overview.</div>
        </div>
        <Button className="ifc-finish" onClick={onFinish}>Finish inflow <ArrowRight /></Button>
      </footer>
    </div>
  );
}

const ACTION_TEXT = (p: ProposalView | undefined, i: Item): string => (p ? actionChain(p) : i.myCall?.label ?? "");

/** "Not this bucket" menu: the other buckets (same workspace first) plus "No bucket". */
function MoveMenu({ buckets, workspaceId, label, disabled, onPick }: { buckets: Bucket[]; workspaceId: string; label: string; disabled?: boolean; onPick(bucketId: string | null): void }) {
  const rank = (b: Bucket) => (b.workspaceId === workspaceId ? 0 : b.workspaceId === null ? 1 : 2);
  const list = [...buckets].sort((a, b) => rank(a) - rank(b) || a.priority - b.priority);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" disabled={disabled}>{label}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="ifc-move-menu">
        <DropdownMenuLabel>Move to</DropdownMenuLabel>
        {list.map(b => <DropdownMenuItem key={b.id} onSelect={() => onPick(b.id)}>{b.name}</DropdownMenuItem>)}
        {list.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem onSelect={() => onPick(null)}>No bucket</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type BulkKind = "approve" | "skip" | "move";
interface Bulk { kind: BulkKind; done: number; total: number; failed: string[]; /** One reason per failed row, same order. */ reasons: string[]; /** Rows approved whose skill is still working. */ still: number; running: boolean; target?: string }
type Decided = { state: "ok" | "running" | "failed"; reason?: string };
/** One bucket = one checklist: every email is a row you can approve, skip or move out of the bucket, alone or in bulk. */
function GroupBlock({ group, state, check, queue, defaultOpen, trainingBucketIds, proposals: pc, runApi, onOpenItem, onDecision, onMoveItem, onUndo, onAutomatic, automaticBlocker, onOpenBucket, onMoved }: { group: CheckGroup; state: ScoutState; queue: string[]; defaultOpen: boolean; onMoved(note: string | undefined): void } & InflowCheckProps) {
  const { workspace: ws } = group;
  const training = !!trainingBucketIds?.has(group.bucketId);
  const blocker = automaticBlocker?.(group.bucketId);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [done, setDone] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [bulk, setBulk] = useState<Bulk | undefined>();
  /** Rows approved whose skill is still working ("Running: <skill>…"); cleared when the final state arrives. */
  const [running, setRunning] = useState<Record<string, string>>({});
  const watchers = useRef(new Set<() => void>());
  useEffect(() => { const w = watchers.current; return () => { w.forEach(c => c()); w.clear(); }; }, []);
  // Rows keep their place after a decision: the ids seen in this group stay until the email moves to another bucket.
  const seen = useRef<string[]>([]);
  const byId = new Map(state.items.items.map(i => [i.id, i] as const));
  seen.current = [...seen.current, ...group.items.map(i => i.id).filter(id => !seen.current.includes(id))];
  const rows = seen.current.map(id => byId.get(id)).filter((i): i is Item => !!i && (i.ownerBucketId ?? "") === group.bucketId);
  const stillOpen = new Set(openCheckItems(state, check).map(i => i.id));
  const DECIDED: Record<string, string> = { approve: "Approved", ignore: "Skipped", not_now: "Not now", suggest_automation: "Automation suggested" };
  // Local choice first, else what the check recorded (decided from the item panel, or a proposal that finished).
  /** A failed or partial proposal can be retried: it never reads as decided. */
  const retryable = (i: Item): boolean => { const st = propOf(i)?.state; return st === "failed" || st === "partial"; };
  const outcomeOf = (i: Item): string | undefined => running[i.id] ?? (retryable(i) ? undefined : done[i.id] ?? (stillOpen.has(i.id) ? undefined : DECIDED[check.decisions.find(d => d.itemId === i.id)?.action ?? ""] ?? "Handled"));
  const sourceOf = (i: Item) => state.items.sources.find(s => s.id === i.sourceId);
  const propOf = (i: Item) => pc?.byItem(i.id, i.ownerBucketId ?? "");
  const isOpen = (i: Item) => { const p = propOf(i); return !outcomeOf(i) && (!p || p.state === "pending" || retryable(i)) && !(p && pc?.card(p.id).busy); };
  const openRows = rows.filter(isOpen);
  const chosen = openRows.filter(i => selected.has(i.id));
  const allChosen = openRows.length > 0 && chosen.length === openRows.length;
  const busy = !!bulk?.running || !!(pc && pc.batch(group.key)?.running);
  const otherBuckets = state.buckets.buckets.filter(b => b.id !== group.bucketId && b.enabled && !b.suggested && b.suggestion?.status !== "dismissed");
  /** "Not this bucket" targets: only buckets covering the account of every email being moved. */
  const othersFor = (items: Item[]) => bucketsAssignableTo(items, otherBuckets);
  const actions = new Set(rows.map(i => ACTION_TEXT(propOf(i), i)).filter(Boolean));
  const doLine = actions.size === 1 ? `For each: ${[...actions][0]}` : actions.size > 1 ? "Scout's action is shown on each row" : group.bucket?.doText ? `For each: ${group.bucket.doText}` : "";
  const setErr = (id: string, msg?: string) => setErrors(e => { const n = { ...e }; if (msg) n[id] = msg; else delete n[id]; return n; });
  const deselect = (id: string) => setSelected(s => { const n = new Set(s); n.delete(id); return n; });

  const decide = async (i: Item, kind: "approve" | "skip"): Promise<Decided> => {
    const p = propOf(i);
    let ok = true;
    let why: string | undefined;
    let still: string | undefined;
    /** Only a row without a host proposal tracks its own running state; a row with one shows the proposal's state. */
    let track = false;
    /** A stale proposal is refused by the host ("Bucket changed since this was proposed"): an explicit Approve on its email runs the bucket's current steps for that one email instead. */
    // A failed/partial row whose bucket has changed since (a step was added) retries with the bucket's current steps, not the old plan.
    const currentSteps = kind === "approve" && (p?.state === "failed" || p?.state === "partial") && await retryNeedsCurrentSteps(runApi, p?.bucket_id, p);
    const viaProposal = !!p && !(kind === "approve" && (p.state === "stale" || currentSteps));
    let refused = false;
    if (p && viaProposal) {
      ok = await (kind === "approve" ? pc!.approve(p.id) : pc!.ignore(p.id));
      const res = kind === "approve" ? pc!.result?.(p.id) : undefined;
      // The list still showed it as pending but the host answers "Bucket changed since this was proposed": the owner's click stands, so run the bucket's current steps for this email (below).
      if (!ok && kind === "approve" && isStaleError(res?.error ?? "") && needsHostRun({ api: runApi, bucket: group.bucket, sample: state.sample })) { refused = true; ok = true; }
      else if (!ok) why = res?.error;
      else if (res?.proposal) {
        const o = classifyProposal(res.proposal);
        if (o.kind === "failed") { ok = false; why = o.error; } else if (o.kind === "running") still = o.skill;
      }
    }
    if (p && viaProposal && !refused) { /* the proposal's own card shows the outcome */ }
    else if (kind === "approve" && needsHostRun({ api: runApi, bucket: group.bucket, sample: state.sample })) {
      const r = await approveWithoutProposal({ api: runApi, bucket: group.bucket, item: i, sample: state.sample });
      ok = r.ok;
      void pc?.reload(); // the host filed/updated a proposal for this email: refresh so the failed-actions list and header reflect its latest state
      if (!r.ok) why = r.error;
      else if (r.running) {
        still = r.running.skill; track = true;
        const id = i.id;
        const status = runApi?.runStatus ? runApi : undefined;
        if (status) {
          const cancel = watchRunningProposal({ runStatus: status.runStatus! }, r.running.proposalId, o => {
            watchers.current.delete(cancel);
            if (o.kind === "timeout") { setRunning(m => ({ ...m, [id]: "Still running: check Activity" })); return; }
            setRunning(m => { const n = { ...m }; delete n[id]; return n; });
            if (o.kind === "done") { setDone(d => ({ ...d, [id]: "Approved" })); setErr(id); onDecision(id, "approve"); void pc?.reload(); } else if (o.kind === "failed") setErr(id, o.error);
          });
          watchers.current.add(cancel);
        } else onDecision(i.id, "approve");
      } else onDecision(i.id, "approve");
    } else onDecision(i.id, kind === "approve" ? "approve" : "ignore");
    if (ok && still) { if (track) setRunning(m => ({ ...m, [i.id]: `Running: ${still}\u2026` })); setErr(i.id); deselect(i.id); return { state: "running" }; }
    if (ok) { setDone(d => ({ ...d, [i.id]: kind === "approve" ? "Approved" : "Skipped" })); setErr(i.id); deselect(i.id); return { state: "ok" }; }
    setErr(i.id, why ?? `Could not ${kind === "approve" ? "approve" : "skip"} this email.`);
    return { state: "failed", reason: why };
  };
  const move = async (i: Item, to: string | null): Promise<boolean> => {
    const p = propOf(i);
    // A pending host proposal for the old bucket must not run: reject it first, and do not move if that fails. Sample data has nothing to reject.
    if (p && p.state === "pending" && pc && !pc.sample && !(await pc.ignore(p.id, { quiet: true }))) { setErr(i.id, "Could not cancel Scout's pending action, so the email was not moved."); return false; }
    const err = onMoveItem ? await onMoveItem(i.id, group.bucketId, to) : "This screen cannot move emails.";
    if (err) { setErr(i.id, `Could not move this email: ${err}`); return false; }
    deselect(i.id);
    return true;
  };
  const nameOf = (to: string | null) => (to ? state.buckets.buckets.find(b => b.id === to)?.name ?? "that bucket" : "No bucket");
  const moveOne = async (i: Item, to: string | null) => { if (await move(i, to)) onMoved(`Moved "${i.title}" to ${nameOf(to)}.`); };
  const runBulk = async (kind: BulkKind, to?: string | null) => {
    const todo = chosen;
    const failed: string[] = [];
    const reasons: string[] = [];
    let n = 0, still = 0;
    onMoved(undefined);
    setBulk({ kind, done: 0, total: todo.length, failed, reasons, still, running: true });
    for (const i of todo) {
      let d: Decided;
      if (kind === "move") d = (await move(i, to ?? null)) ? { state: "ok" } : { state: "failed", reason: errors[i.id] };
      else d = await decide(i, kind);
      if (d.state === "ok") n += 1; else if (d.state === "running") still += 1; else { failed.push(i.title); reasons.push(d.reason ?? ""); }
      setBulk({ kind, done: n, total: todo.length, failed: [...failed], reasons: [...reasons], still, running: n + still + failed.length < todo.length, target: kind === "move" ? nameOf(to ?? null) : undefined });
    }
    if (kind === "move" && n > 0) onMoved(`Moved ${n} ${n === 1 ? "email" : "emails"} to ${nameOf(to ?? null)}${failed.length ? `, ${failed.length} failed: ${failed.join(", ")}` : ""}.`);
  };
  const VERB = { approve: ["Approving", "Approved"], skip: ["Skipping", "Skipped"], move: ["Moving", "Moved"] } as const;
  const batch = pc?.batch(group.key);
  if (rows.length === 0) return null;
  return (
    <Collapsible className="ifc-group" testId={`group-${group.key}`} defaultOpen={defaultOpen} head={<>
      <span className="ifc-code">{group.bucket?.code ?? "--"}</span>
      <span className="ifc-handled-text">
        <strong className="ifc-group-name">{group.bucket?.name ?? "Unsorted"}</strong>
        <span className="ifc-muted ifc-group-scope"><span className="ifc-dot" style={{ background: ws?.color }} />{ws?.name}</span>
      </span>
      {training && <Badge variant="outline" data-testid="training-badge"><MODE_ICON.training size={12} aria-hidden="true" />{MODE_NAME.training}</Badge>}
      <span className="ifc-count">{openRows.length}</span>
    </>}>
      {doLine && <div className="ifc-muted ifc-doline" data-testid="do-line">{doLine}</div>}
      <div className="ifc-group-head" role="toolbar" aria-label={`${group.bucket?.name ?? "Unsorted"} actions`}>
        <label className="ifc-selectall"><input type="checkbox" aria-label="Select all" checked={allChosen} disabled={openRows.length === 0 || busy} onChange={e => setSelected(e.target.checked ? new Set(openRows.map(i => i.id)) : new Set())} /> Select all</label>
        {chosen.length > 0 && <>
          <Button size="sm" disabled={busy} onClick={() => void runBulk("approve")}>{chosen.every(retryable) ? "Retry" : "Approve"} ({chosen.length})</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void runBulk("skip")}>Skip ({chosen.length})</Button>
          <MoveMenu buckets={othersFor(chosen)} workspaceId={group.workspaceId} label={`Not this bucket (${chosen.length})`} disabled={busy} onPick={to => void runBulk("move", to)} />
        </>}
        <span className="ifc-spacer" />
        {group.bucket && <button type="button" className="ifc-link" onClick={() => onOpenBucket(group.bucketId)}>Open bucket →</button>}
        {training && group.bucket && onAutomatic && <>
          <Button size="sm" variant="outline" disabled={!!blocker} onClick={() => onAutomatic(group.bucketId)}>Switch to Automatic</Button>
          {blocker && <span className="ifc-muted">{blocker}</span>}
        </>}
      </div>
      {bulk && <div className={`prp-batch${!bulk.running && bulk.failed.length ? " prp-error" : ""}`} role={!bulk.running && bulk.failed.length ? "alert" : "status"} data-testid="bulk-progress">
        {bulk.running ? `${VERB[bulk.kind][0]} ${bulk.done + bulk.still + bulk.failed.length + 1} of ${bulk.total}`
          : `${VERB[bulk.kind][1]} ${bulk.done} of ${bulk.total}${bulk.target ? ` to ${bulk.target}` : ""}${bulk.still ? `, ${bulk.still} still running` : ""}${bulk.failed.length ? `, ${bulkFailureText(bulk.failed, bulk.reasons)}` : ""}`}
      </div>}
      {batch && <div className={`prp-batch${batch.error ? " prp-error" : ""}`} role={batch.error ? "alert" : "status"}>{batch.error ?? `Approved ${batch.done} of ${batch.total}`}</div>}
      <div className="ifc-card ifc-training-rows" data-testid={`rows-${group.key}`}>
        {rows.map(i => {
          const p = propOf(i);
          const account = sourceOf(i)?.account || sourceOf(i)?.label || i.sourceId;
          return <ProposalRow key={i.id} proposal={p} controller={pc} testId={p ? undefined : `review-row-${i.id}`}
            title={i.title} sender={i.from?.name ?? i.from?.email} meta={`${account} · ${fmtTime(i.receivedAt)}`} confidence={i.confidence}
            action={ACTION_TEXT(p, i) || undefined} stopReason={i.stoppedFor} done={outcomeOf(i)} error={errors[i.id]}
            selected={selected.has(i.id)} onSelect={on => setSelected(s => { const n = new Set(s); if (on) n.add(i.id); else n.delete(i.id); return n; })}
            onOpen={() => onOpenItem({ itemId: i.id, queue })} onUndo={onUndo} disabled={busy}
            onApprove={() => void decide(i, "approve")} onSkip={() => void decide(i, "skip")}
            menu={<MoveMenu buckets={othersFor([i])} workspaceId={group.workspaceId} label="Not this bucket" disabled={busy} onPick={to => void moveOne(i, to)} />} />;
        })}
      </div>
    </Collapsible>
  );
}

/** Card with a clickable header that toggles the body; shared by handled and review groups. */
function Collapsible({ testId, className, defaultOpen = false, head, children }: { testId: string; className?: string; defaultOpen?: boolean; head: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={`ifc-card ifc-handled${className ? ` ${className}` : ""}`} data-testid={testId}>
      <button type="button" className="ifc-handled-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {head}
        {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </button>
      {open && <div className="ifc-handled-body">{children}</div>}
    </div>
  );
}

function HandledRow({ row, state, onEditBucket, onOpenItem, onUndo }: { row: HandledBucket; state: ScoutState; onEditBucket(id: string): void; onOpenItem(ctx: ItemPanelContext): void; onUndo?: (proposalId: string) => void }) {
  const [all, setAll] = useState(false);
  const [openItem, setOpenItem] = useState<string | null>(null);
  const b = row.bucket;
  const shown = all ? row.items : row.items.slice(0, 3);
  return (
    <Collapsible testId={`handled-${row.bucketId}`} head={<>
      <span className="ifc-code">{b?.code ?? "--"}</span>
      <span className="ifc-handled-text">
        <strong>{b?.name ?? "Unsorted"}</strong>
        <span className="ifc-muted ifc-ellipsis">{b?.whenText ? `WHEN ${b.whenText}` : ""}{b?.doText ? `  DO ${b.doText}` : ""}</span>
      </span>
      <span className="ifc-outcomes ifc-ellipsis">{row.summary}</span>
      <span className="ifc-big">{row.items.length}</span>
    </>}>
      {shown.map(item => (
        <HandledItem key={item.id} item={item} state={state} open={openItem === item.id} onToggle={() => setOpenItem(o => (o === item.id ? null : item.id))} onEditBucket={onEditBucket} onOpenItem={onOpenItem} onUndo={onUndo} bucketName={b?.name ?? ""} />
      ))}
      {!all && row.items.length > 3 && <button type="button" className="ifc-link" onClick={() => setAll(true)}>{row.items.length - 3} more in {b?.name}</button>}
    </Collapsible>
  );
}

function HandledItem({ item, state, open, onToggle, onEditBucket, onOpenItem, onUndo, bucketName }: { item: Item; state: ScoutState; open: boolean; onToggle(): void; onEditBucket(id: string): void; onOpenItem(ctx: ItemPanelContext): void; onUndo?: (proposalId: string) => void; bucketName: string }) {
  const source = state.items.sources.find(s => s.id === item.sourceId);
  const steps = item.run?.steps ?? [];
  return (
    <div className="ifc-hitem">
      <div className="ifc-hitem-row">
        <input type="checkbox" aria-label={`Select ${item.title}`} />
        <button type="button" className="ifc-hitem-btn" aria-expanded={open} onClick={onToggle}>
          <span className="ifc-hitem-title">{item.title}</span>
          <span className="ifc-green ifc-ellipsis">{item.run?.outcome ?? item.autoRun?.text ?? "Handled"}</span>
          <span className="ifc-muted ifc-nowrap">{source ? sourceDisplayName(source) : item.sourceId} · {fmtTime(item.receivedAt)}</span>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {item.proposalId && onUndo && <UndoButton item={item} onUndo={onUndo} className="ifc-link ifc-undo" />}
      </div>
      {open && (
        <div className="ifc-log">
          <div className="ifc-eyebrow">How this was handled · Bucket · {bucketName}</div>
          <ol className="ifc-steps">
            {steps.map((s, i) => (
              <li key={s.order} className="ifc-step">
                <Check size={14} className="ifc-green" aria-hidden />
                <span className="ifc-step-n">{String(i + 1).padStart(2, "0")}</span>
                <span className="ifc-step-label">{s.label}</span>
                {s.tool && <span className="ifc-chip">{s.tool}</span>}
                {s.at != null && <span className="ifc-muted ifc-nowrap">{fmtTime(s.at)}</span>}
              </li>
            ))}
          </ol>
          <div className="ifc-log-foot">
            <span className="ifc-muted">Needs follow-through&nbsp; {item.followThrough ? "On" : "Off, so it closed itself"}</span>
            <span className="ifc-spacer" />
            {item.draft && <Button size="sm" variant="outline" onClick={() => onOpenItem({ itemId: item.id })}>View sent reply</Button>}
            {item.ownerBucketId && <Button size="sm" variant="ghost" onClick={() => onEditBucket(item.ownerBucketId!)}>Edit bucket rule</Button>}
          </div>
        </div>
      )}
    </div>
  );
}
