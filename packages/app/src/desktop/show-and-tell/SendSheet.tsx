import { useEffect, useMemo, useState } from "react";
import { isManagerProject } from "../../chiefProjects";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { ComposerAgentPicker } from "../ComposerAgentPicker";
import { defaultSelection, type AgentSelection } from "../agent-selection";
import { PermissionSelect, effectivePermissionMode } from "../PermissionSelect";
import { agentDisplayName, resolveAccount, type Database, type PermissionMode } from "../types";
import { voice, useVoice, type VoiceController } from "../voice";
import { showAndTell, formatClock, type ShowAndTell, type ShowAndTellSendOpts, type ShowAndTellSplit, type ShowAndTellStore } from "./showAndTell";
import "./show-and-tell.css";

export type SendSheetProps = {
  walk: ShowAndTell;
  db: Pick<Database, "accounts" | "projects" | "sessions" | "preferences">;
  native?: boolean;
  defaultPermission?: PermissionMode;
  /** False while another dialog (Voice settings) is on screen. */
  open?: boolean;
  onOpenVoiceSettings?: () => void;
  store?: ShowAndTellStore;
  voiceController?: VoiceController;
};

/** Pure: the options `show_and_tell_send` receives for the sheet's current choices. */
export function buildSendOpts(input: { project: string; account: string; provider?: string; selection: AgentSelection; permission: PermissionMode; replyTo?: string; split?: ShowAndTellSplit }): ShowAndTellSendOpts {
  const tunable = input.provider === "codex" || input.provider === "claude";
  return {
    project: input.project, account: input.account,
    model: input.selection.model.trim() || null,
    effort: tunable && input.selection.effort !== "default" ? input.selection.effort : null,
    speed: tunable && input.selection.speed === "fast" ? "fast" : null,
    permission_mode: effectivePermissionMode(input.provider, input.permission),
    split: input.replyTo ? "single" : input.split ?? "single",
    ...(input.replyTo ? { reply_to_thread: input.replyTo } : {}),
  };
}

