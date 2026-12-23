import { MessageInput } from "../conversation/MessageComposer";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { stripVoiceCall } from "../conversation/voiceCallMarkup";
import "./MessageQueue.css";
import { AlertTriangle, ArrowUp, GripVertical, Loader2, Pencil, Trash2 } from "lucide-react";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import type { ThreadQueue } from "./types";

type QueuedMessage = ThreadQueue["messages"][number];
type Row = { message: QueuedMessage; leaving: boolean };
/** Keep in sync with the exit animation duration in MessageQueue.css. */
const LEAVE_MS = 180;

/** Merge the live queue with rows still animating out so a removed row stays mounted in place. */
function mergeRows(old: Row[], visible: QueuedMessage[]): Row[] {
  const byId = new Map(visible.map(message => [message.id, message]));
  const seen = new Set<string>();
  const next: Row[] = [];
  for (const row of old) {
    const live = byId.get(row.message.id);
    if (live) { next.push({ message: live, leaving: false }); seen.add(live.id); }
    else next.push({ message: row.message, leaving: true });
  }
  for (const message of visible) if (!seen.has(message.id)) next.push({ message, leaving: false });
  // A reorder changes the live sequence: refill the live slots in the new order, leaving rows keep their place.
  const live = next.filter(row => !row.leaving).map(row => row.message.id);
  const wanted = visible.map(message => message.id);
  if (live.length === wanted.length && live.some((id, i) => id !== wanted[i])) {
    let cursor = 0;
    return next.map(row => row.leaving ? row : { message: byId.get(wanted[cursor++])!, leaving: false });
  }
  return next;
}

/** A queue row that can be dragged by its handle (vertical only). Only rendered when reordering is available. */
function SortableRow({ id, dragDisabled, className, leaving, children }: {
  id: string; dragDisabled: boolean; className?: string; leaving: boolean;
  children: (handle: ReactNode) => ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: dragDisabled });
  const handle = dragDisabled ? null
    : <button type="button" ref={setActivatorNodeRef} className="message-queue-handle" aria-label="Reorder queued message" title="Drag to reorder" {...attributes} {...listeners}><GripVertical size={14} aria-hidden="true"/></button>;
  const classes = [className, isDragging ? "message-queue-dragging" : null].filter(Boolean).join(" ") || undefined;
  return <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform ? { ...transform, x: 0 } : null), transition }} className={classes} aria-hidden={leaving || undefined} inert={leaving || undefined}>
    {children(handle)}
  </li>;
}
const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((row, i) => row.message === b[i].message && row.leaving === b[i].leaving);
import { isBackgroundWake } from "../conversation/systemNotice";

/** The auto-dispatch state of a queued entry, shown under its text: deciding, why it stayed queued, or that the decision failed (loud, never silent). */
export function DispatchLabel({ dispatch }: { dispatch?: QueuedMessage["dispatch"] }) {
  if (!dispatch) return null;
  if (dispatch.state === "deciding") return <span className="message-queue-dispatch" role="status"><Loader2 size={11} className="message-queue-spinner" aria-hidden="true"/>Deciding…</span>;
  if (dispatch.state === "failed") return <span className="message-queue-dispatch message-queue-dispatch-failed" role="alert" title={dispatch.error || "The automatic decision failed"}><AlertTriangle size={11} aria-hidden="true"/>Couldn't decide · left queued</span>;
  if (dispatch.choice && dispatch.choice !== "queue") return null;
  return <span className="message-queue-dispatch" title={dispatch.reason || undefined}>Queued{dispatch.reason ? <> · <span className="message-queue-dispatch-reason">{dispatch.reason}</span></> : null}</span>;
}

