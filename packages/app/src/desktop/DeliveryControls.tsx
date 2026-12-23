import { MessageInput } from "../conversation/MessageComposer";
import type { ReactNode } from "react";
import { Switch } from "@freddai/ui/components/switch";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@freddai/ui/components/select";
import { agentDisplayName } from "./types";
import { supportsFullAccess } from "./PermissionSelect";
import type { Schedule, Session } from "./types";

/** Where and how an automated run is delivered. Identical on Schedules and Google triggers. */
export type DeliveryFields = Pick<Schedule, "project" | "account" | "routing" | "new_chat" | "thread" | "notifications" | "prompt" | "options">;
export type DeliveryData = { projects: { id: string; name: string }[]; accounts: { id: string; name: string; provider: string }[]; sessions?: Session[] };
type Props<T extends DeliveryFields> = {
  form: T;
  update: (patch: Partial<T>) => void;
  db: DeliveryData;
  /** Prefix for accessible names and element ids, e.g. "Schedule" or "Trigger". */
  subject?: string;
  onThreadChosen?: (id: string) => void;
  /** Shown directly under the Full access switch while it is on. Unset on schedules. */
  fullAccessWarning?: ReactNode;
  /** Hides the standalone account picker because another control owns the account (schedule model sequence). Also stops choosing a thread from overwriting it. */
  hideAccount?: boolean;
  /** Rendered directly after the account picker (or in its place when `hideAccount`). */
  afterAccount?: ReactNode;
  /** Opt-in split used by the desktop schedule editor. "where" renders project, chat/thread routing and the agent; "access" renders full access and notifications. Unset renders everything as before (Google triggers). Switch help text is then grouped with its switch. */
  part?: "where" | "access";
  /** With part="where": rendered after the chat/thread controls and before the agent picker (the separate-worktree switch). */
  afterThread?: ReactNode;
};
/** Label (+ optional help under it) on the left, switch on the right. Used only by the grouped editor layout. */
function SwitchRow({ id, label, help, children }: { id: string; label: string; help?: ReactNode; children: ReactNode }) {
  return <div className="schedule-switch-row" data-grouped="true"><div className="schedule-switch-text"><label htmlFor={id}>{label}</label>{help && <p className="capture-help">{help}</p>}</div>{children}</div>;
}
export const fullAccessProvider = (db: DeliveryData, account: string) => supportsFullAccess(db.accounts.find(a => a.id === account)?.provider);

