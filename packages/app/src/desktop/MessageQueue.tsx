import { MessageInput } from "../conversation/MessageComposer";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { stripVoiceCall } from "../conversation/voiceCallMarkup";
import "./MessageQueue.css";
import { CornerDownRight, GripVertical, Pencil, CornerUpLeft, Trash2 } from "lucide-react";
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
  const handle = dragDisabled ? <CornerDownRight className="message-queue-icon" aria-hidden="true"/>
    : <button type="button" ref={setActivatorNodeRef} className="message-queue-handle" aria-label="Reorder queued message" title="Drag to reorder" {...attributes} {...listeners}><GripVertical size={14} aria-hidden="true"/></button>;
  const classes = [className, isDragging ? "message-queue-dragging" : null].filter(Boolean).join(" ") || undefined;
  return <li ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform ? { ...transform, x: 0 } : null), transition }} className={classes} aria-hidden={leaving || undefined} inert={leaving || undefined}>
    {children(handle)}
  </li>;
}
const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((row, i) => row.message === b[i].message && row.leaving === b[i].leaving);
import { isBackgroundWake } from "../conversation/systemNotice";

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
      const content = (handle: ReactNode) => <>
      {handle}
      <div className="message-queue-preview" title={stripVoiceCall(message.prompt).text}>
        {editing === message.id ? <form onSubmit={async e => { e.preventDefault(); if (await onAction("edit", message.id, draft)) setEditing(null); }}>
          <MessageInput autoFocus aria-label="Edit queued message" value={draft} onValueChange={setDraft} disabled={disabled}/>
          <button type="submit" aria-label="Save queued message" disabled={disabled || !draft.trim()}>Save</button>
          <button type="button" disabled={disabled} onClick={() => setEditing(null)}>Cancel</button>
        </form> : <p>{(() => { const { text, voice } = stripVoiceCall(message.prompt); return <>{voice && <span className="message-queue-badge">voice</span>}{text.trim() || "(empty)"}</>; })()}</p>}
      </div>
      <div className="message-queue-actions">
        <button type="button" aria-label={active ? "Steer instead" : count === 1 ? "Send now" : "Resume queue"} title={active ? "Send now: steer or interrupt and continue the current turn" : "Send queued messages in order"} disabled={leaving || disabled || pendingIds?.has(message.id) || (active && !canSteer)} onClick={() => void onAction(active ? "steer" : "resume", active ? message.id : undefined)}><CornerUpLeft size={16} aria-hidden="true"/></button>
        <button type="button" aria-label="Edit queued message" title="Edit queued message" disabled={leaving || disabled || pendingIds?.has(message.id)} onClick={() => { setEditing(message.id); setDraft(message.prompt); }}><Pencil size={16} aria-hidden="true"/></button>
        <button type="button" disabled={leaving} aria-label={`Delete queued message: ${message.prompt.slice(0, 60)}`} title="Delete queued message" onClick={() => void remove([message.id])}><Trash2 size={16} aria-hidden="true"/></button>
      </div>
    </>;
      return onMove
        ? <SortableRow key={message.id} id={message.id} className={className} leaving={leaving} dragDisabled={leaving || editing === message.id}>{handle => content(handle)}</SortableRow>
        : <li key={message.id} className={className} aria-hidden={leaving || undefined} inert={leaving || undefined}>{content(<CornerDownRight className="message-queue-icon" aria-hidden="true"/>)}</li>;
    });
  const state = queue.paused ? "Paused" : active ? "Waiting for current turn" : "Ready";
  return <section className={sectionLeaving ? "message-queue message-queue-leaving" : "message-queue"} aria-label="Message queue" aria-hidden={sectionLeaving || undefined}>
    {queue.paused ? <div className="message-queue-header">
      <span className="message-queue-state" role="status">{count} queued · {state}</span>
      {/* Not gated by `disabled` (a transient in-flight UI action): only a running turn blocks it. */}
      <button type="button" className="message-queue-resume" disabled={active || resuming || offline} title="Resume the queue and send the next message" onClick={() => void resume()}>Resume</button>
    </div> : <span className="sr-only" role="status">{count} queued · {state}</span>}
    {(localError || queue.error) && <p role="alert" className="message-queue-error">{localError ?? queue.error}</p>}
    {queue.paused && queue.error?.includes("Account not found") && !!accounts?.length && <label className="message-queue-account">Try a different account
      <select aria-label="Try a different account" value="" disabled={active || resuming || offline} onChange={e => e.target.value && void resume(e.target.value)}>
        <option value="">Choose account…</option>
        {accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
      </select>
    </label>}
    <ScrollArea viewportProps={{ style: { maxHeight: 156 }, "aria-label": "Queued messages" }}><ol role="list">{onMove ? <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={e => void move(e)}><SortableContext items={merged.filter(r => !r.leaving).map(r => r.message.id)} strategy={verticalListSortingStrategy}>{rows_}</SortableContext></DndContext> : rows_}</ol></ScrollArea>
  </section>;
}