export function SendSheet({ walk, db, native = true, defaultPermission = "ask", open = true, onOpenVoiceSettings, store = showAndTell, voiceController = voice }: SendSheetProps) {
  const projects = useMemo(() => db.projects.filter(p => p.kind !== "commander" && !isManagerProject(p)), [db.projects]);
  const thread = walk.origin?.thread ? db.sessions.find(s => s.id === walk.origin!.thread) : undefined;
  const missingThread = !!walk.origin?.thread && !thread;
  const [dest, setDest] = useState<"thread" | "new">("thread");
  const replyTo = dest === "thread" ? thread?.id : undefined;
  const accountFor = (project: string) => {
    const p = db.projects.find(x => x.id === project);
    const id = resolveAccount(db as Database, p);
    return db.accounts.some(a => a.id === id) ? id : db.accounts[0]?.id ?? "";
  };
  const [project, setProject] = useState(() => thread?.project ?? walk.origin?.project ?? projects[0]?.id ?? "");
  const [account, setAccount] = useState(() => thread?.account ?? accountFor(thread?.project ?? walk.origin?.project ?? projects[0]?.id ?? ""));
  const threadSelection = (): AgentSelection => ({ model: thread?.options?.model ?? "", effort: thread?.options?.effort ?? "default", speed: thread?.options?.speed === "fast" ? "fast" : undefined });
  const [selection, setSelection] = useState<AgentSelection>(threadSelection);
  const [permission, setPermission] = useState<PermissionMode>(thread?.options?.permission_mode ?? defaultPermission);
  const [split, setSplit] = useState<ShowAndTellSplit>("single");
  // Default from the remembered choice, unless the user already picked one while settings were loading.
  const [splitTouched, setSplitTouched] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.resolve(store.settings.get()).then(s => { if (live && s?.last_split) setSplit(cur => (splitTouched ? cur : s.last_split!)); }).catch(e => console.error("[show-and-tell] settings load failed", e));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);
  const pickSplit = (next: ShowAndTellSplit) => { setSplitTouched(true); setSplit(next); };
  const acct = db.accounts.find(a => a.id === account);
  const { status } = useVoice(voiceController);
  useEffect(() => { void voiceController.refresh(); }, [voiceController]);
  const noModel = !!status && !status.models.some(m => m.installed);
  const ready = !!status && !noModel;
  const canSend = ready && !!project && !!account;
  // "This thread" locks the pickers to the thread's own values, so switching back restores them; "New thread" keeps them as the prefill.
  const pickDest = (next: "thread" | "new") => {
    setDest(next);
    if (next === "thread" && thread) { setProject(thread.project); setAccount(thread.account); setSelection(threadSelection()); setPermission(thread.options?.permission_mode ?? defaultPermission); }
  };
  const changeProject = (next: string) => { setProject(next); setAccount(accountFor(next)); setSelection(defaultSelection); };
  const send = () => void store.send(buildSendOpts({ project, account, provider: acct?.provider, selection, permission, replyTo, split }));
  const region = walk.region;
  return <Dialog open={open}>
    <DialogContent className="dark capture-panel show-and-tell-sheet" showCloseButton={false} onEscapeKeyDown={e => e.preventDefault()} onInteractOutside={e => e.preventDefault()}>
      <DialogHeader>
        <DialogTitle>Send show and tell</DialogTitle>
        <DialogDescription>{formatClock(walk.elapsed)} recorded{region ? ` · ${Math.round(region.width * region.scale)}×${Math.round(region.height * region.scale)} px region` : ""}{walk.orphan ? " · unfinished recording from an earlier session" : ""}{walk.notice ? ` · ${walk.notice}` : ""}</DialogDescription>
      </DialogHeader>
      <div className="show-and-tell-fields">
        {thread && <div className="show-and-tell-split" role="group" aria-label="Send to">
          <span className="show-and-tell-split-label">Send to</span>
          {([["thread", "This thread", thread.title], ["new", "New thread", undefined]] as const).map(([value, label, title]) =>
            <button key={value} type="button" title={title} aria-pressed={dest === value} data-active={dest === value} onClick={() => pickDest(value)}>{label}</button>)}
        </div>}
        {missingThread && <p className="show-and-tell-hint" role="status">The original thread isn't available, so this will start a new thread.</p>}
        <label>Project
          <select aria-label="Project" value={project} disabled={!!replyTo} onChange={e => changeProject(e.target.value)}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {replyTo && <p className="show-and-tell-hint">Replying in “{thread?.title}”. Project and agent follow that thread.</p>}
        <div className="show-and-tell-row">
          <ComposerAgentPicker options={db.accounts.filter(a => !replyTo || a.id === account).map(a => ({ id: a.id, label: agentDisplayName(a), account: a }))} agent={account} onAgentChange={(id, model) => { setAccount(id); setSelection({ model, effort: "default" }); }} account={acct} native={native} modelConfiguration={db.preferences.model_configuration} value={selection} onChange={setSelection} disabled={!acct}/>
          {!replyTo && <div className="show-and-tell-split" role="group" aria-label="Threads">
            <span className="show-and-tell-split-label">Threads</span>
            {([["single", "One thread"], ["per_item", "One per bug"]] as const).map(([value, label]) =>
              <button key={value} type="button" aria-pressed={split === value} data-active={split === value} onClick={() => pickSplit(value)}>{label}</button>)}
          </div>}
          <PermissionSelect provider={acct?.provider} value={permission} onChange={setPermission} />
        </div>
      </div>
      {noModel && <p className="show-and-tell-error" role="alert">Download a voice model first. <button type="button" className="show-and-tell-link" onClick={onOpenVoiceSettings}>Open Voice settings</button></p>}
      {!status && <p className="show-and-tell-hint" role="status">Checking voice model…</p>}
      <div className="show-and-tell-actions">
        <Button type="button" variant="ghost" onClick={() => void store.cancel()}>Cancel</Button>
        <Button type="button" disabled={!canSend} onClick={send}>Send</Button>
      </div>
    </DialogContent>
  </Dialog>;
}
