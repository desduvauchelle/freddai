import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Fuse, { type FuseResultMatch } from "fuse.js";
import { Archive, Check, CheckCheck, MailCheck, MailOpen, ChevronDown, ChevronRight, FolderInput, FolderMinus, ExternalLink, FolderPlus, Loader2, Search, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import type { ArchivedExample, Bucket, Item } from "../types";
import type { ExampleRestore } from "../scout-reducer";
import { exampleOf } from "../buckets/bucket-model";
import { bucketModeBlocks, type ScoutAuto } from "../buckets/auto-model";
import type { AutoMode } from "../auto-api";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { MODE_ICON, BucketModeIcon } from "../buckets/mode-icon";
import { MODE_NAME } from "../buckets/mode-model";
import { effectiveOwnerId, hasBucket, isFinishedItem, isHandledItem, isUnreadItem, openCheckItems, unbucketedEmails, windowItems } from "./inflow-model";
import { fmtListDate } from "./NoBucketList";
import { fromActiveSource } from "../overview/overview-model";
import { bucketsAssignableTo } from "../model";
import type { InflowCheckProps } from "./InflowCheck";
import { InflowSummary } from "./InflowSummary";
import { CheckCell } from "./CheckCell";
import { archiveErrorText, archiveMail, archivedErrorText, archivedSender, listArchivedMail, markReadMail, toArchivedExample, type ArchivedPage, type ArchivedRow, type ArchiveMail, type ListArchived, type MarkReadMail } from "./archived";
import { NoteProposalRow, ProposalOutcome, UndoButton, confidenceTone } from "../proposals/ProposalParts";
import { actionChain, awaitsOwner, isStaleError, isNoteProposal, noteIdOfProposal, noteProposalContent, type ProposalView } from "../proposals/proposals-model";
import "./inflow-inbox.css";
import { inboxName, sourceDisplayName } from "../source-display";
import { FailedActions } from "./FailedActions";
import { approveWithoutProposal, bulkFailureText, classifyProposal, needsHostRun, retryNeedsCurrentSteps, watchRunningProposal } from "./approve-item";
import { SuggestionStrip } from "./SuggestionStrip";
import { SuggestionsRow } from "../overview/Overview";
import { topBarCounts } from "../overview/ScoutTopBar";
import { decodeHtmlEntities } from "../html-entities";
import { InboxChip, InboxEmpty, useInboxScope } from "../InboxFilter";
import { inboxMatchesBucket } from "../inbox-filter";

export type InflowInboxProps = Pick<InflowCheckProps, "state" | "now" | "check" | "onOpenItem" | "onDecision" | "onMoveItem" | "onFinish" | "onUndo" | "trainingBucketIds" | "proposals" | "runApi"> & {
  intakeActive?: boolean;
  /** Host automation (the same object the bucket editor's mode control uses). Without it there is no bucket mode group. */
  auto?: ScoutAuto;
  /** Opens a bucket in the side panel editor (the bucket name in a section header). */
  onEditBucketSide?(bucketId: string): void;
  /** Opens the bucket page (the same view as "Open bucket page" in the bucket drawer), where it can be viewed and edited. */
  onOpenBucket?(bucketId: string): void;
  /** "Add bucket" on a suggestion in the strip; sourceId is the selected account (undefined with "all"). */
  onAcceptSuggested?(bucketId: string, sourceId?: string): void;
  onDismissSuggested?(bucketId: string): void;
  /** Archived mail picked next to inbox rows goes along as the second argument; omitted when none was picked. */
  onCreateBucket?(items: Item[], archived?: ArchivedExample[]): void;
  /** "Assign to bucket" for archived mail: saves snapshots as positive examples. Resolves to an error text, or undefined when saved. */
  onAddArchived?(bucketId: string, archived: ArchivedExample[]): Promise<string | undefined>;
  /** Archive search (the host's read-only `scout_list_archived`). Replaced in tests. */
  listArchived?: ListArchived;
  /** Archives Gmail messages of one account (the host's `scout_mail_archive`). Replaced in tests. */
  archiveMail?: ArchiveMail;
  /** Marks Gmail messages of one account read, optionally archiving them too (the host's `scout_mail_mark_read`). Replaced in tests. */
  markReadMail?: MarkReadMail;
  /** "Find new suggestions": asks the agent for bucket suggestions from the emails in no bucket. Without it the button is disabled. */
  onFindSuggestions?: () => Promise<unknown> | void;
  /** Opens the in-page Suggestions panel on first render (a link that used to land on the old Suggestions section). */
  initialSuggestionsOpen?: boolean;
  /** Bucket id being created from a suggestion right now (the panel's button shows progress). */
  creatingBucketId?: string;
};

type OpKind = "approve" | "move" | "remove" | "undo";
interface Moved { id: string; from: string; was: ExampleRestore["was"] }
/** `message` replaces the generic summary once finished; `undo` lists what a removal can put back. */
interface Op { kind: OpKind; scope: string; done: number; total: number; failed: string[]; /** Approve only: one reason per failed row, and rows whose skill is still working. */ reasons?: string[]; still?: number; running: boolean; target?: string; message?: string; undo?: Moved[] }
const VERB = { approve: ["Approving", "Approved"], move: ["Moving", "Moved"], remove: ["Removing", "Removed"], undo: ["Restoring", "Restored"] } as const;
const DECIDED: Record<string, string> = { approve: "Approved", ignore: "Skipped", not_now: "Not now", suggest_automation: "Automation suggested", edit: "Edited" };
const NO_BUCKET = "";

const sourceName = (s: { account: string; label: string; nickname?: string }): string => sourceDisplayName(s, s.account.includes("@") ? s.account : s.label || s.account);
const senderOf = (i: Item): string => i.from?.name?.trim() || i.from?.email?.trim() || "";
/** Initial and a stable hue for the phone avatar. */
const initialOf = (name: string): string => (name.replace(/[^\p{L}\p{N}]/gu, "")[0] ?? "?").toUpperCase();
const hueOf = (name: string): number => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const LONG_PRESS_MS = 450;
/** A concrete action names what Scout will do; a bare "Approve" says nothing. */
const GENERIC_ACTION = /^(approve|ok|yes|confirm|go|do it)\.?$/i;
/** Search needs at least this many characters (Fuse minMatchCharLength). */
const MIN_QUERY = 2;
const ARCHIVE_DEBOUNCE_MS = 400;
/** The Gmail label changes the bottom bar can make on selected emails. `read` keeps the rows in the list; the other two take them out. */
type MailAction = "read" | "read_archive" | "archive";
const MAIL_TEXT: Record<MailAction, { progress: string; progressTail: string; done: string; doneTail: string; marked: string; what: string }> = {
  archive: { progress: "Archiving", progressTail: "", done: "Archived", doneTail: "", marked: "archived", what: "Archive" },
  read: { progress: "Marking", progressTail: " as read", done: "Marked", doneTail: " as read", marked: "as read", what: "Mark as read" },
  read_archive: { progress: "Marking", progressTail: " as read and archiving", done: "Marked", doneTail: " as read and archived", marked: "as read and archived", what: "Mark as read and archive" },
};

interface SearchDoc { id: string; name: string; email: string; title: string; preview: string; bucket: string; action: string }
type Ranges = ReadonlyArray<readonly [number, number]>;
/** Text with the matched ranges wrapped in <mark>. */
function Hl({ text, ranges }: { text: string; ranges?: Ranges }) {
  if (!ranges?.length) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (b < at) continue;
    if (a > at) out.push(text.slice(at, a));
    out.push(<mark key={a} className="inb-mark">{text.slice(Math.max(a, at), b + 1)}</mark>);
    at = b + 1;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}
/** How an email's bucket was chosen: Scout's 0..1 confidence, a person's own call (positive example), or unknown. Undefined without a bucket. */
type Match = { kind: "pct"; value: number } | { kind: "you" } | { kind: "none" };
const matchOf = (b: Bucket | undefined, i: Item): Match | undefined => {
  if (!b) return undefined;
  if (typeof i.confidence === "number" && !Number.isNaN(i.confidence)) return { kind: "pct", value: i.confidence };
  return exampleOf(b, i.id) === "positive" ? { kind: "you" } : { kind: "none" };
};
/** Confidence rank, used most sure first inside a bucket section: rows the person put there, then descending confidence, then unknown (unverified) last. */
const sureRank = (m: Match | undefined): number => (!m || m.kind === "none" ? -1 : m.kind === "pct" ? m.value : 2);
const rangesFor = (matches: readonly FuseResultMatch[] | undefined, key: string): Ranges | undefined => matches?.find(m => m.key === key)?.indices;

/** Buckets the given emails can be moved to: enabled, real ones covering every email's account (see bucketsAssignableTo); the same workspace first. */
function pickable(buckets: Bucket[], workspaceId: string | undefined, items: readonly Pick<Item, "id" | "sourceId">[]): Bucket[] {
  buckets = bucketsAssignableTo(items, buckets);
  const rank = (b: Bucket) => (workspaceId && b.workspaceId === workspaceId ? 0 : b.workspaceId === null ? 1 : 2);
  return buckets.filter(b => b.enabled && !b.suggested && b.suggestion?.status !== "dismissed").sort((a, b) => rank(a) - rank(b) || a.priority - b.priority);
}

/** Inflow v2: every email of this inflow as one Gmail-style list, optionally sectioned by bucket, with bucket-level and bulk approve / skip / assign. */
export const InflowInbox = memo(InflowInboxView);
function InflowInboxView(props: InflowInboxProps) {
  const { state, now, check, proposals: pc, onFinish } = props;
  const [grouped, setGrouped] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [done, setDone] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [op, setOp] = useState<Op | undefined>();
  /**
   * Approve runs, one per scope key (a bucket section's key, or "selection" for the bottom bar). They are independent of `op` and of each other: approving is per item
   * (`pc.approve(proposalId)` / `approveWithoutProposal`, with per-id card state and polling), so two buckets can approve at the same time without sharing any state.
   */
  const [approveOps, setApproveOps] = useState<Record<string, Op>>({});
  /** Items an approve run has taken and not finished: a second run (another bucket, the bottom bar, a click on the row) must not decide them again. */
  const inflightRef = useRef(new Set<string>());
  const [inflight, setInflight] = useState<ReadonlySet<string>>(() => new Set());
  /** Rows approved without a host proposal whose skill is still working ("Running: <skill>…"); cleared when the final state arrives. */
  const [running, setRunning] = useState<Record<string, string>>({});
  const watchers = useRef(new Set<() => void>());
  useEffect(() => { const w = watchers.current; return () => { w.forEach(c => c()); w.clear(); }; }, []);
  const [picker, setPicker] = useState(false);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const findRef = useRef<HTMLInputElement>(null);
  // Archived mail: read-only snapshots from the Gmail archive. They never enter the item store, so only bucket examples can use them.
  // Mode group: buckets whose mode change is in flight, and the last result per bucket (errors stay until dismissed).
  const [modeBusy, setModeBusy] = useState<Set<string>>(() => new Set());
  const [modeNote, setModeNote] = useState<Record<string, { text: string; error: boolean }>>({});
  const [archOpen, setArchOpen] = useState(false);
  const [arch, setArch] = useState<{ rows: ArchivedRow[]; next?: string; loading: boolean; error?: string; accountErrors: { account: string; message: string }[]; loaded: boolean }>({ rows: [], loading: false, accountErrors: [], loaded: false });
  const [archSel, setArchSel] = useState<Set<string>>(() => new Set());
  const [archNote, setArchNote] = useState<{ text: string; error: boolean } | undefined>();
  /** Items archived in Gmail this session: they leave the list. `archiving` disables the bar's Archive button while a call runs. */
  const [gone, setGone] = useState<Set<string>>(() => new Set());
  /** Emails whose archive call is in flight (their rows are already hidden), and the last batch's "Archived N" line. */
  const [archPending, setArchPending] = useState(0);
  const [archDone, setArchDone] = useState<string | undefined>();
  /** What the in-flight "N emails…" line says (the last started action). */
  const [archVerb, setArchVerb] = useState<MailAction>("archive");
  /** Items marked read in Gmail this session: their rows render as read even though the stored item still lists UNREAD until the next sync. */
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(() => new Set());
  /** Items whose mark-read / archive call is in flight: a second click must not send them again. */
  const mailInflight = useRef(new Set<string>());
  const archDoneTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (archDoneTimer.current) clearTimeout(archDoneTimer.current); }, []);
  const [finding, setFinding] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(!!props.initialSuggestionsOpen);
  const [findError, setFindError] = useState<string | undefined>();
  const archReq = useRef(0);
  const archKey = useRef<string | undefined>(undefined);
  const press = useRef<{ timer?: ReturnType<typeof setTimeout>; x: number; y: number; fired: boolean }>({ x: 0, y: 0, fired: false });

  const open = useMemo(() => openCheckItems(state, check), [state, check]);
  const openIds = useMemo(() => new Set(open.map(i => i.id)), [open]);
  // Rows keep their place after a decision: every id seen stays until the view closes. Items already finished when they first appear (earlier visits, auto-handled) are never added.
  const seen = useRef<string[]>([]);
  const byId = new Map(state.items.items.map(i => [i.id, i] as const));
  const fresh = [...windowItems(state, check), ...open].filter(i => !isFinishedItem(check, i)).map(i => i.id);
  seen.current = [...seen.current, ...[...new Set(fresh)].filter(id => !seen.current.includes(id))];
  // Only sources switched on in Sources: removed connections and paused ones (e.g. agent mailboxes set to Off) are hidden with their emails.
  const live = state.items.sources.filter(s => !s.removed && !s.paused);
  const all = seen.current.map(id => byId.get(id)).filter((i): i is Item => !!i && !gone.has(i.id) && !(props.intakeActive && done[i.id]) && fromActiveSource(state, i)).sort((a, b) => b.receivedAt - a.receivedAt);

  const sources = live.filter((s, n) => (s.kind === "gmail" || all.some(i => i.sourceId === s.id)) && live.findIndex(x => sourceName(x) === sourceName(s)) === n);
  /** The pane's shared inbox filter ("all" or one source id): the same selection on every Scout page, set in the bar above the page. */
  const scope = useInboxScope();
  const filter = scope.selected;
  const [itemType, setItemType] = useState("all");
  const [dragId, setDragId] = useState<string>();
  const scoped = all.filter(i => (filter === "all" || i.sourceId === filter) && (itemType === "all" || i.type === itemType));
  const q = query.trim();
  const archAccounts = useMemo(() => {
    if (itemType !== "all" && itemType !== "email") return [];
    const pool = filter === "all" ? sources : sources.filter(s => s.id === filter);
    return [...new Set(pool.filter(s => s.kind === "gmail" && s.account.includes("@")).map(s => s.account.toLowerCase()))];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemType, filter, sources.map(s => `${s.id}:${s.account}`).join("|")]);
  const archAccountsKey = archAccounts.join(",");
  const searching = q.length >= MIN_QUERY;
  // Scope-aware: an owner bucket from another mail account counts as no bucket.
  const bucketOf = (i: Item) => hasBucket(state, i) ? state.buckets.buckets.find(b => b.id === i.ownerBucketId) : undefined;
  const sourceOf = (i: Item) => state.items.sources.find(s => s.id === i.sourceId);

  const propOf = (i: Item) => pc?.byItem(i.id, i.ownerBucketId ?? "");
  /** A failed or partial proposal can be retried with an explicit Approve ("Retry"): it never reads as decided. */
  const retryable = (i: Item): boolean => { const st = propOf(i)?.state; return st === "failed" || st === "partial"; };
  /** "Retry (N)" instead of "Approve (N)" when every row is a failed/partial one being re-run. */
  const allRetry = (list: Item[]): boolean => list.length > 0 && list.every(retryable);
  const outcomeOf = (i: Item): string | undefined => {
    if (running[i.id]) return running[i.id];
    if (retryable(i)) return undefined; // ProposalOutcome renders it
    if (done[i.id]) return done[i.id];
    const p = propOf(i);
    if (p && !awaitsOwner(p)) return undefined; // ProposalOutcome renders it
    if (openIds.has(i.id)) return undefined;
    const d = check.decisions.find(x => x.itemId === i.id);
    if (d) return DECIDED[d.action] ?? "Handled";
    if (isHandledItem(i)) return i.run?.outcome ?? i.autoRun?.text ?? "Handled";
    if (i.status === "waiting") return `Waiting${i.waiting ? ` on ${i.waiting.on}` : ""}`;
    return undefined;
  };
  const isActionable = (i: Item) => { const p = propOf(i); return !running[i.id] && (retryable(i) || (!done[i.id] && openIds.has(i.id) && (!p || awaitsOwner(p)))) && !(p && pc?.card(p.id).busy); };
  /**
   * What Approve / Skip act on: an open row with a pending Scout proposal, or an open row a bucket owns (assigned by Scout or by you) with no proposal.
   * Approving the latter confirms "yes, this belongs in this bucket" (the same `approve` decision as a proposal-less row's own button), so it leaves the to-check list.
   * Rows already decided, handled or in no bucket without a proposal are not counted.
   */
  const isConfirmable = (i: Item) => isActionable(i) && (!!propOf(i) || hasBucket(state, i));
  /** The concrete action Scout proposes: a pending host proposal, or an owner bucket's own call. A No-bucket item's myCall is only a triage suggestion. */
  const actionOf = (i: Item) => {
    const p = propOf(i);
    if (p) return actionChain(p);
    const label = i.myCall?.label?.trim() ?? "";
    return hasBucket(state, i) && label && !GENERIC_ACTION.test(label) ? label : "";
  };
  const reasonOf = (i: Item) => i.stoppedFor ?? propOf(i)?.stop_reason;

  // Live fuzzy search over the rows in scope. Matches keep newest-first order (people scan mail by time).
  const scopedKey = scoped.map(i => i.id).join("|");
  const fuse = useMemo(() => {
    const docs: SearchDoc[] = scoped.map(i => ({ id: i.id, name: i.from?.name ?? "", email: i.from?.email ?? "", title: i.title, preview: i.preview ?? "",
      bucket: bucketOf(i)?.name ?? "", action: [actionOf(i), reasonOf(i)].filter(Boolean).join(" ") }));
    return new Fuse(docs, { includeMatches: true, threshold: 0.35, ignoreLocation: true, minMatchCharLength: 2,
      keys: [{ name: "name", weight: 3 }, { name: "email", weight: 3 }, { name: "title", weight: 3 }, { name: "preview", weight: 2 }, { name: "bucket", weight: 2 }, { name: "action", weight: 1 }] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedKey, state.buckets.buckets, state.items.items, pc]);
  const hits = useMemo(() => (searching ? new Map(fuse.search(q).map(r => [r.item.id, r.matches] as const)) : undefined), [fuse, q, searching]);
  const rows = hits ? scoped.filter(i => hits.has(i.id)) : scoped;
  const rowIds = rows.map(i => i.id).join("|");

  // "/" focuses the search unless typing somewhere already.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || t?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
      e.preventDefault();
      findRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);


  const fetchArchived = (more: boolean) => {
    const id = ++archReq.current;
    const token = more ? arch.next : undefined;
    archKey.current = `${q}|${archAccountsKey}`;
    setArch(a => ({ ...(more ? a : { rows: [], next: undefined, accountErrors: [], loaded: false }), loading: true, error: undefined }));
    (props.listArchived ?? listArchivedMail)({ accounts: archAccounts.length ? archAccounts : undefined, query: q || undefined, pageToken: token })
      .then((page: ArchivedPage) => {
        if (id !== archReq.current) return;
        setArch(a => ({ rows: [...(more ? a.rows : []), ...page.rows.filter(r => !(more ? a.rows : []).some(x => x.messageId === r.messageId))], next: page.nextPageToken, loading: false, accountErrors: page.errors ?? [], loaded: true }));
      })
      .catch((e: unknown) => {
        if (id !== archReq.current) return;
        console.error("scout-archive.list_failed", { message: archivedErrorText(e) });
        setArch(a => ({ ...a, loading: false, error: archivedErrorText(e), loaded: true }));
      });
  };
  const openArchived = () => { setArchOpen(true); setArchNote(undefined); fetchArchived(false); };
  const hideArchived = () => { archReq.current += 1; archKey.current = undefined; setArchOpen(false); setArchSel(new Set()); setArch({ rows: [], loading: false, accountErrors: [], loaded: false }); };
  // Changing the search (or the inbox filter) while the section is shown refetches, debounced.
  useEffect(() => {
    if (!archOpen || archKey.current === `${q}|${archAccountsKey}`) return;
    const t = setTimeout(() => { setArchSel(new Set()); fetchArchived(false); }, ARCHIVE_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archOpen, q, archAccountsKey]);
  const archChosen = arch.rows.filter(r => archSel.has(r.messageId));
  const toggleArch = (id: string) => setArchSel(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  // Selection only holds visible rows.
  useEffect(() => {
    const visible = new Set(rowIds ? rowIds.split("|") : []);
    setSelected(s => (s.size && [...s].some(id => !visible.has(id)) ? new Set([...s].filter(id => visible.has(id))) : s));
  }, [rowIds]);


  const busy = !!op?.running;
  const chosen = rows.filter(i => selected.has(i.id));
  const chosenOpen = chosen.filter(isConfirmable);
  const chosenRemovable = chosen.filter(i => hasBucket(state, i));
  /**
   * What the bottom bar acts on: every selected row, bucketed or not, grouped or flat (a group header only adds its own Remove / Approve).
   * Move cancels a bucketed row's pending proposal first (see move()); Archive and Mark as read are plain mail actions.
   */
  const barItems = chosen;
  const archiveItems = barItems;
  const barCount = barItems.length + archChosen.length;
  const allOn = rows.length > 0 && chosen.length === rows.length;
  /** Inbox rows plus archived rows; Approve, Skip and Remove only ever count the inbox ones. */
  const selectedCount = chosen.length + archChosen.length;
  /** Open items that arrived before this check's window: they still need you, but were not part of "came in". */
  const earlierOpen = openCheckItems(state, check).filter(i => i.receivedAt < check.since).length;
  const setErr = (id: string, msg?: string) => setErrors(e => { const n = { ...e }; if (msg) n[id] = msg; else delete n[id]; return n; });
  const deselect = (ids: string[]) => setSelected(s => { const n = new Set(s); for (const id of ids) n.delete(id); return n; });
  const nameOf = (to: string | null) => (to ? state.buckets.buckets.find(b => b.id === to)?.name ?? "that bucket" : "No bucket");

  type Decided = { state: "ok" | "running" | "failed"; reason?: string };
  const decide = async (i: Item, kind: "approve" | "skip"): Promise<Decided> => {
    const p = propOf(i);
    let ok = true;
    let why: string | undefined;
    let still: string | undefined;
    /** Only a row without a host proposal tracks its own running state; a row with one shows the proposal's state. */
    let track = false;
    /** A stale proposal is refused by the host ("Bucket changed since this was proposed"): an explicit Approve on its email runs the bucket's current steps for that one email instead. */
    // A failed/partial row whose bucket has changed since (a step was added) retries with the bucket's current steps, not the old plan.
    const currentSteps = kind === "approve" && (p?.state === "failed" || p?.state === "partial") && await retryNeedsCurrentSteps(props.runApi, p?.bucket_id, p);
    const viaProposal = !!p && !(kind === "approve" && (p.state === "stale" || currentSteps));
    let refused = false;
    if (p && viaProposal) {
      ok = await (kind === "approve" ? pc!.approve(p.id) : pc!.ignore(p.id));
      const res = kind === "approve" ? pc!.result?.(p.id) : undefined;
      // The list still showed it as pending but the host answers "Bucket changed since this was proposed": the owner's click stands, so run the bucket's current steps for this email (below).
      if (!ok && kind === "approve" && isStaleError(res?.error ?? "") && needsHostRun({ api: props.runApi, bucket: props.state.buckets.buckets.find(b => b.id === i.ownerBucketId), sample: props.state.sample })) { refused = true; ok = true; }
      else if (!ok) why = res?.error;
      else if (res?.proposal) {
        const o = classifyProposal(res.proposal);
        if (o.kind === "failed") { ok = false; why = o.error; } else if (o.kind === "running") still = o.skill;
      }
    }
    if (p && viaProposal && !refused) { /* the proposal's own card shows the outcome */ }
    else if (kind === "approve" && needsHostRun({ api: props.runApi, bucket: props.state.buckets.buckets.find(b => b.id === i.ownerBucketId), sample: props.state.sample })) {
      const r = await approveWithoutProposal({ api: props.runApi, bucket: props.state.buckets.buckets.find(b => b.id === i.ownerBucketId), item: i, sample: props.state.sample });
      ok = r.ok;
      void pc?.reload(); // the host filed/updated a proposal for this email: refresh so the failed-actions list and header reflect its latest state
      if (!r.ok) why = r.error;
      else if (r.running) {
        still = r.running.skill; track = true;
        const id = i.id;
        const api = props.runApi;
        if (api?.runStatus) {
          const cancel = watchRunningProposal({ runStatus: api.runStatus }, r.running.proposalId, o => {
            watchers.current.delete(cancel);
            if (o.kind === "timeout") { setRunning(m => ({ ...m, [id]: "Still running: check Activity" })); return; }
            setRunning(m => { const n = { ...m }; delete n[id]; return n; });
            if (o.kind === "done") { setDone(d => ({ ...d, [id]: "Approved" })); setErr(id); props.onDecision(id, "approve"); void pc?.reload(); } else if (o.kind === "failed") setErr(id, o.error);
          });
          watchers.current.add(cancel);
        } else props.onDecision(i.id, "approve");
      } else props.onDecision(i.id, "approve");
    } else props.onDecision(i.id, kind === "approve" ? "approve" : "ignore");
    if (ok && still) { if (track) setRunning(m => ({ ...m, [i.id]: `Running: ${still}\u2026` })); setErr(i.id); deselect([i.id]); return { state: "running" }; }
    if (ok) { setDone(d => ({ ...d, [i.id]: kind === "approve" ? "Approved" : "Skipped" })); setErr(i.id); deselect([i.id]); return { state: "ok" }; }
    setErr(i.id, why ?? `Could not ${kind === "approve" ? "approve" : "skip"} this email.`);
    return { state: "failed", reason: why };
  };
  const move = async (i: Item, to: string | null, restore?: ExampleRestore[]): Promise<boolean> => {
    const p = propOf(i);
    // A pending host proposal for the old bucket must not run: reject it first, and do not move if that fails.
    if (p && p.state === "pending" && pc && !pc.sample && !(await pc.ignore(p.id, { quiet: true }))) { setErr(i.id, "Could not cancel Scout's pending action, so the email was not moved."); return false; }
    const err = props.onMoveItem ? await (restore ? props.onMoveItem(i.id, i.ownerBucketId ?? NO_BUCKET, to, restore) : props.onMoveItem(i.id, i.ownerBucketId ?? NO_BUCKET, to)) : "This screen cannot move emails.";
    if (err) { setErr(i.id, `Could not move this email: ${err}`); return false; }
    setErr(i.id);
    deselect([i.id]);
    return true;
  };
  /**
   * One Gmail label change on emails, one call per account and per message (the same path for all three actions):
   * Archive (removes INBOX), Mark as read (removes UNREAD, the rows stay) and Mark as read and archive (both, in one call per message).
   * Optimistic: the selection clears at once, archiving rows leave the list and read rows render as read, "Archiving N emails…" shows while the host works,
   * and only the emails the host did not change come back (re-selected, un-hidden or bold again) with the host's error text.
   */
  const changeMail = async (action: MailAction, list: Item[]) => {
    const text = MAIL_TEXT[action];
    const hides = action !== "read";
    const todo = list.filter(i => !mailInflight.current.has(i.id));
    if (busy || todo.length === 0) return;
    const unarchivable: string[] = [];
    const byAccount = new Map<string, Item[]>();
    for (const i of todo) {
      const src = sourceOf(i);
      const account = src?.kind === "gmail" && src.account.includes("@") ? src.account.toLowerCase() : undefined;
      if (!account || !i.externalId) { unarchivable.push(`"${i.title}" is not a Gmail message Scout can ${action === "archive" ? "archive" : action === "read" ? "mark as read" : "mark as read and archive"}`); continue; }
      byAccount.set(account, [...(byAccount.get(account) ?? []), i]);
    }
    const hide = [...byAccount.values()].flat();
    if (hide.length === 0) { setArchNote({ text: `${text.what} failed: ${unarchivable.join("; ")}`, error: true }); return; }
    const hideIds = hide.map(i => i.id);
    for (const id of hideIds) mailInflight.current.add(id);
    if (hides) setGone(g => new Set([...g, ...hideIds]));
    else setReadIds(r => new Set([...r, ...hideIds]));
    deselect(hideIds);
    setArchNote(undefined);
    setArchDone(undefined);
    setArchVerb(action);
    if (archDoneTimer.current) clearTimeout(archDoneTimer.current);
    setArchPending(n => n + hide.length);
    const call = (account: string, ids: string[]) => action === "archive" ? (props.archiveMail ?? archiveMail)(account, ids) : (props.markReadMail ?? markReadMail)(account, ids, action === "read_archive");
    const event = action === "archive" ? "scout-archive" : "scout-mark-read";
    const okIds: string[] = [];
    const back: string[] = [];
    const reasons: string[] = [];
    await Promise.all([...byAccount].map(async ([account, list]) => {
      try {
        const r = await call(account, list.map(i => i.externalId!)) as { archived?: string[]; done?: string[]; failed?: { id: string; error: string }[]; label_patch_error?: string } | undefined | void;
        const failedExt = new Map((r?.failed ?? []).map(f => [f.id, f.error] as const));
        // A host that predates per-message results answers `{}` only when every message was changed.
        const reported = r?.archived ?? r?.done;
        const changed = reported ? new Set(reported) : undefined;
        for (const i of list) {
          const err = failedExt.get(i.externalId!) ?? (changed && !changed.has(i.externalId!) ? `the host did not report it as ${text.marked}` : undefined);
          if (err === undefined) okIds.push(i.id); else { back.push(i.id); reasons.push(`${account}: ${err}`); }
        }
        if (failedExt.size) console.error(`${event}.partial_failure`, { action, account, requested: list.length, failed: failedExt.size, first: [...failedExt.values()][0] });
        if (r?.label_patch_error) console.error(`${event}.label_patch_failed`, { action, account, message: r.label_patch_error });
      } catch (e) {
        const message = archiveErrorText(e, text.what);
        console.error(`${event}.${action === "archive" ? "archive_failed" : "failed"}`, { action, account, count: list.length, message });
        back.push(...list.map(i => i.id));
        reasons.push(`${account}: ${message}`);
      }
    }));
    for (const id of hideIds) mailInflight.current.delete(id);
    if (back.length) {
      if (hides) setGone(g => { const n = new Set(g); for (const id of back) n.delete(id); return n; });
      else setReadIds(r => { const n = new Set(r); for (const id of back) n.delete(id); return n; });
      setSelected(s => new Set([...s, ...back]));
    }
    setArchPending(n => Math.max(0, n - hide.length));
    const unique = [...new Set([...reasons, ...unarchivable])];
    const total = hide.length + unarchivable.length;
    const failedCount = back.length + unarchivable.length;
    if (failedCount) {
      setArchNote({
        text: action === "archive"
          ? `Archive failed for ${failedCount} of ${total} ${total === 1 ? "email" : "emails"}${okIds.length ? ` (${okIds.length} archived)` : ""}: ${unique.join("; ")}`
          : `Marked ${okIds.length} of ${total} ${text.marked}; ${failedCount} failed: ${unique.join("; ")}${back.length ? " (still selected, try again)" : ""}`,
        error: true,
      });
    }
    if (okIds.length) {
      setArchDone(`${text.done} ${okIds.length} ${okIds.length === 1 ? "email" : "emails"}${text.doneTail}`);
      archDoneTimer.current = setTimeout(() => setArchDone(undefined), 4000);
      if (hides && archOpen) fetchArchived(false);
    }
  };
  const archiveSelected = () => changeMail("archive", archiveItems);
  /** What Mark as read acts on: every selected email of a Gmail inbox, in a bucket or not (read state does not interfere with buckets). One without a Gmail message id is named in the failure note, not skipped silently. */
  const readItems = chosen.filter(i => sourceOf(i)?.kind === "gmail");
  const noBucketCount = useMemo(() => unbucketedEmails(state).length, [state]);
  const findSuggestions = () => {
    if (!props.onFindSuggestions || finding) return;
    setFinding(true);
    setFindError(undefined);
    new Promise(resolve => resolve(props.onFindSuggestions!())).catch(e => {
      const message = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
      console.error("scout-inflow.find_suggestions_failed", { message });
      setFindError(`Could not find new suggestions: ${message}`);
    }).finally(() => setFinding(false));
  };
  /** One sequential pass; progress shows while it runs and every failure is named afterwards. */
  const run = async (kind: "approve" | "move", list: Item[], scope: string, to?: string | null, key = scope) => {
    const todo = kind === "move" ? list.filter(i => (hasBucket(state, i) ? i.ownerBucketId! : null) !== (to ?? null)) : list.filter(i => !inflightRef.current.has(i.id));
    if (todo.length === 0 || busy) return;
    const put = (o: Op) => (kind === "approve" ? setApproveOps(m => ({ ...m, [key]: o })) : setOp(o));
    if (kind === "approve") { for (const i of todo) inflightRef.current.add(i.id); setInflight(new Set(inflightRef.current)); }
    const failed: string[] = [];
    const reasons: string[] = [];
    let n = 0, still = 0;
    const target = kind === "move" ? nameOf(to ?? null) : undefined;
    put({ kind, scope, done: 0, total: todo.length, failed, reasons, still, running: true, target });
    for (const i of todo) {
      let d: Decided;
      try { d = kind === "move" ? ((await move(i, to ?? null)) ? { state: "ok" } : { state: "failed", reason: errors[i.id] }) : await decide(i, kind); }
      finally { if (kind === "approve") { inflightRef.current.delete(i.id); setInflight(new Set(inflightRef.current)); } }
      if (d.state === "ok") n += 1; else if (d.state === "running") still += 1; else { failed.push(i.title); reasons.push(d.reason ?? ""); }
      put({ kind, scope, done: n, total: todo.length, failed: [...failed], reasons: [...reasons], still, running: n + still + failed.length < todo.length, target });
    }
  };

  /**
   * Takes emails out of their bucket. move_item records each as a NEGATIVE example of the old bucket and leaves it in No bucket.
   * The email's prior example membership in its bucket is captured first; Undo passes it back as `restore`, so ownership AND the bucket's
   * example lists return to exactly what they were (the negative entry is dropped; a positive is only re-added if it was one before).
   */
  const removeFromBucket = async (list: Item[], scope: string) => {
    const todo = list.filter(i => hasBucket(state, i) && !inflightRef.current.has(i.id));
    if (todo.length === 0 || busy) return;
    const failed: string[] = [];
    const moved: Moved[] = [];
    const bucketNames = [...new Set(todo.map(i => bucketOf(i)!.name))];
    setOp({ kind: "remove", scope, done: 0, total: todo.length, failed, running: true });
    for (const i of todo) {
      const from = i.ownerBucketId!;
      const was = exampleOf(bucketOf(i)!, i.id) ?? "none";
      if (await move(i, null)) moved.push({ id: i.id, from, was }); else failed.push(i.title);
      setOp({ kind: "remove", scope, done: moved.length, total: todo.length, failed: [...failed], running: moved.length + failed.length < todo.length });
    }
    const where = bucketNames.length === 1 ? bucketNames[0]! : `${bucketNames.length} buckets`;
    const message = moved.length
      ? `Removed ${moved.length} from ${where}. They're now examples of what ${bucketNames.length === 1 ? where : "those buckets"} ${bucketNames.length === 1 ? "is" : "are"} not.`
      : `Removed 0 of ${todo.length} from ${where}`;
    setOp({ kind: "remove", scope, done: moved.length, total: todo.length, failed, running: false, message, undo: moved.length ? moved : undefined });
  };
  /** Puts removed emails back in their old bucket and its examples exactly as they were. */
  const undoRemove = async (moves: Moved[]) => {
    if (busy) return;
    const failed: string[] = [];
    let n = 0;
    setOp({ kind: "undo", scope: `${moves.length} emails`, done: 0, total: moves.length, failed, running: true });
    for (const m of moves) {
      const it = byId.get(m.id);
      if (!it || hasBucket(state, it)) { failed.push(it?.title ?? m.id); continue; }
      if (await move(it, m.from, [{ bucketId: m.from, was: m.was }])) n += 1; else failed.push(it.title);
    }
    setOp({ kind: "undo", scope: `${moves.length} emails`, done: n, total: moves.length, failed, running: false, message: `Put ${n} of ${moves.length} back in their bucket` });
  };

  /** Same `auto.activate` the bucket editor's mode control calls, so the host's checks apply. The group shows the host's persisted mode, so a failed change leaves the old segment selected and an error note is shown. */
  const setMode = async (bucket: Bucket, mode: AutoMode) => {
    const auto = props.auto;
    if (!auto) return;
    setModeBusy(b => new Set(b).add(bucket.id));
    setModeNote(n => { const { [bucket.id]: _gone, ...rest } = n; return rest; });
    const r = await auto.activate(bucket.id, mode);
    setModeBusy(b => { const n = new Set(b); n.delete(bucket.id); return n; });
    const done = { automatic: `${bucket.name} now approves on its own. Every step is logged and can be undone.`, training: `${bucket.name} is on Baby monitor: you approve each action.`, draft: `${bucket.name} is off: Scout does nothing with it.` }[mode];
    setModeNote(n => ({ ...n, [bucket.id]: r.ok ? { text: done, error: false } : { text: `Could not switch ${bucket.name}: ${r.message}`, error: true } }));
  };
  const toggle = (id: string, on: boolean) => setSelected(s => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const setMany = (ids: string[], on: boolean) => setSelected(s => { const n = new Set(s); for (const id of ids) { if (on) n.add(id); else n.delete(id); } return n; });

  const sections = useMemo(() => {
    if (!grouped) return [];
    const by = new Map<string, Item[]>();
    for (const i of rows) { const k = effectiveOwnerId(state, i); by.set(k, [...(by.get(k) ?? []), i]); }
    return [...by.entries()].map(([id, items]) => {
      const bucket = state.buckets.buckets.find(b => b.id === id);
      // Stable sort keeps newest-first among equals.
      return { id, bucket, items: bucket ? [...items].sort((x, y) => sureRank(matchOf(bucket, y)) - sureRank(matchOf(bucket, x))) : items };
    })
      .sort((a, b) => (a.id === NO_BUCKET ? 1 : 0) - (b.id === NO_BUCKET ? 1 : 0) || (a.bucket?.priority ?? 999) - (b.bucket?.priority ?? 999) || a.id.localeCompare(b.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grouped, rowIds, state.buckets.buckets, state.items.items, props.auto?.buckets, state.sample]);
  /**
   * Baby monitor note rewrites (`note:<id>` proposals) have no inbox email, so no row. They are listed under their bucket's group (a group of their own when the
   * bucket has no email rows) and are NOT part of the group's bulk "Approve (N)": that bulk approve runs email rows (`decide` / `scout_auto_run_item`), a note proposal
   * is approved through its own button (`scout_auto_respond`). They show in the grouped and the flat view, and are hidden only while a mail search is active.
   */
  const noteProposals: ProposalView[] = useMemo(() => (pc ? pc.proposals.filter(p => isNoteProposal(p) && p.state !== "rejected" && (filter === "all" || (() => { const b = state.buckets.buckets.find(x => x.id === p.bucket_id); return !!b && inboxMatchesBucket(filter, b); })())) : []), [pc, filter, state.buckets.buckets]);
  const noteRowsOf = (bucketId: string) => (searching ? [] : noteProposals.filter(p => p.bucket_id === bucketId));
  const noteTitleOf = (p: ProposalView): { title: string; before?: string } => {
    const bucket = state.buckets.buckets.find(b => b.id === p.bucket_id);
    const hostNote = props.auto?.buckets[p.bucket_id]?.notes?.find(n => n.note_id === noteIdOfProposal(p));
    const stepId = noteProposalContent(p).stepId;
    return { title: hostNote?.title || bucket?.steps.find(s => s.id === stepId)?.noteTitle?.trim() || bucket?.name || p.bucket_id, before: hostNote?.markdown };
  };
  const renderNoteProposals = (bucketId: string) => {
    const list = noteRowsOf(bucketId);
    if (!list.length) return null;
    return <ul className="inb-list" aria-label="Proposed note updates" data-testid={`note-proposals-${bucketId || "none"}`}>
      {list.map(p => { const t = noteTitleOf(p); return <NoteProposalRow key={p.id} proposal={p} controller={pc!} noteTitle={t.title} currentMarkdown={t.before} bucketName={state.buckets.buckets.find(b => b.id === p.bucket_id)?.name} />; })}
    </ul>;
  };
  const noteOnlySections = grouped && !searching ? [...new Set(noteProposals.map(p => p.bucket_id))].filter(id => !sections.some(sec => sec.id === id)) : [];
  /** A group whose bucket has no entry in a loaded, healthy auto state is a bug (the host lists every bucket): logged once per bucket, and the group shows "mode unknown", never Off. */
  const modeViewOf = (id: string): ModeView => {
    const a = props.auto;
    if (state.sample || !a) return { kind: "sample" };
    if (a.error) return { kind: "error", message: a.error };
    if (!a.loaded) return { kind: "loading" };
    const row = a.buckets[id];
    return row ? { kind: "mode", mode: row.mode, paused: row.paused } : { kind: "unknown" };
  };
  const missingModeIds = grouped ? sections.filter(sec => sec.bucket && modeViewOf(sec.id).kind === "unknown").map(sec => sec.id) : [];
  const loggedMissing = useRef(new Set<string>());
  const missingKey = missingModeIds.join("|");
  useEffect(() => {
    for (const id of missingModeIds) if (!loggedMissing.current.has(id)) { loggedMissing.current.add(id); console.error("scout.inflow.mode_missing", { bucketId: id }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missingKey]);
  const queueIds = grouped ? sections.flatMap(s => s.items.map(i => i.id)) : rows.map(i => i.id);

  /** Touch long-press enters selection (mouse and pen keep click / checkbox). Moving more than 8px cancels it, so scrolling never selects. */
  const startPress = (e: React.PointerEvent, id: string) => {
    if (e.pointerType !== "touch" || (e.target as HTMLElement).closest("button, input, a, [role=menuitem]")) return;
    const st = press.current;
    clearTimeout(st.timer);
    st.fired = false; st.x = e.clientX; st.y = e.clientY;
    st.timer = setTimeout(() => { st.fired = true; setSelected(s => { const n = new Set(s); n.add(id); return n; }); navigator.vibrate?.(8); }, LONG_PRESS_MS);
  };
  const movePress = (e: React.PointerEvent) => { const st = press.current; if (st.timer && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 8) { clearTimeout(st.timer); st.timer = undefined; } };
  const endPress = () => { clearTimeout(press.current.timer); press.current.timer = undefined; };

  /**
   * Rows are memoised (InboxRow): everything a row shows is computed here and passed as primitives or stable references, and its callbacks
   * (`rowActions`) keep one identity and call the latest closures below, so a row re-renders only when its own data, selection or state changes.
   */
  const latestRow = useRef<RowActions>(null as unknown as RowActions);
  latestRow.current = {
    open: id => { if (press.current.fired) { press.current.fired = false; return; } props.onOpenItem({ itemId: id, queue: queueIds }); },
    dragStart: (e, id) => {
      endPress();
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("application/x-freddai-item", id);
      setDragId(id);
    },
    dragEnd: () => setDragId(undefined),
    startPress, movePress, endPress,
    contextMenu: e => { if (press.current.fired) e.preventDefault(); },
    toggle,
    move: (i, to) => { void move(i, to); },
    decide: (i, kind) => { void decide(i, kind); },
    openBucket: id => props.onOpenBucket?.(id),
  };
  const rowActions = useMemo<RowActions>(() => ({
    open: id => latestRow.current.open(id),
    dragStart: (e, id) => latestRow.current.dragStart(e, id),
    dragEnd: () => latestRow.current.dragEnd(),
    startPress: (e, id) => latestRow.current.startPress(e, id),
    movePress: e => latestRow.current.movePress(e),
    endPress: () => latestRow.current.endPress(),
    contextMenu: e => latestRow.current.contextMenu(e),
    toggle: (id, on) => latestRow.current.toggle(id, on),
    move: (i, to) => latestRow.current.move(i, to),
    decide: (i, kind) => latestRow.current.decide(i, kind),
    openBucket: id => latestRow.current.openBucket(id),
  }), []);
  const renderRow = (i: Item, inSection = false) => {
    const p = propOf(i);
    const outcome = outcomeOf(i);
    const finished = !!outcome || (!!p && !awaitsOwner(p));
    const blocked = busy || inflight.has(i.id);
    return <InboxRow key={i.id} item={i} inSection={inSection} bucket={bucketOf(i)} proposal={p} controller={!outcome && p && !awaitsOwner(p) ? pc : undefined}
      sender={senderOf(i) || (sourceOf(i) ? sourceName(sourceOf(i)!) : "Unknown sender")}
      unread={isUnreadItem(i) && !readIds.has(i.id)} actionable={isActionable(i)} outcome={outcome} finished={finished} reason={reasonOf(i)} action={actionOf(i)} retry={retryable(i)}
      selected={selected.has(i.id)} error={errors[i.id]} decided={!!done[i.id]} matches={hits?.get(i.id)}
      draggable={!!(props.intakeActive && props.onMoveItem && grouped && !blocked && !finished)} blocked={blocked}
      owned={hasBucket(state, i)} buckets={state.buckets.buckets} now={now} canMove={!!props.onMoveItem} canOpenBucket={!!props.onOpenBucket} onUndo={props.onUndo} actions={rowActions} />;
  };

  const pillBuckets = pickable(state.buckets.buckets, barItems[0]?.workspaceId, barItems.length ? barItems : filter && filter !== "all" ? [{ id: "inbox-filter", sourceId: filter }] : []).filter(b => !search.trim() || b.name.toLowerCase().includes(search.trim().toLowerCase()));
  /** A bucket belongs to exactly one inbox, so a selection spanning several inboxes can neither be sent to a bucket nor start a new one. */
  const MULTI_INBOX_REASON = "Select emails from one inbox";
  const multiInbox = new Set(barItems.map(i => i.sourceId)).size > 1;
  const countText = searching ? `${rows.length} of ${scoped.length}` : `${rows.length} ${rows.length === 1 ? "email" : "emails"}`;
  const allPick = pickable(state.buckets.buckets, barItems[0]?.workspaceId, barItems.length ? barItems : filter && filter !== "all" ? [{ id: "inbox-filter", sourceId: filter }] : []);
  const assign = async (to: string | null) => {
    setPicker(false); setSearch("");
    const picked = archChosen;
    if (to && picked.length) {
      const err = props.onAddArchived ? await props.onAddArchived(to, picked.map(r => toArchivedExample(r, Date.now()))) : "This screen cannot save archived examples.";
      if (err) setArchNote({ text: `Could not add ${picked.length} archived ${picked.length === 1 ? "email" : "emails"} to ${nameOf(to)}: ${err}`, error: true });
      else { setArchNote({ text: `Added ${picked.length} archived ${picked.length === 1 ? "email" : "emails"} to ${nameOf(to)} as examples.`, error: false }); setArchSel(s => { const n = new Set(s); for (const r of picked) n.delete(r.messageId); return n; }); }
    }
    if (barItems.length) void run("move", barItems, `${barItems.length} selected`, to);
  };

  return (
    <TooltipProvider>
    <div className="inb" data-testid="inflow-inbox" data-selecting={selectedCount > 0 || undefined}>
      <div className="inb-summary">
        <InflowSummary state={state} now={now} check={check} earlier={earlierOpen} proposals={pc?.history} proposalsError={pc?.historyError} onOpenBucket={props.onOpenBucket} action={<Button className="inb-finish" disabled={busy || inflight.size > 0} onClick={onFinish}>{props.intakeActive ? "Finish review" : "Finish inflow"}</Button>} />
        <FailedActions state={state} controller={pc} runApi={props.runApi} isListed={id => rows.some(r => r.id === id)} />
      </div>
      <div className="inb-top">
        {selectedCount > 0 && (
          <div className="inb-selbar">
            <button type="button" className="inb-selbar-x" aria-label="Exit selection" onClick={() => { setSelected(new Set()); setArchSel(new Set()); setPicker(false); }}><X size={20} /></button>
            <span className="inb-selbar-n" aria-label={`${selectedCount} selected`}>{selectedCount}</span>
            <button type="button" className="inb-selbar-all" onClick={() => setSelected(allOn ? new Set() : new Set(rows.map(i => i.id)))}><CheckCheck size={16} aria-hidden />{allOn ? "Select none" : "Select all"}</button>
          </div>
        )}
        <div className="inb-bar" role="toolbar" aria-label="Inbox filters">
          <CheckCell label="Select all emails" checked={allOn} disabled={rows.length === 0} indeterminate={chosen.length > 0 && !allOn}
            onToggle={v => setSelected(v ? new Set(rows.map(i => i.id)) : new Set())} />
          {props.intakeActive && <select aria-label="Item type" className="rounded-md border bg-background px-2 py-1 text-xs"
            value={itemType} onChange={e => { setItemType(e.target.value); setSelected(new Set()); setArchSel(new Set()); }}>
            <option value="all">All types</option>
            <option value="email">Email</option>
            {[...new Set(all.map(i => i.type))].filter(t => t !== "email").map(t => <option key={t} value={t}>{t.replace("_", " ")}</option>)}
          </select>}
          <label className="inb-switch"><input type="checkbox" role="switch" checked={grouped} onChange={e => setGrouped(e.target.checked)} />Group by bucket</label>
          <div className="inb-find" role="search">
            <Search className="inb-find-ico" size={15} aria-hidden />
            <input ref={findRef} type="text" className="inb-find-input" aria-label="Search mail" placeholder="Search mail" autoComplete="off" spellCheck={false} value={query}
              onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery(""); } }} />
            {query && <button type="button" className="inb-find-x" aria-label="Clear search" onClick={() => { setQuery(""); findRef.current?.focus(); }}><X size={14} aria-hidden /></button>}
          </div>
          <span className="inb-count" data-testid="inbox-count">{countText}</span>
        </div>
        {pc?.loadError && <div className="inb-note inb-note-error" role="alert">{pc.loadError}</div>}
        {(archPending > 0 || archDone) && (
          <div className="inb-note inb-archiving" role="status" aria-live="polite" data-testid="archive-progress">
            {archPending > 0 && <Loader2 size={12} className="animate-spin" aria-hidden />}
            {archPending > 0 ? `${MAIL_TEXT[archVerb].progress} ${archPending} ${archPending === 1 ? "email" : "emails"}${MAIL_TEXT[archVerb].progressTail}…` : archDone}
          </div>
        )}
        {[...(op ? [{ o: op, key: "" }] : []), ...Object.entries(approveOps).map(([key, o]) => ({ o, key }))].map(({ o: op, key }) => (
          <div key={key || "op"} className={`inb-note${!op.running && op.failed.length ? " inb-note-error" : ""}`} role={!op.running && op.failed.length ? "alert" : "status"} data-testid="bulk-progress" data-scope={op.scope}>
            {op.running ? `${VERB[op.kind][0]} ${op.done + op.failed.length + 1} of ${op.total} (${op.scope})`
              : `${op.message ?? `${VERB[op.kind][1]} ${op.done} of ${op.total}${op.target ? ` to ${op.target}` : ""} (${op.scope})`}${op.still ? `, ${op.still} still running` : ""}${op.failed.length ? `, ${op.reasons ? bulkFailureText(op.failed, op.reasons) : `${op.failed.length} failed: ${op.failed.join(", ")} (see the rows)`}` : ""}`}
            {!op.running && op.undo && <> · <button type="button" className="inb-undo" onClick={() => void undoRemove(op.undo!)}>Undo</button></>}
            {!op.running && <button type="button" className="inb-note-x" aria-label="Dismiss" onClick={() => (key ? setApproveOps(m => { const { [key]: _gone, ...rest } = m; return rest; }) : setOp(undefined))}><X size={12} /></button>}
          </div>
        ))}
      </div>

      <div className="inb-find-row">
        <button type="button" className="inb-find" data-testid="find-new-suggestions" disabled={!props.onFindSuggestions || finding || noBucketCount === 0} title={noBucketCount === 0 ? "Every email is already in a bucket" : undefined} onClick={findSuggestions}>
          {finding ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <Search size={12} aria-hidden />}Find new suggestions
        </button>
        <button type="button" className="inb-find inb-sugg-btn" data-testid="open-suggestions" aria-expanded={suggestionsOpen} aria-controls="sov-suggestions-row" onClick={() => setSuggestionsOpen(o => !o)}>
          Suggestions<span className="inb-sugg-n" data-testid="suggestions-count">{topBarCounts(state).suggestionCount}</span>
        </button>
        {finding && <span className="inb-find-status" role="status" data-testid="finding-status">Looking for patterns in {noBucketCount} {noBucketCount === 1 ? "email" : "emails"}…</span>}
      </div>
      {findError && <div className="inb-note inb-note-error" role="alert" data-testid="find-error">{findError}<button type="button" className="inb-note-x" aria-label="Dismiss" onClick={() => setFindError(undefined)}><X size={12} /></button></div>}
      {suggestionsOpen && <SuggestionsRow state={state} onOpenItem={itemId => props.onOpenItem({ itemId })} onOpenBucket={props.onOpenBucket}
        onCreateSuggested={id => props.onAcceptSuggested?.(id)} onDismissSuggested={props.onDismissSuggested} creatingBucketId={props.creatingBucketId} onClose={() => setSuggestionsOpen(false)} />}
      {!suggestionsOpen && <SuggestionStrip state={state} selected={filter} onAccept={props.onAcceptSuggested} onDismiss={props.onDismissSuggested} />}
      {scoped.length === 0 && <div className="inb-empty"><InboxEmpty what="emails">No emails in this inbox.</InboxEmpty></div>}
      {scoped.length > 0 && rows.length === 0 && (
        <div className="inb-empty" data-testid="inbox-no-match">No emails match “{q}”<div><Button size="sm" variant="outline" className="inb-empty-btn" onClick={() => setQuery("")}>Clear search</Button></div></div>
      )}
      {!grouped && rows.length > 0 && <ul className="inb-list" data-testid="inbox-list">{rows.map(i => renderRow(i))}</ul>}
      {grouped && Object.entries(modeNote).filter(([id]) => !sections.some(s => s.id === id)).map(([id, note]) => (
        <div key={id} className={`inb-note${note.error ? " inb-note-error" : ""}`} role={note.error ? "alert" : "status"} data-testid={`mode-note-${id}`}>{note.text}<button type="button" className="inb-note-x" aria-label="Dismiss" onClick={() => setModeNote(n => { const { [id]: _gone, ...rest } = n; return rest; })}><X size={12} /></button></div>
      ))}
      {grouped && sections.map(sec => {
        const name = sec.bucket?.name ?? "No bucket";
        const key = sec.id || "none";
        const isOpen = !collapsed.has(key);
        const dragged = dragId && rows.find(i => i.id === dragId);
        const canDrop = dragged && !busy && !inflight.has(dragged.id) && (sec.bucket
          ? dragged.ownerBucketId !== sec.id && pickable(state.buckets.buckets, dragged.workspaceId, [dragged]).some(b => b.id === sec.id)
          : hasBucket(state, dragged));
        // Scoped to this group: its own selected rows if it has any, otherwise all of its rows (a selection in another group never changes this count).
        const hereSelected = props.intakeActive && sec.items.some(i => selected.has(i.id));
        const todo = sec.items.filter(i => isConfirmable(i) && (!hereSelected || selected.has(i.id)));
        // A bucket belongs to exactly one inbox: its header names that inbox (not "N workspaces"), so same-named buckets on different inboxes stay apart.
        const inbox = sec.bucket ? state.items.sources.find(x => x.id === sec.bucket!.sourceIds[0]) : undefined;
        // The workspace shown is the inbox's (an item is in its inbox's workspace), else the bucket's, else its first row's.
        const wsId = inbox?.workspaceId ?? sec.bucket?.workspaceId ?? sec.items[0]?.workspaceId;
        const ws = state.items.workspaces.find(w => w.id === wsId);
        const nSel = sec.items.filter(i => selected.has(i.id)).length;
        const editSide = !!sec.bucket && !!props.onEditBucketSide;
        const selHere = sec.bucket ? sec.items.filter(i => selected.has(i.id)) : [];
        const modeBlock = sec.bucket && props.auto ? bucketModeBlocks({ bucket: sec.bucket, sources: state.items.sources, auto: props.auto, sample: state.sample }) : undefined;
        const autoBusy = modeBusy.has(sec.id);
        const aop = approveOps[key];
        const approving = !!aop?.running;
        const note = modeNote[sec.id];
        return (
          <section key={key} className="inb-section" data-drop={canDrop || undefined}
            onDragOver={e => { if (canDrop) e.preventDefault(); }}
            onDrop={e => {
              if (!canDrop || !dragged || e.dataTransfer.getData("application/x-freddai-item") !== dragged.id) return;
              e.preventDefault();
              setDragId(undefined);
              if (sec.bucket) void run("move", [dragged], name, sec.id);
              else void removeFromBucket([dragged], name);
            }}
            aria-label={name} data-testid={`inbox-section-${key}`}>
            <div className="inb-shead">
              <CheckCell label={`Select all in ${name}`} checked={nSel === sec.items.length} indeterminate={nSel > 0 && nSel < sec.items.length} onToggle={v => setMany(sec.items.map(i => i.id), v)} />
              <div className="inb-sname">
                <button type="button" className="inb-collapse" aria-expanded={isOpen} aria-label={`${isOpen ? "Collapse" : "Expand"} ${name}`} onClick={() => setCollapsed(c => { const n = new Set(c); if (n.has(key)) n.delete(key); else n.add(key); return n; })}>
                  {isOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                  {!editSide && <>{sec.bucket && <span className="inb-code">{sec.bucket.code}</span>}<strong>{name}</strong></>}
                </button>
                {editSide && <button type="button" className="inb-namebtn" title="Edit bucket" aria-label={`Edit bucket ${name}`} onClick={() => props.onEditBucketSide!(sec.id)}><span className="inb-code">{sec.bucket!.code}</span><strong>{name}</strong></button>}
                {sec.bucket && props.onOpenBucket && <button type="button" className="inb-openbucket" title={`Open bucket ${name}`} aria-label={`Open bucket ${name}`} onClick={() => props.onOpenBucket!(sec.id)}><ExternalLink size={14} aria-hidden /></button>}
                {sec.bucket && <span className="inb-muted" data-testid={`group-inbox-${key}`}>{ws && <span className="inb-dot" style={{ background: ws.color }} />}{ws ? `${ws.name} › ` : ""}{inbox ? inboxName(inbox) : "No inbox chosen"}</span>}
              </div>
              <span className="inb-count">{sec.items.length}</span>
              <span className="inb-spacer" />
              {sec.bucket && props.auto && modeBlock && <ModeGroup name={name} view={modeViewOf(sec.id)} blocks={modeBlock} busy={busy || autoBusy || approving} onPick={m => void setMode(sec.bucket!, m)} />}
              {sec.bucket && <>
                {selHere.length > 0 && <Button size="sm" variant="outline" className="inb-remove" disabled={busy} title={`Remove ${selHere.length} from this bucket`} onClick={() => void removeFromBucket(selHere, name)}><FolderMinus size={14} aria-hidden />Remove ({selHere.length})</Button>}
                <Button size="sm" className="inb-approve" disabled={busy || approving || todo.length === 0} aria-busy={approving || undefined} data-loading={approving || undefined} title={approving ? `${VERB.approve[0]} ${aop!.done + aop!.failed.length + 1} of ${aop!.total} in ${name}` : `${allRetry(todo) ? "Retry" : "Approve"} ${todo.length} in ${name}`} onClick={() => void run("approve", todo, name, undefined, key)}>{approving ? <><Loader2 size={14} className="animate-spin" aria-hidden />{VERB.approve[0]} {Math.min(aop!.done + aop!.failed.length + 1, aop!.total)} of {aop!.total}…</> : <>{allRetry(todo) ? "Retry" : "Approve"} ({todo.length})</>}</Button>
              </>}
            </div>
            {note && <div className={`inb-note${note.error ? " inb-note-error" : ""}`} role={note.error ? "alert" : "status"} data-testid={`mode-note-${key}`}>{note.text}<button type="button" className="inb-note-x" aria-label="Dismiss" onClick={() => setModeNote(n => { const { [sec.id]: _gone, ...rest } = n; return rest; })}><X size={12} /></button></div>}
            {isOpen && <ul className="inb-list">{sec.items.map(i => renderRow(i, sec.id !== NO_BUCKET || !bucketOf(i)))}</ul>}
            {isOpen && sec.bucket && renderNoteProposals(sec.id)}
          </section>
        );
      })}
      {noteOnlySections.map(id => {
        const bucket = state.buckets.buckets.find(b => b.id === id);
        const name = bucket?.name ?? id;
        return (
          <section key={`note-${id}`} className="inb-section" aria-label={name} data-testid={`inbox-section-${id}`}>
            <div className="inb-shead">
              <div className="inb-sname">{bucket && <span className="inb-code">{bucket.code}</span>}<strong>{name}</strong></div>
              <span className="inb-count">{noteRowsOf(id).length}</span>
              <span className="inb-spacer" />
              {bucket && props.onOpenBucket && <button type="button" className="inb-openbucket" title={`Open bucket ${name}`} aria-label={`Open bucket ${name}`} onClick={() => props.onOpenBucket!(id)}><ExternalLink size={14} aria-hidden /></button>}
            </div>
            {renderNoteProposals(id)}
          </section>
        );
      })}
      {!grouped && !searching && noteProposals.length > 0 && (
        <section className="inb-section" aria-label="Proposed note updates" data-testid="inbox-note-proposals">
          {[...new Set(noteProposals.map(p => p.bucket_id))].map(id => <div key={id}>{renderNoteProposals(id)}</div>)}
        </section>
      )}

      {archNote && <div className={`inb-note${archNote.error ? " inb-note-error" : ""}`} role={archNote.error ? "alert" : "status"} data-testid="archived-note">{archNote.text}<button type="button" className="inb-note-x" aria-label="Dismiss" onClick={() => setArchNote(undefined)}><X size={12} /></button></div>}
      {!archOpen && (
        <div className="inb-archive-more">
          <Button variant="ghost" size="sm" className="inb-archive-btn" onClick={openArchived}><Archive size={14} aria-hidden />{q ? `Search archived mail for “${q}”` : "Show archived mail"}</Button>
        </div>
      )}
      {archOpen && (
        <section className="inb-archived" aria-label="Archived mail" data-testid="archived-section">
          <div className="inb-archived-head">
            <Archive size={14} aria-hidden /><strong>Archived</strong>
            <span className="inb-muted">{q ? `Matching “${q}”. ` : ""}Past mail you can use as examples. Scout never acts on it.</span>
            <span className="inb-spacer" />
            <Button variant="ghost" size="sm" onClick={hideArchived}>Hide archived</Button>
          </div>
          {arch.error && <div className="inb-note inb-note-error" role="alert" data-testid="archived-error">{arch.error} <Button size="sm" variant="outline" onClick={() => fetchArchived(false)}>Retry</Button></div>}
          {arch.accountErrors.map(e => <div key={e.account} className="inb-note inb-note-error" role="alert">{e.account}: {e.message}</div>)}
          {arch.loading && arch.rows.length === 0 && <div className="inb-empty inb-archived-state" role="status">Searching archived mail…</div>}
          {arch.loaded && !arch.loading && !arch.error && arch.rows.length === 0 && <div className="inb-empty inb-archived-state" data-testid="archived-empty">No archived mail matches.</div>}
          {arch.rows.length > 0 && (
            <ul className="inb-list" data-testid="archived-list">
              {arch.rows.map(r => {
                const on = archSel.has(r.messageId);
                const sender = archivedSender(r);
                return (
                  <li key={r.messageId} className="inb-row" data-testid={`archived-row-${r.messageId}`} data-selected={on || undefined} onClick={() => toggleArch(r.messageId)}>
                    <span className="inb-avatar" aria-hidden style={{ "--hue": hueOf(sender) } as React.CSSProperties}>{on ? <Check size={20} /> : initialOf(sender)}</span>
                    <CheckCell label={`Select archived: ${r.subject || sender}`} checked={on} onToggle={() => toggleArch(r.messageId)} />
                    <button type="button" className="inb-open" aria-pressed={on}>
                      <span className="inb-sender">{sender}</span>
                      <span className="inb-text"><span className="inb-subject">{r.subject || "(No subject)"}</span>{r.snippet && <span className="inb-snippet">{decodeHtmlEntities(r.snippet)}</span>}</span>
                    </button>
                    <span className="inb-meta"><span className="inb-tag inb-tag-archived" data-testid="archived-badge"><Archive size={12} aria-hidden />Archived</span></span>
                    <span className="inb-time">{r.date > 0 ? fmtListDate(r.date, now) : ""}</span>
                  </li>
                );
              })}
            </ul>
          )}
          {arch.next && <div className="inb-archive-more"><Button variant="outline" size="sm" disabled={arch.loading} onClick={() => fetchArchived(true)}>{arch.loading ? "Loading…" : "Load more"}</Button></div>}
        </section>
      )}

      {barCount > 0 && (
        <TooltipProvider>
          <div className="inb-pill" role="toolbar" aria-label="Selected emails" data-testid="inbox-pill">
            <span className="inb-pill-n">{barCount} selected</span>
            {multiInbox && <span className="inb-pill-reason" role="status" data-testid="pill-multi-inbox">{MULTI_INBOX_REASON}</span>}
            <div className="inb-pill-pick">
              <Tip text="Assign to bucket" side="top"><Button size="sm" variant="ghost" className="inb-pill-btn" disabled={busy || multiInbox} title={multiInbox ? MULTI_INBOX_REASON : undefined} aria-label="Assign to bucket" aria-expanded={picker} onClick={() => setPicker(p => !p)}><FolderInput className="inb-ico" size={20} aria-hidden /></Button></Tip>
              {picker && <div className="inb-scrim" onClick={() => setPicker(false)} aria-hidden />}
              {picker && (
                <div className="inb-picker" role="dialog" aria-label="Assign to bucket" onKeyDown={e => { if (e.key === "Escape") setPicker(false); }}>
                  {allPick.length > 8 && <input className="inb-search" autoFocus placeholder="Search buckets" aria-label="Search buckets" value={search} onChange={e => setSearch(e.target.value)} />}
                  <ul className="inb-picker-list">
                    {pillBuckets.map(b => <li key={b.id}><button type="button" onClick={() => void assign(b.id)}><span className="inb-code">{b.code}</span>{b.name}</button></li>)}
                    {pillBuckets.length === 0 && <li className="inb-muted inb-picker-empty">No bucket matches.</li>}
                  </ul>
                  <button type="button" className="inb-picker-none" onClick={() => void assign(null)}>No bucket</button>
                </div>
              )}
            </div>
            {props.onCreateBucket && <Tip text="Create bucket from these" side="top"><Button size="sm" variant="ghost" className="inb-pill-btn" disabled={busy || multiInbox} title={multiInbox ? MULTI_INBOX_REASON : undefined} aria-label="Create bucket from these" onClick={() => (archChosen.length ? props.onCreateBucket!(barItems, archChosen.map(r => toArchivedExample(r, Date.now()))) : props.onCreateBucket!(barItems))}><FolderPlus className="inb-ico" size={20} aria-hidden /></Button></Tip>}
            {readItems.length > 0 && <Tip text="Mark as read" side="top"><Button size="sm" variant="ghost" className="inb-pill-btn" disabled={busy} aria-label="Mark as read" onClick={() => void changeMail("read", readItems)}><MailOpen className="inb-ico" size={20} aria-hidden /></Button></Tip>}
            {archiveItems.length > 0 && <Tip text="Mark as read and archive" side="top"><Button size="sm" variant="ghost" className="inb-pill-btn" disabled={busy} aria-label="Mark as read and archive" onClick={() => void changeMail("read_archive", archiveItems)}><MailCheck className="inb-ico" size={20} aria-hidden /></Button></Tip>}
            {archiveItems.length > 0 && <Tip text="Archive" side="top"><Button size="sm" variant="ghost" className="inb-pill-btn" disabled={busy} aria-label="Archive" onClick={() => void archiveSelected()}><Archive className="inb-ico" size={20} aria-hidden /></Button></Tip>}
            {!grouped && <>
              {chosenRemovable.length > 0 && <Tip text={`Remove from bucket (${chosenRemovable.length})`} side="top"><Button size="sm" variant="ghost" className="inb-pill-btn" disabled={busy} aria-label={`Remove from bucket (${chosenRemovable.length})`} onClick={() => void removeFromBucket(chosenRemovable, `${chosen.length} selected`)}><FolderMinus className="inb-ico" size={20} aria-hidden /></Button></Tip>}
              <Tip text={`${allRetry(chosenOpen) ? "Retry" : "Approve"} (${chosenOpen.length})`} side="top"><Button size="sm" className="inb-pill-btn inb-pill-approve" disabled={busy || !!approveOps.selection?.running || chosenOpen.length === 0} aria-label={`${allRetry(chosenOpen) ? "Retry" : "Approve"} (${chosenOpen.length})`} onClick={() => void run("approve", chosenOpen, `${chosen.length} selected`, undefined, "selection")}><Check className="inb-ico" size={20} aria-hidden /></Button></Tip>
            </>}
            <Tip text="Clear selection" side="top"><button type="button" className="inb-pill-x" aria-label="Clear selection" onClick={() => { setSelected(new Set()); setArchSel(new Set()); setPicker(false); }}><X size={14} aria-hidden /></button></Tip>
          </div>
        </TooltipProvider>
      )}
    </div>
    </TooltipProvider>
  );
}

/** Short button label for the proposed action: the first step of a chain, at most 20 characters. */
const shortAction = (a: string) => { const first = a.split(" → ")[0].trim(); return first.length > 20 ? `${first.slice(0, 19)}…` : first; };
/** What a row can call. The parent hands over one object that never changes identity (it forwards to the latest closures), so memoised rows keep bailing out. */
interface RowActions {
  open(id: string): void;
  dragStart(e: React.DragEvent, id: string): void;
  dragEnd(): void;
  startPress(e: React.PointerEvent, id: string): void;
  movePress(e: React.PointerEvent): void;
  endPress(): void;
  contextMenu(e: React.MouseEvent): void;
  toggle(id: string, on: boolean): void;
  move(item: Item, to: string | null): void;
  decide(item: Item, kind: "approve" | "skip"): void;
  openBucket(id: string): void;
}
/** Everything one row shows. Only primitives and references that change when the row's own data does, so React.memo's shallow compare is the row's "did anything change". */
interface InboxRowProps {
  item: Item;
  inSection: boolean;
  bucket: Bucket | undefined;
  proposal: ProposalView | undefined;
  /** Given only to a row that renders the proposal's own outcome card (the card state changes with the controller). */
  controller: InflowInboxProps["proposals"];
  sender: string;
  unread: boolean;
  actionable: boolean;
  outcome: string | undefined;
  finished: boolean;
  reason: string | null | undefined;
  action: string;
  retry: boolean;
  selected: boolean;
  error: string | undefined;
  /** An approve / skip on this row already finished this session (hides the Undo link). */
  decided: boolean;
  matches: readonly FuseResultMatch[] | undefined;
  draggable: boolean;
  /** A bulk run or an approve on this row is in flight: its controls are disabled. */
  blocked: boolean;
  /** The email is owned by a bucket that covers its inbox (offers "No bucket" in the move menu). */
  owned: boolean;
  buckets: Bucket[];
  now: number;
  canMove: boolean;
  canOpenBucket: boolean;
  onUndo: InflowInboxProps["onUndo"];
  actions: RowActions;
}
const InboxRow = memo(function InboxRow(r: InboxRowProps) {
  const { item: i, inSection, bucket: b, proposal: p, controller: pc, sender, unread, actionable, outcome, finished, reason, action, retry, selected: on, error, decided, matches, blocked, owned, actions } = r;
  const decidable = actionable && !!action;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const chip = <span className="inb-chip" data-none={b ? undefined : true}>{b ? b.name : "No bucket"}<ChevronDown size={11} aria-hidden /></span>;
  const m = matchOf(b, i);
  const matchTitle = !m ? "" : m.kind === "pct" ? `${Math.round(m.value * 100)}% sure this belongs in ${b!.name}` : m.kind === "you" ? `You put this in ${b!.name}` : "No confidence recorded";
  const menuBuckets = r.canMove && !inSection ? pickable(r.buckets, i.workspaceId, [i]) : [];
  const toggle = useCallback((v: boolean) => actions.toggle(i.id, v), [actions, i.id]);
  return (
    <li
      draggable={r.draggable}
      onDragStart={e => actions.dragStart(e, i.id)}
      onDragEnd={actions.dragEnd}
      className="inb-row" data-testid={`inbox-row-${i.id}`} data-selected={on || undefined} data-unread={unread || actionable || undefined} data-done={finished || undefined}
      onClick={() => actions.open(i.id)}
      onPointerDown={e => actions.startPress(e, i.id)} onPointerMove={actions.movePress} onPointerUp={actions.endPress} onPointerCancel={actions.endPress} onContextMenu={actions.contextMenu}>
      <span className="inb-avatar" aria-hidden style={{ "--hue": hueOf(sender) } as React.CSSProperties}>{on ? <Check size={20} /> : initialOf(sender)}</span>
      <CheckCell label={`Select ${i.title}`} checked={on} onToggle={toggle} />
      <button type="button" className="inb-open">
        <span className="inb-sender">{senderOf(i) ? <Hl text={sender} ranges={rangesFor(matches, i.from?.name?.trim() ? "name" : "email")} /> : sender}</span>
        <span className="inb-text"><span className="inb-subject"><Hl text={i.title} ranges={rangesFor(matches, "title")} /></span>{i.preview && <span className="inb-snippet">{decodeHtmlEntities(i.preview)}</span>}</span>
      </button>
      <span className="inb-meta" onClick={stop}>
        <InboxChip sourceId={i.sourceId} />
        {inSection ? null : r.canMove ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild><button type="button" className="inb-chipbtn" aria-label={`Bucket: ${b?.name ?? "No bucket"}. Change bucket`} disabled={blocked}>{chip}</button></DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="inb-menu">
              {b && r.canOpenBucket && <><DropdownMenuItem onSelect={() => actions.openBucket(b.id)}><ExternalLink size={14} aria-hidden />Open bucket</DropdownMenuItem><DropdownMenuSeparator /></>}
              <DropdownMenuLabel>Move to</DropdownMenuLabel>
              {menuBuckets.filter(x => x.id !== i.ownerBucketId).map(x => <DropdownMenuItem key={x.id} onSelect={() => actions.move(i, x.id)}>{x.name}</DropdownMenuItem>)}
              {owned && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => actions.move(i, null)}>No bucket</DropdownMenuItem></>}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : chip}
        {b && r.canOpenBucket && <button type="button" className="inb-openbucket" title={`Open bucket ${b.name}`} aria-label={`Open bucket ${b.name}`} onClick={() => actions.openBucket(b.id)}><ExternalLink size={14} aria-hidden /></button>}
        {!outcome && !finished && (action || reason) && (
          <span className="inb-act" data-swap={decidable || undefined}>
            {action && <span className="inb-tag" data-testid="action-tag" title={action}>{action}</span>}
            {reason && <span className="inb-tag inb-tag-amber" data-testid="needs-you" role="note" title={`Needs you: ${reason}`} aria-label={`Needs you: ${reason}`}>Review</span>}
          </span>
        )}
        {outcome && <span className="inb-outcome" role="status">{outcome === "Approved" ? <Tip text="Approved"><span className="inb-approved" role="img" aria-label="Approved"><Check size={14} aria-hidden /></span></Tip> : outcome}{i.proposalId && r.onUndo && !decided && <> · <UndoButton item={i} onUndo={r.onUndo} className="inb-undo" /></>}</span>}
        {pc && p && <span className="inb-outcome"><ProposalOutcome proposal={p} controller={pc} onUndo={r.onUndo} /></span>}
      </span>
      {m ? (
        <span className="inb-time inb-match" data-testid="match-chip" data-kind={m.kind} data-tone={m.kind === "pct" ? confidenceTone(m.value) : undefined}
          title={matchTitle} aria-label={matchTitle}><span className={`inb-conf${m.kind === "pct" ? ` inb-conf-${confidenceTone(m.value)}` : ""}`}>{m.kind === "pct" ? `${Math.round(m.value * 100)}%` : m.kind === "you" ? "You" : "—"}</span></span>
      ) : <span className="inb-time">{fmtListDate(i.receivedAt, r.now)}</span>}
      {decidable && (
        <span className="inb-hover" onClick={stop}>
          <Button size="sm" variant="outline" className="inb-go" disabled={blocked} title={action} aria-label={`${retry ? "Retry" : "Approve"}: ${action} — ${i.title}`} onClick={() => actions.decide(i, "approve")}>{retry ? "Retry" : shortAction(action)}</Button>
          <Button size="sm" variant="ghost" disabled={blocked} aria-label={`Skip ${i.title}`} onClick={() => actions.decide(i, "skip")}>Skip</Button>
        </span>
      )}
      {error && <p className="inb-error" role="alert">{error}</p>}
    </li>
  );
});

const MODE_OPTIONS: { value: AutoMode; tip: string }[] = [
  { value: "draft", tip: "Off: Scout does nothing with this bucket" },
  { value: "training", tip: "Baby monitor: Scout proposes each action and you approve it" },
  { value: "automatic", tip: "Automatic: Scout runs this bucket's steps on its own from now on" },
];

/** What a group's mode control shows. Only `mode` selects a segment; loading / error / unknown are shown as such, never as Off. */
export type ModeView = { kind: "mode"; mode: AutoMode; paused: boolean } | { kind: "sample" } | { kind: "loading" } | { kind: "error"; message: string } | { kind: "unknown" };
const VIEW_NOTE: Partial<Record<ModeView["kind"], string>> = { loading: "Checking mode\u2026", error: "Mode unavailable", unknown: "Mode unknown" };

/** Off / Baby monitor / Automatic as an icon-only radio group; mirrors the bucket editor's mode control (arrows move focus, Enter/Space selects). */
function ModeGroup({ name, view, blocks, busy, onPick }: { name: string; view: ModeView; blocks: { all?: string; automatic?: string }; busy: boolean; onPick(m: AutoMode): void }) {
  const mode = view.kind === "mode" ? view.mode : undefined;
  const unreadable = view.kind === "loading" || view.kind === "error" || view.kind === "unknown";
  const viewTip = view.kind === "error" ? `Automation is unavailable: ${view.message}` : view.kind === "loading" ? "Checking the host\u2026" : view.kind === "unknown" ? "Scout could not read this bucket's mode: the host has no entry for it." : undefined;
  const disabledOf = (v: AutoMode) => busy || unreadable || !!blocks.all || (v === "automatic" && !!blocks.automatic);
  const enabled = MODE_OPTIONS.filter(o => !disabledOf(o.value));
  const onKey = (e: React.KeyboardEvent) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!dir || !enabled.length) return;
    e.preventDefault();
    const cur = (e.target as HTMLElement).getAttribute("data-mode-option");
    const i = enabled.findIndex(o => o.value === cur);
    const next = enabled[(i + dir + enabled.length) % enabled.length]!;
    // Arrows only move focus; Enter/Space selects, so arrowing past a segment never fires a host action.
    (e.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-mode-option="${next.value}"]`)?.focus();
  };
  return (
    <TooltipProvider>
      {view.kind === "mode" && view.paused && <BucketModeIcon mode={view.mode} paused testId="mode-paused" />}
      {VIEW_NOTE[view.kind] && <span className="inb-mode-state" data-testid="mode-state" data-state={view.kind} role={view.kind === "loading" ? "status" : "alert"} title={viewTip}>{view.kind === "loading" && <Loader2 size={12} className="animate-spin" aria-hidden />}{VIEW_NOTE[view.kind]}</span>}
      <div className={`inb-mode${unreadable ? " inb-mode-unreadable" : ""}`} role="radiogroup" aria-label="Bucket mode" aria-busy={busy || view.kind === "loading" || undefined} data-testid="mode-group" data-view={view.kind} onKeyDown={onKey}>
        {MODE_OPTIONS.map(o => {
          const checked = mode === o.value;
          const disabled = disabledOf(o.value);
          const Icon = MODE_ICON[o.value];
          const tip = viewTip ?? blocks.all ?? (o.value === "automatic" && blocks.automatic ? blocks.automatic : o.tip);
          return (
            <Tooltip key={o.value}>
              <TooltipTrigger asChild>
                <span className="inb-mode-slot" data-testid={`mode-${o.value}-slot`}>
                  <button type="button" role="radio" aria-checked={checked} aria-label={MODE_NAME[o.value]} data-mode-option={o.value} data-bucket={name} className={`inb-mode-opt${checked ? ` inb-mode-on inb-mode-${o.value}` : ""}`}
                    tabIndex={checked || (!mode && o.value === "draft") ? 0 : -1} disabled={disabled} onClick={() => { if (!checked) onPick(o.value); }}>
                    <Icon size={14} aria-hidden="true" />
                  </button>
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom" data-testid={`mode-tip-${o.value}`}>{tip}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </TooltipProvider>
  );
}

/** Tooltip around one child (needs a TooltipProvider above; the bar and the toggles supply it). */
function Tip({ text, side = "bottom", children }: { text: string; side?: "top" | "bottom"; children: React.ReactElement }) {
  return <Tooltip><TooltipTrigger asChild>{children}</TooltipTrigger><TooltipContent side={side}>{text}</TooltipContent></Tooltip>;
}
