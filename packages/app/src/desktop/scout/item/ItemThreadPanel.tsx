import { Bell, Calendar, ChevronLeft, ChevronRight, GitPullRequest, Info, Mail, MessageSquare, Pencil, StickyNote, Sparkles, SquareCheck, User, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import type { Bucket, Decision, Item, ItemPanelContext, ItemType, Source, Workspace } from "../types";
import { dateTimeText, emailMeta, headerLines } from "./header";
import { ItemChat, type ItemChatConfig } from "./ItemChat";
import { ItemLeft } from "./ItemLeft";
import { ItemAttention } from "./ItemAttention";
import { attentionOf } from "../attention";
import { AddToBucket } from "./AddToBucket";
import type { ScoutAutoApi } from "../auto-api";
import { OpenAutomationThread, ProposalButtons, ProposalCall, ProposalToast, UndoButton } from "../proposals/ProposalParts";
import type { ProposalsController } from "../proposals/useProposals";
import "./item.css";
import { sourceDisplayName } from "../source-display";

const TYPE_ICON: Record<ItemType, typeof Mail> = { email: Mail, email_draft: Pencil, slack: MessageSquare, event: Calendar, meeting: Users, todo: SquareCheck, code: GitPullRequest, note: StickyNote, contact: User, notification: Bell };
const TYPE_LABEL: Record<ItemType, string> = { email: "Email", email_draft: "Draft", slack: "Slack", event: "Event", meeting: "Meeting", todo: "To-do", code: "Code", note: "Note", contact: "Contact", notification: "Notification" };

export interface ItemThreadPanelProps {
  item: Item;
  bucket?: Bucket;
  source?: Source;
  workspace?: Workspace;
  /** Agent shown in header line 2, e.g. "Claude · Work". */
  agentLabel?: string;
  context: ItemPanelContext;
  /** For the Previous / Next titles. */
  itemsById: Record<string, Item>;
  now: number;
  onClose: () => void;
  /** Jump to a bucket's detail page. */
  onOpenBucket?: (bucketId: string) => void;
  onNavigate: (itemId: string) => void;
  onDecision: (itemId: string, action: Decision) => void;
  onToggleFollowThrough: (itemId: string, on: boolean) => void;
  onDraftChange: (itemId: string, body: string) => void;
  onThreadStarted: (itemId: string, threadId: string) => void;
  /** Type main actions: reply, open_external, archive, join, accept, decline, mark_done, snooze, delegate, review_pr, make_tasks, dismiss… */
  onAction: (itemId: string, action: string) => void;
  chat: ItemChatConfig;
  /** Open a Freddai thread (used by the chat's task card). */
  onOpenThread?: (threadId: string) => void;
  /** A task thread was launched from this item. */
  /** Host proposals: when this item has one, the decision bar and step log use it instead of the free-text call. */
  proposals?: ProposalsController;
  /** `scout_auto_undo` for an item a bucket ran on (`item.proposalId`). */
  onUndo?: (proposalId: string) => void;
  /** "Add to bucket" (email items): every bucket you can pick, and the save that records the email as its example. Omit to hide the button. */
  buckets?: Bucket[];
  onAddToBucket?: (itemId: string, bucketId: string) => Promise<string | undefined>;
  onNewBucketFromItem?: (itemId: string) => void;
  /** Reload Scout from disk after the bucket's steps ran (or were undone). */
  onBucketRunFinished?: () => void | Promise<void>;
  /** False with sample data or outside the Freddai app: the email is only added as an example. */
  hostAvailable?: boolean;
  /** Forwarded to AddToBucket: lets the app keep an Undo toast after the panel advances. */
  onBucketResult?: (r: { text: string; proposal: import("../auto-api").Proposal }) => void;
  autoApi?: ScoutAutoApi;
}

function FollowThrough({ item, from, onChange, id }: { item: Item; from: string; onChange: (on: boolean) => void; id: string }) {
  return (
    <div className="sit-follow">
      <label htmlFor={id}><input id={id} type="checkbox" checked={item.followThrough} onChange={e => onChange(e.target.checked)} />Needs follow-through</label>
      <p className="sit-muted">On: this stays in Needs review until {from} replies. Off: it closes itself once sent.</p>
    </div>
  );
}

export function ItemThreadPanel(p: ItemThreadPanelProps) {
  const { item, bucket, source, workspace, context, itemsById } = p;
  const [collapsed, setCollapsed] = useState(false);
  /** Bumped by the header Reply on a service-connected email: opens the inline composer in the full thread view. */
  const [replyRequest, setReplyRequest] = useState(0);
  const [details, setDetails] = useState(false);
  /** Bumped by the "b" shortcut: opens the Add to bucket menu. */
  const [bucketMenuRequest, setBucketMenuRequest] = useState(0);
  /** Label chips ("Inbox") reported by the live email thread; shown next to the subject. */
  const [mailLabels, setMailLabels] = useState<string[]>([]);
  const onMailLabels = useCallback((l: string[]) => setMailLabels(prev => (prev.join("\n") === l.join("\n") ? prev : l)), []);
  const bodyRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const queue = context.queue;
  const idx = queue ? queue.indexOf(item.id) : -1;
  const prevId = queue && idx > 0 ? queue[idx - 1] : undefined;
  const nextId = queue && idx >= 0 && idx < queue.length - 1 ? queue[idx + 1] : undefined;
  const lines = useMemo(() => headerLines(item, source, workspace, p.now), [item, source, workspace, p.now]);
  const Icon = TYPE_ICON[item.type];
  /** Email reads like a Gmail thread: one subject line, one muted context line, one compact action row. The live thread view (service-connected mailboxes) hides its own subject. */
  const mail = item.type === "email";
  const liveMail = mail && !!source?.serviceId;
  const meta = useMemo(() => (mail ? emailMeta(item, source, p.agentLabel) : []), [mail, item, source, p.agentLabel]);
  const running = item.run?.status === "running";
  const fromName = item.from?.name ?? "they";
  const prop = p.proposals?.byItem(item.id);
  /** The inflow Decision block already says why; the banner covers every other way of opening a needs-you item. */
  const decisionShown = !!queue && (!!prop || !!item.myCall);
  const attention = decisionShown ? null : attentionOf(item, prop);

  useEffect(() => { rootRef.current?.focus(); }, []);
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; setCollapsed(false); setDetails(false); setMailLabels([]); }, [item.id]);
  useEffect(() => {
    const canAdd = item.type === "email" && !!p.onAddToBucket;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { p.onClose(); return; }
      if (!canAdd || e.key !== "b" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']") || t.isContentEditable)) return;
      if (t && t !== document.body && !rootRef.current?.contains(t)) return;
      e.preventDefault();
      setBucketMenuRequest(n => n + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [p.onClose, p.onAddToBucket, item.type]);

  // Collapse the header to line 1 after 80px of scroll; expand again near the top (hysteresis avoids flicker).
  const onScroll = () => {
    const top = bodyRef.current?.scrollTop ?? 0;
    setCollapsed(c => (c ? top > 8 : top > 80));
  };

  const titleOf = (id?: string) => (id ? itemsById[id]?.title : undefined);
  const promptCtx = { workspace, source, bucket };

  return (
    <div className="sit-overlay" data-testid="item-thread-overlay">
      <div className="sit-backdrop" data-testid="item-thread-backdrop" onClick={p.onClose} aria-hidden="true" />
      <div className="sit-panel" role="dialog" aria-label="Item thread" tabIndex={-1} ref={rootRef}>
        <div className="sit-topbar">
          {queue ? (
            <>
              <nav className="sit-crumbs" aria-label="Breadcrumb"><ChevronLeft size={14} aria-hidden="true" /><span>Scout</span><span aria-hidden="true">/</span><b>Review</b></nav>
              <span className="sit-grow" />
              <span className="sit-muted" data-testid="queue-position">{idx + 1} of {queue.length}</span>
              <Button type="button" variant="outline" size="sm" disabled={!prevId} title={titleOf(prevId)} onClick={() => prevId && p.onNavigate(prevId)}><ChevronLeft size={14} aria-hidden="true" />Previous</Button>
              <Button type="button" variant="outline" size="sm" disabled={!nextId} title={titleOf(nextId)} onClick={() => nextId && p.onNavigate(nextId)}>Next<ChevronRight size={14} aria-hidden="true" /></Button>
            </>
          ) : <span className="sit-grow" />}
          <button type="button" className="sit-icon-btn" aria-label="Close item" onClick={p.onClose}><X size={16} aria-hidden="true" /></button>
        </div>
        <div className="sit-cols">
          <section className="sit-left" aria-label="Original">
            <header className={`sit-head${collapsed && !mail ? " sit-collapsed" : ""}${mail ? " sit-head-mail" : ""}`}>
              <div className="sit-line1">
                <Icon size={16} aria-hidden="true" className="sit-type-icon" />
                <h2 title={item.title}>{item.title}</h2>
                {liveMail && mailLabels.map(l => <span key={l} className="mail-label">{l}</span>)}
                {item.resurfacedAt != null && item.status !== "snoozed" && <span className="sit-status sit-status-wait" data-testid="back-from-snooze" title={`Came back from snooze ${dateTimeText(item.resurfacedAt)}`}>Back from snooze</span>}
                {running && <span className="sit-working" role="status"><Sparkles size={14} aria-hidden="true" />Working</span>}
                <button type="button" className={`sit-icon-btn${details ? " sit-on" : ""}`} aria-label="Details" aria-expanded={details} onClick={() => setDetails(v => !v)}><Info size={15} aria-hidden="true" /></button>
              </div>
              {(!collapsed || mail) && (
                <>
                  {!mail && (
                    <dl className="sit-line2" aria-label="Essentials">
                      <div className="sit-type-chip">{TYPE_LABEL[item.type]}</div>
                      {lines.line2.map(f => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}
                      {p.agentLabel && <div><dt>Agent</dt><dd>{p.agentLabel}</dd></div>}
                    </dl>
                  )}
                  <div className={`sit-line3${mail ? " sit-line3-mail" : ""}`}>
                    {mail && meta.length > 0 && <span className="sit-mail-meta sit-muted" aria-label="Email context" title={meta.join(" · ")}>{meta.join(" · ")}</span>}
                    {lines.actions.map(a => <Button key={a.id} type="button" size={mail ? "xs" : "sm"} variant={a.primary ? "default" : "outline"} onClick={() => (a.id === "reply" && item.type === "email" && source?.serviceId ? setReplyRequest(n => n + 1) : p.onAction(item.id, a.id))}>{a.label}</Button>)}
                    {item.type === "email" && p.onAddToBucket && p.buckets && (
                      <AddToBucket item={item} buckets={p.buckets} source={source} api={p.autoApi} hostAvailable={p.hostAvailable} onResult={p.onBucketResult} openRequest={bucketMenuRequest}
                        onAdd={bucketId => p.onAddToBucket!(item.id, bucketId)} onNewBucket={() => p.onNewBucketFromItem?.(item.id)} onFinished={p.onBucketRunFinished} onAdvance={nextId ? () => p.onNavigate(nextId) : undefined} />
                    )}
                    {item.autoRun && item.proposalId && p.onUndo && (
                      <span className="sit-autorun" data-testid="item-autorun">
                        <span className="sit-muted">{item.autoRun.text}</span>
                        <UndoButton item={item} onUndo={p.onUndo} />
                      </span>
                    )}
                  </div>
                  {details && (
                    <div className="sit-details" role="region" aria-label="Item details">
                      <dl className="sit-kv">
                        <dt>Created</dt><dd>{dateTimeText(item.receivedAt)} · by {item.from?.name ?? (source ? sourceDisplayName(source) : "Scout")}</dd>
                        <dt>Inbox</dt><dd>{source ? sourceDisplayName(source) : "Unknown"}</dd>
                        <dt>Caught by</dt><dd>{bucket ? (p.onOpenBucket ? <button type="button" className="sit-link" onClick={() => p.onOpenBucket!(bucket.id)}>{bucket.name}</button> : bucket.name) : "No bucket"}</dd>
                        <dt>Workspace</dt><dd>{workspace?.name ?? "Not assigned"}</dd>
                      </dl>
                      <FollowThrough id="sit-follow-details" item={item} from={fromName} onChange={on => p.onToggleFollowThrough(item.id, on)} />
                    </div>
                  )}
                </>
              )}
            </header>
            <div className="sit-left-scroll" ref={bodyRef} onScroll={onScroll} data-testid="item-left-scroll">
              {attention && <ItemAttention attention={attention} onAction={a => p.onAction(item.id, a)} />}
              <ItemLeft item={item} bucket={bucket} buckets={p.buckets} now={p.now} onDraftChange={p.onDraftChange} onOpenBucket={p.onOpenBucket} onOpenThread={p.onOpenThread} proposal={prop} source={source} replyRequest={replyRequest} onMailLabels={liveMail ? onMailLabels : undefined} />
            </div>
          </section>
          <section className="sit-right" aria-label="Chat">
            <div className="sit-right-head"><b>Chat</b><span className="sit-muted">{p.agentLabel ?? "Agent"}</span></div>
            {queue && prop && p.proposals && (
              <div className="sit-decision" role="group" aria-label="Decision">
                <ProposalCall proposal={prop} card={p.proposals.card(prop.id)} onOpenBucket={p.onOpenBucket} onOpenThread={p.onOpenThread} showLog={false} />
                <OpenAutomationThread proposal={prop} onOpenThread={p.onOpenThread} className="prp-link sit-open-thread" />
                <ProposalButtons proposal={prop} controller={p.proposals} primaryClassName="sit-primary-wide" extra={<><Button type="button" variant="outline" size="sm" onClick={() => p.onDecision(item.id, "edit")}>Edit draft</Button><Button type="button" variant="outline" size="sm" onClick={() => p.onDecision(item.id, "suggest_automation")}>Suggest automation</Button></>} />
                <FollowThrough id="sit-follow-decision" item={item} from={fromName} onChange={on => p.onToggleFollowThrough(item.id, on)} />
              </div>
            )}
            {queue && !prop && item.myCall && (
              <div className="sit-decision" role="group" aria-label="Decision">
                <p className="sit-call"><b>My call:</b> {item.myCall.summary}</p>
                <Button type="button" className="sit-primary-wide" onClick={() => p.onDecision(item.id, "approve")}>{item.myCall.label}</Button>
                <div className="sit-grid">
                  <Button type="button" variant="outline" size="sm" onClick={() => p.onDecision(item.id, "edit")}>Edit draft</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => p.onDecision(item.id, "ignore")}>Ignore</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => p.onDecision(item.id, "not_now")}>Not now</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => p.onDecision(item.id, "suggest_automation")}>Suggest automation</Button>
                </div>
                <FollowThrough id="sit-follow-decision" item={item} from={fromName} onChange={on => p.onToggleFollowThrough(item.id, on)} />
                <p className="sit-muted sit-note">Approving also teaches the bucket. Suggest automation turns this into a rule, so next time it goes out on its own.</p>
              </div>
            )}
            {p.proposals && <ProposalToast controller={p.proposals} />}
            <ItemChat key={item.id} item={item} promptCtx={promptCtx} chat={p.chat} onThreadStarted={p.onThreadStarted} />
          </section>
        </div>
      </div>
    </div>
  );
}
