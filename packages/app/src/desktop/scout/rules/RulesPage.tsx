import { useCallback, useMemo, useRef, useState } from "react";
import type { Bucket, ScoutState } from "../types";
import type { ScoutAuto } from "../buckets/auto-model";
import type { ProposalView } from "../proposals/proposals-model";
import { approveSuggestion, dismissSuggestion } from "../buckets/bucket-model";
import type { NotifyFn } from "../toasts";
import { RulesBucketList } from "./RulesBucketList";
import { RulesBucketEditor } from "./RulesBucketEditor";
import type { SuggestOutcome } from "../suggest-settings";
import { isPendingSuggestion, liveBuckets, pendingSuggestions, recentItemsFor } from "./rules-model";
import { useInboxScope } from "../InboxFilter";
import { inboxMatchesBucket } from "../inbox-filter";
import "./rules.css";

export interface RulesPageProps {
  /** Opens an example email in the item panel (full thread). */
  onOpenItem?: (itemId: string) => void;
  state: ScoutState;
  auto?: ScoutAuto;
  /** Host proposals (pending ones matter): the bucket editor shows a waiting note update. */
  proposals?: ProposalView[];
  selectedId?: string;
  onSelect(bucketId: string | undefined): void;
  /** Creates a bucket (the old list's creation path) and selects it. */
  onNew(): void;
  /** Writes the bucket through the Scout store. Resolves to an error message, or undefined once saved. */
  onSave(bucket: Bucket): Promise<string | undefined>;
  /** Deletes the bucket (host first, then the Scout store). Resolves to an error message, or undefined once deleted. */
  onDelete?(bucket: Bucket): Promise<string | undefined>;
  /** "Suggest new buckets": the Find suggestions button, and the plain last-checked line. Suggestions run only when clicked. Absent = no suggestion controls. */
  /** Reports results and failures in the app-level toast stack (Undo actions included). */
  notify: NotifyFn;
  /** Freddai agent accounts, passed to the bucket editor to label where each source comes from. */
  accounts?: { id: string; name: string; provider: string }[];
  /** Reloads Scout state from disk (after a manual run). */
  onReload?(): void | Promise<void>;
  /** Opens the to-check list (Inflow) where Baby monitor proposals are approved. */
  onOpenInflow?(): void;
  /** Opens Scout's Sources page (the editor's "no active sources" warning links to it). */
  onOpenSources?(): void;
  /** Opens Settings > Scout model (shown beside the "no rules and no Scout model" warning). */
  onOpenScoutModel?(): void;
  suggest?: { lastRunAt?: number; now: number; onFind(): Promise<SuggestOutcome> };
  /** Runs a mail sync (offered when a bucket's inboxes have no mail yet). Absent = no sync button. */
  onSync?(): void;
  syncing?: boolean;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function RulesPage({ state, auto, proposals, selectedId, onSelect, onNew, onSave, onDelete, suggest, notify, accounts, onReload, onOpenInflow, onOpenSources, onOpenScoutModel, onOpenItem, onSync, syncing }: RulesPageProps) {
  const [finding, setFinding] = useState(false);
  const toast = notify;

  const all = state.buckets.buckets;
  const { selected: inbox } = useInboxScope();
  /** The open bucket stays open when a newly picked inbox does not cover it (the list is filtered, the editor and its unsaved edits are not). With none open, the first bucket of the list. */
  const bucket = all.find(b => b.id === selectedId) ?? pendingSuggestions(state).find(b => inboxMatchesBucket(inbox, b)) ?? liveBuckets(state).find(b => inboxMatchesBucket(inbox, b));
  const items = useMemo(() => (bucket ? recentItemsFor(state, bucket) : []), [state, bucket]);

  /** Saves and reports any failure loudly (toast + console). Returns true on success. */
  const save = useCallback(async (next: Bucket, what: string): Promise<boolean> => {
    let err: string | undefined;
    try { err = await onSave(next); } catch (e) { err = errMsg(e); }
    if (err) {
      console.error("scout-rules.save_failed", { bucketId: next.id, what, message: err });
      toast({ error: true, title: `Could not ${what}`, body: err });
      return false;
    }
    return true;
  }, [onSave, toast]);

  /** Runs detection now and reports the result in a toast. Errors also go to console.error. */
  const find = useCallback(async () => {
    if (!suggest || finding) return;
    setFinding(true);
    try {
      const r = await suggest.onFind();
      if (r.kind === "error") {
        console.error("scout-rules.suggest_failed", { message: r.message });
        toast({ error: true, title: "Could not look for suggestions", body: r.message });
      } else if (r.kind === "done" && r.count > 0) toast({ title: `Found ${r.count} new suggestion${r.count === 1 ? "" : "s"}`, body: "They are in the Suggested group." });
      else toast({ title: "No new patterns in the last 7 days", body: r.kind === "done" && r.note ? r.note : "Nothing repeated enough to suggest a bucket." });
    } catch (e) {
      console.error("scout-rules.suggest_failed", e);
      toast({ error: true, title: "Could not look for suggestions", body: errMsg(e) });
    } finally { setFinding(false); }
  }, [suggest, finding, toast]);

  const edit = useCallback((next: Bucket) => { void save(next, "save the bucket"); }, [save]);

  const approve = async () => {
    if (!bucket || !isPendingSuggestion(bucket)) return;
    const before = bucket;
    if (!(await save(approveSuggestion(before), "approve the bucket"))) return;
    if (!auto) { toast({ title: `${before.name} added to your buckets`, body: "Sample data: Baby monitor was not started." }); return; }
    const r = await auto.activate(before.id, "training");
    if (!r.ok) {
      console.error("scout-rules.activate_failed", { bucketId: before.id, mode: "training", message: r.message });
      toast({ error: true, title: `${before.name} was added but Baby monitor did not start`, body: r.message });
      return;
    }
    toast({
      title: `${before.name} added to your buckets · Baby monitor is on`, body: "Nothing changes until you approve what it proposes.",
      action: { label: "Undo", onClick: () => void undo(before) },
    });
  };
  const undo = async (before: Bucket) => {
    if (!(await save(before, "undo the approval"))) return;
    const r = await auto?.activate(before.id, "draft");
    if (r && !r.ok) { console.error("scout-rules.undo_failed", { bucketId: before.id, message: r.message }); toast({ error: true, title: "Could not move it back to draft", body: r.message }); }
  };
  const dismiss = async () => {
    if (!bucket) return;
    if (await save(dismissSuggestion(bucket), "dismiss the suggestion")) onSelect(undefined);
  };

  /** Resolves to an error (shown in the editor's danger zone), or undefined after selecting the next bucket and toasting. */
  const remove = async (b: Bucket): Promise<string | undefined> => {
    if (!onDelete) return "Deleting is not available here.";
    const order = liveBuckets(state).map(x => x.id);
    const at = order.indexOf(b.id);
    const next = order[at + 1] ?? order[at - 1];
    let err: string | undefined;
    try { err = await onDelete(b); } catch (e) { err = errMsg(e); }
    if (err) { console.error("scout-rules.delete_failed", { bucketId: b.id, message: err }); return err; }
    onSelect(next);
    toast({ title: `${b.name} deleted`, body: "Its pending proposals were dropped." });
    return undefined;
  };

  return (
    <div className="rl" data-testid="rules-page">
      <RulesBucketList state={state} selectedId={bucket?.id} auto={auto} onSelect={onSelect} onNew={onNew}
        suggest={suggest && { lastRunAt: suggest.lastRunAt, now: suggest.now, finding, onFind: () => void find() }} />
      <main className="rl-centre">
        <div className="rl-body">
          <div className="rl-config">
            {bucket ? (
              <RulesBucketEditor key={bucket.id} accounts={accounts} state={state} bucket={bucket} auto={auto} proposals={proposals} onChange={edit} onApprove={() => void approve()} onDismiss={() => void dismiss()} onDelete={onDelete ? remove : undefined} onRunFinished={onReload} onReviewProposals={onOpenInflow} onOpenSources={onOpenSources} onOpenScoutModel={onOpenScoutModel}
                sampleData={{ items, onOpenItem, onSync, syncing }} />
            ) : <p className="rl-empty">Select a bucket, or create one.</p>}
          </div>
        </div>
      </main>
    </div>
  );
}