/** The state row already says "Waiting for usage": the reason starts with what matters (a phone shows one line of it). */
export function waitReason(error: string): string {
  const reason = error.replace(/^Waiting for usage: /, "");
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}
/** Plain-words reason a queue is paused; an unrecorded reason is said out loud, never hidden. */
export function pausedLabel(reason?: string | null): string {
  switch (reason) {
    case "user_stop": return "Paused · you stopped the turn";
    case "user_pause": return "Paused · you paused it";
    case "turn_failed": return "Paused · last turn failed";
    case "launch_error": return "Paused · couldn't send";
    case "host_restart": return "Paused · app restarted";
    case "usage_wait": return "Waiting for usage";
    case "carried_request": return "Paused · request carried over a restart";
    case "thread_action": return "Paused · thread changed";
    default: return "Paused · reason not recorded";
  }
}
export function MessageQueue({ queue, active, disabled, canSteer, offline = false, accounts, pendingIds, onAction, onMove }: {
  queue: ThreadQueue;
  active: boolean;
  disabled: boolean;
  canSteer: boolean;
  /** The host is unreachable: even Resume cannot work. */
  offline?: boolean;
  /** Connections the user can retarget the queue to when its own was removed (the composer picker's list). */
  accounts?: { id: string; label: string }[];
  pendingIds?: ReadonlySet<string>;
  onAction: (action: string, message?: string, prompt?: string) => Promise<unknown> | void;
  /** Move a queued message before another (null = to the end). Drag handles render only when provided; never gated by `disabled`/active turns. */
  onMove?: (id: string, before: string | null) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [localError, setLocalError] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [waitOpen, setWaitOpen] = useState(false);
  // Per-row action in flight (tap feedback + double-tap guard) and the last failure per row (loud, shown inline).
  const [busyRows, setBusyRows] = useState<ReadonlyMap<string, string>>(new Map());
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const busyRef = useRef(new Set<string>());
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const base = queue.messages.filter(message => !isBackgroundWake(message) && !hidden.has(message.id));
  const visible = pendingOrder && pendingOrder.length === base.length && base.every(m => pendingOrder.includes(m.id))
    ? pendingOrder.map(id => base.find(m => m.id === id)!) : base;
  const [rows, setRows] = useState<Row[]>(() => mergeRows([], visible));
  const merged = mergeRows(rows, visible);
  if (!sameRows(rows, merged)) setRows(merged);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    for (const row of rows) {
      const id = row.message.id;
      if (row.leaving && !timers.current.has(id)) timers.current.set(id, setTimeout(() => {
        timers.current.delete(id);
        setRows(old => old.filter(r => !(r.leaving && r.message.id === id)));
      }, LEAVE_MS));
      else if (!row.leaving && timers.current.has(id)) { clearTimeout(timers.current.get(id)); timers.current.delete(id); }
    }
  }, [rows]);
  // A steer/send that resolved keeps its row pending until the row leaves the queue (the next snapshot), so a slow refresh cannot invite a second tap.
  const settleTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = new Set(queue.messages.map(m => m.id));
    for (const id of [...busyRef.current]) if (!live.has(id) && settleTimers.current.has(id)) { clearTimeout(settleTimers.current.get(id)); settleTimers.current.delete(id); busyRef.current.delete(id); setBusyRows(old => { const next = new Map(old); next.delete(id); return next; }); }
  }, [queue.messages]);
  useEffect(() => () => { for (const timer of settleTimers.current.values()) clearTimeout(timer); settleTimers.current.clear(); }, []);
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); timers.current.clear(); }, []);
  if (!merged.length) return null;
  const sectionLeaving = !visible.length;
  // Delete is never gated by `disabled` (a running turn must not block it): hide optimistically, restore and surface the error on failure.
  const remove = async (ids: string[]) => {
    setLocalError(null);
    setHidden(old => new Set([...old, ...ids]));
    for (const id of ids) {
      try { await onAction("delete", id); }
      catch (error) {
        console.error(JSON.stringify({ event: "message_queue.delete_failed", id, error: String(error) }));
        setHidden(old => { const next = new Set(old); next.delete(id); return next; });
        setLocalError(`Could not delete queued message: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  /** Run a row action with immediate pending state; a rejection is logged and shown on the row. Returns the action's result (undefined on failure or a repeat tap). */
  const runRow = async (id: string, kind: string, call: () => Promise<unknown> | void, holdUntilGone = false): Promise<unknown> => {
    if (busyRef.current.has(id)) return undefined;
    busyRef.current.add(id);
    setBusyRows(old => new Map(old).set(id, kind));
    setRowErrors(old => { if (!old.has(id)) return old; const next = new Map(old); next.delete(id); return next; });
    console.info(JSON.stringify({ event: "message_queue.action_started", action: kind, id }));
    const release = () => { settleTimers.current.delete(id); busyRef.current.delete(id); setBusyRows(old => { const next = new Map(old); next.delete(id); return next; }); };
    try {
      const result = await call();
      console.info(JSON.stringify({ event: "message_queue.action_resolved", action: kind, id, result: result === undefined ? "undefined" : String(result) }));
      if (holdUntilGone) settleTimers.current.set(id, setTimeout(() => {
        console.warn(JSON.stringify({ event: "message_queue.action_still_queued", action: kind, id }));
        setRowErrors(old => new Map(old).set(id, `${kind === "steer" ? "Steer" : "Send"} was accepted but the message is still queued. Tap to try again.`));
        release();
      }, 8000));
      else release();
      return result;
    } catch (error) {
      console.error(JSON.stringify({ event: "message_queue.action_failed", action: kind, id, error: String(error) }));
      setRowErrors(old => new Map(old).set(id, `Could not ${kind} queued message: ${error instanceof Error ? error.message : String(error)}`));
      release();
      return undefined;
    }
  };
  const move = async (event: DragEndEvent) => {
    if (!onMove || !event.over || event.active.id === event.over.id) return;
    const ids = visible.map(m => m.id);
    const from = ids.indexOf(String(event.active.id)), to = ids.indexOf(String(event.over.id));
    if (from < 0 || to < 0) return;
    const reordered = arrayMove(ids, from, to);
    const id = ids[from], before = reordered[to + 1] ?? null;
    setLocalError(null);
    setPendingOrder(reordered);
    try { await onMove(id, before); }
    catch (error) {
      console.error(JSON.stringify({ event: "message_queue.move_failed", id, before, error: String(error) }));
      setLocalError(`Could not reorder queued message: ${error instanceof Error ? error.message : String(error)}`);
    } finally { setPendingOrder(null); }
  };
  const resume = async (agent?: string) => {
    setLocalError(null); setResuming(true);
    try { await (agent ? onAction("resume", agent) : onAction("resume")); }
    catch (error) {
      console.error(JSON.stringify({ event: "message_queue.resume_failed", error: String(error) }));
      setLocalError(`Could not resume the queue: ${error instanceof Error ? error.message : String(error)}`);
    } finally { setResuming(false); }
  };
  const count = visible.length;
  const rows_ = merged.map(({ message, leaving }) => {
      const className = leaving ? "message-queue-leaving" : undefined;
      const rowBusy = busyRows.get(message.id);
      const rowError = rowErrors.get(message.id);
      const sendAction = active ? "steer" : "send";
      const sendPending = rowBusy === sendAction;
      const sendBlocked = (active && !canSteer) ? "Steering is not supported by this host yet" : pendingIds?.has(message.id) ? "Still sending this message" : disabled ? "Unavailable while offline or busy" : null;
      const content = (handle: ReactNode) => <>
      {handle}
      <div className="message-queue-preview" title={stripVoiceCall(message.prompt).text}>
        {editing === message.id ? <form onSubmit={async e => { e.preventDefault(); if (await runRow(message.id, "edit", () => onAction("edit", message.id, draft))) setEditing(null); }}>
          <MessageInput autoFocus aria-label="Edit queued message" value={draft} onValueChange={setDraft} disabled={disabled}/>
          <button type="submit" aria-label="Save queued message" disabled={disabled || !draft.trim() || !!rowBusy}>{rowBusy === "edit" ? "Saving…" : "Save"}</button>
          <button type="button" disabled={disabled} onClick={() => setEditing(null)}>Cancel</button>
        </form> : <p>{(() => { const { text, voice } = stripVoiceCall(message.prompt); return <>{voice && <span className="message-queue-badge">voice</span>}{text.trim() || "(empty)"}</>; })()}</p>}
        {editing !== message.id && <DispatchLabel dispatch={message.dispatch}/>}
        {rowError && <span className="message-queue-dispatch message-queue-dispatch-failed message-queue-row-error" role="alert" title={rowError}><AlertTriangle size={11} aria-hidden="true"/>{rowError}</span>}
      </div>
      <div className="message-queue-actions">
        <button
          type="button"
          className={active ? undefined : "message-queue-send"}
          data-pending={sendPending || undefined}
          aria-busy={sendPending || undefined}
          aria-label={active ? "Steer instead" : count === 1 ? "Send now" : "Send queue in order"}
          title={sendBlocked ?? (active ? "Steer now" : "Send queued messages in order")}
          disabled={leaving || !!sendBlocked || !!rowBusy}
          onClick={() => void runRow(message.id, sendAction, () => onAction(active ? "steer" : "resume", active ? message.id : undefined), true)}
        >
          {sendPending ? <><Loader2 size={16} className="message-queue-spinner" aria-hidden="true"/>{!active && "Sending…"}</>
            : active ? <ArrowUp size={16} aria-hidden="true"/> : "Send"}
        </button>
        <button type="button" aria-label="Edit queued message" title="Edit queued message" disabled={leaving || disabled || pendingIds?.has(message.id) || !!rowBusy} onClick={() => { setEditing(message.id); setDraft(message.prompt); }}><Pencil size={16} aria-hidden="true"/></button>
        <button type="button" disabled={leaving || !!rowBusy} aria-label={`Delete queued message: ${message.prompt.slice(0, 60)}`} title="Delete queued message" onClick={() => void remove([message.id])}><Trash2 size={16} aria-hidden="true"/></button>
      </div>
    </>;
      return onMove
        ? <SortableRow key={message.id} id={message.id} className={className} leaving={leaving} dragDisabled={leaving || editing === message.id}>{handle => content(handle)}</SortableRow>
        : <li key={message.id} className={className} aria-hidden={leaving || undefined} inert={leaving || undefined}>{content(null)}</li>;
    });
  const state = queue.paused ? pausedLabel(queue.pause_reason) : active ? "Waiting for current turn" : "Ready";
  return <section className={sectionLeaving ? "message-queue message-queue-leaving" : "message-queue"} aria-label="Message queue" aria-hidden={sectionLeaving || undefined}>
    {queue.paused ? <div className="message-queue-header">
      <span className="message-queue-state" role="status">{count} queued · {state}</span>
      {/* Not gated by `disabled` (a transient in-flight UI action): only a running turn blocks it. */}
      <button type="button" className="message-queue-resume" disabled={active || resuming || offline} title={queue.pause_reason === "usage_wait" ? "Send now on this thread's own agent, without waiting for usage" : "Resume the queue and send the next message"} onClick={() => void resume()}>Resume</button>
    </div> : <span className="sr-only" role="status">{count} queued · {state}</span>}
    {/* Waiting for usage is a status, not a failure: two lines at most until tapped, so the queued message and the composer stay in view. */}
    {(localError || queue.error) && (!localError && queue.pause_reason === "usage_wait"
      ? <p role="status" className="message-queue-error message-queue-waiting" data-open={waitOpen || undefined} title={queue.error ?? undefined} onClick={() => setWaitOpen(v => !v)}>{waitReason(queue.error ?? "")}</p>
      : <p role="alert" className="message-queue-error">{localError ?? queue.error}</p>)}
    {queue.paused && queue.error?.includes("Account not found") && !!accounts?.length && <label className="message-queue-account">Try a different account
      <select aria-label="Try a different account" value="" disabled={active || resuming || offline} onChange={e => e.target.value && void resume(e.target.value)}>
        <option value="">Choose account…</option>
        {accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
      </select>
    </label>}
    <ScrollArea viewportProps={{ style: { maxHeight: 156 }, "aria-label": "Queued messages" }}><ol role="list">{onMove ? <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={e => void move(e)}><SortableContext items={merged.filter(r => !r.leaving).map(r => r.message.id)} strategy={verticalListSortingStrategy}>{rows_}</SortableContext></DndContext> : rows_}</ol></ScrollArea>
  </section>;
}