/** Project, agent account, new chat vs existing thread, full access, notifications. */
export function DeliveryRouting<T extends DeliveryFields>({ form, update, db, subject = "Schedule", onThreadChosen, fullAccessWarning, hideAccount = false, afterAccount, part, afterThread }: Props<T>) {
  const id = subject.toLowerCase();
  const reusableThreads = (db.sessions || []).filter(t => t.project === form.project && !t.archived && !t.deleted_at && t.status !== "archived" && !!t.provider_id);
  const set = (patch: Partial<DeliveryFields>) => update(patch as Partial<T>);
  const where = part !== "access", access = part !== "where", grouped = !!part;
  const accountField = !hideAccount && <label>Agent / account<Select disabled={form.new_chat === false} value={form.account || undefined} onValueChange={v => set({ account: v, routing: "fixed", ...(!fullAccessProvider(db, v) ? { options: { ...form.options, permission_mode: "ask" } } : {}) })}><SelectTrigger aria-label={`${subject} account`}><SelectValue placeholder="Choose an account" /></SelectTrigger><SelectContent className="dev-popup">{db.accounts.map(a => <SelectItem key={a.id} value={a.id}>{agentDisplayName(a)}</SelectItem>)}</SelectContent></Select></label>;
  const newChatSwitch = <Switch id={`${id}-new-chat`} checked={form.new_chat !== false} onCheckedChange={checked => set({ new_chat: checked, thread: null, ...(!checked ? { routing: "fixed" } : {}) })} />;
  const fullAccessSwitch = <Switch id={`${id}-full-access`} checked={form.options.permission_mode === "bypass"} disabled={!fullAccessProvider(db, form.account) && form.options.permission_mode !== "bypass"} onCheckedChange={checked => set({ options: { ...form.options, permission_mode: checked ? "bypass" : "ask" } })} />;
  const fullAccessHelp = "Full access lets supported agents run tools without approval prompts. Applies when the next run starts, including in an existing thread.";
  return <>
    {where && <label>Project<Select value={form.project} onValueChange={v => set({ project: v, ...(form.new_chat === false ? { thread: null } : {}) })}><SelectTrigger aria-label={`${subject} project`}><SelectValue /></SelectTrigger><SelectContent className="dev-popup">{db.projects.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent></Select></label>}
    {where && !grouped && accountField}
    {where && !grouped && afterAccount}
    {where && (grouped ? <SwitchRow id={`${id}-new-chat`} label="Start each run in a new chat">{newChatSwitch}</SwitchRow> : <div className="schedule-switch-row"><label htmlFor={`${id}-new-chat`}>Start each run in a new chat</label>{newChatSwitch}</div>)}
    {where && form.new_chat === false && <>
      <label>Runs in<Select value={form.thread || undefined} onValueChange={tid => { const thread = reusableThreads.find(t => t.id === tid); if (thread) { set({ thread: tid, routing: "fixed", ...(hideAccount ? {} : { account: thread.account }) }); onThreadChosen?.(tid); } }}><SelectTrigger aria-label="Runs in"><SelectValue placeholder="Choose a thread" /></SelectTrigger><SelectContent className="dev-popup">
        {form.thread && !reusableThreads.some(t => t.id === form.thread) && <SelectItem value={form.thread} disabled>Thread unavailable</SelectItem>}
        {reusableThreads.map(t => <SelectItem key={t.id} value={t.id}>{t.title}{["starting", "running", "waiting"].includes(t.status) ? " (busy)" : ""}</SelectItem>)}
      </SelectContent></Select></label>
      <p className="capture-help">{hideAccount ? "Uses this thread’s working folder. The agent comes from the Model section. Busy threads skip that occurrence." : "Uses this thread’s agent and working folder. Busy threads skip that occurrence."}</p>
    </>}
    {where && grouped && afterThread}
    {where && grouped && accountField}
    {access && (grouped ? <SwitchRow id={`${id}-full-access`} label="Full access" help={fullAccessHelp}>{fullAccessSwitch}</SwitchRow> : <div className="schedule-switch-row"><label htmlFor={`${id}-full-access`}>Full access</label>{fullAccessSwitch}</div>)}
    {access && fullAccessWarning && form.options.permission_mode === "bypass" && fullAccessWarning}
    {access && !grouped && <p className="capture-help">{fullAccessHelp}</p>}
    {access && <label>Notifications<Select value={form.notifications || "off"} onValueChange={value => set({ notifications: value as Schedule["notifications"] })}><SelectTrigger aria-label="Notifications"><SelectValue /></SelectTrigger><SelectContent className="dev-popup"><SelectItem value="important">Important updates only</SelectItem><SelectItem value="all">Every completed run and issues</SelectItem><SelectItem value="off">Off</SelectItem></SelectContent></Select></label>}
    {access && form.notifications === "important" && <p className="capture-help">Actionable findings, failures, and requests for approval. Quiet checks stay in the chat.</p>}
  </>;
}

/** Task prompt and separate-worktree switch. `part` (opt-in, desktop schedule editor) renders just one of them; unset renders both. */
export function DeliveryTask<T extends DeliveryFields>({ form, update, subject = "Schedule", part }: Pick<Props<T>, "form" | "update" | "subject"> & { part?: "prompt" | "worktree" }) {
  const id = subject.toLowerCase();
  const worktree = <Switch id={`${id}-worktree`} checked={!!form.options.worktree} onCheckedChange={checked => update({ options: { ...form.options, worktree: checked } } as Partial<T>)} />;
  return <>
    {part !== "worktree" && <label>Task<MessageInput required value={form.prompt} onValueChange={prompt => update({ prompt } as Partial<T>)} /></label>}
    {part !== "prompt" && form.new_chat !== false && (part ? <SwitchRow id={`${id}-worktree`} label="Separate worktree">{worktree}</SwitchRow> : <div className="schedule-switch-row"><label htmlFor={`${id}-worktree`}>Separate worktree</label>{worktree}</div>)}
  </>;
}
