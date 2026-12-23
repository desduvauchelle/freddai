import { useState, type ReactNode } from "react";
import { ArrowUp, Folder, Square } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { LaunchOptions } from "@freddai/shared/agent/types";
import { MessageComposer, type MessageComposerProps } from "../conversation/MessageComposer";
import { ProjectPicker } from "../search/ProjectPicker";
import { ComposerAgentPicker } from "./ComposerAgentPicker";
import { MicButton } from "./VoiceControls";
import { agentDisplayName, type Account } from "./types";
import type { AgentSelection } from "./agent-selection";
import type { ModelConfiguration } from "./model-levels";

type Project = { id: string; name: string; path?: string | null };
type Thread = { project: string; updated: number };
type AgentDb = { accounts: Account[]; projects?: Project[]; sessions?: Thread[]; preferences?: { model_configuration?: ModelConfiguration } };

/** The project chip the new-thread composer shows ("📁 freddai"): opens the shared project picker. Used by DesktopApp. */
export function ComposerProjectChip({ projects, threads, value, onChange, disabled = false, onPicked, label = "Project" }: {
  projects: Project[]; threads: Thread[]; value: string; onChange: (id: string) => void; disabled?: boolean; onPicked?: () => void; label?: string;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" variant="ghost" size="sm" className="composer-project-trigger" aria-label={label} aria-haspopup="dialog" title="Choose project" disabled={disabled} onClick={() => setOpen(true)}><Folder size={13} aria-hidden="true" /><span>{projects.find(p => p.id === value)?.name || "Select project"}</span></Button>
    <ProjectPicker open={open} onOpenChange={setOpen} projects={projects} threads={threads} value={value} onSelect={id => { onChange(id); onPicked?.(); }} />
  </>;
}

/** The row above the composer tools: project chip + "Claude · Luc · Smart" agent pill. */
export function ComposerOptions({ chip, picker }: { chip?: ReactNode; picker: ReactNode }) {
  return <div className="new-conversation-options">{chip}{picker}</div>;
}

/** Account, project and model choice state for a composer that starts threads. Defaults to the first account and project of the snapshot. */
export function useAgentChoice(db: AgentDb | null, defaults: { account?: string; project?: string } = {}) {
  const [account, setAccount] = useState(defaults.account ?? "");
  const [project, setProject] = useState(defaults.project ?? "");
  const [selection, setSelection] = useState<AgentSelection>({ model: "", effort: "default" });
  const accountId = db?.accounts.some(a => a.id === account) ? account : db?.accounts[0]?.id ?? "";
  const projectId = db?.projects?.some(p => p.id === project) ? project : db?.projects?.[0]?.id ?? "";
  const selectedAccount = db?.accounts.find(a => a.id === accountId);
  const selectAgent = (id: string, model: string) => {
    if (db?.accounts.find(a => a.id === id)?.provider !== selectedAccount?.provider) setSelection({ model, effort: "default" });
    setAccount(id);
  };
  const launchOptions = (): LaunchOptions => ({ model: selection.model.trim() || null, effort: selection.effort === "default" || !["codex", "claude"].includes(selectedAccount?.provider || "") ? null : selection.effort, speed: selection.speed === "fast" ? "fast" : null });
  return { accountId, projectId, setProject, selection, setSelection, selectedAccount, selectAgent, launchOptions };
}

/**
 * The thread composer, reusable: MessageComposer + project chip + agent picker + dictation + send/stop, styled by the same
 * `.chat-composer` / `.new-conversation-options` / `.chat-composer-tools` rules as DesktopApp's new-thread composer.
 */
export function AgentComposer({ db, choice, native, lockChoices = false, input, onSend, busy = false, onStop, sendDisabled = false, onDictate, beforeInput, className, dropActive, dropCount, hideProject = false }: {
  db: AgentDb | null; choice: ReturnType<typeof useAgentChoice>; native: boolean; lockChoices?: boolean;
  input: MessageComposerProps["input"]; onSend: () => void; busy?: boolean; onStop?: () => void; sendDisabled?: boolean;
  onDictate: (text: string) => void; beforeInput?: ReactNode; className?: string; dropActive?: boolean; dropCount?: number;
  /** Omit the project chip (Scout threads have no project). Default false keeps the chip. */
  hideProject?: boolean;
}) {
  const accounts = db?.accounts ?? [];
  return <MessageComposer onSend={onSend} className={className} dropActive={dropActive} dropCount={dropCount} beforeInput={beforeInput} input={input}
    afterInput={<ComposerOptions
      chip={hideProject ? undefined : <ComposerProjectChip projects={db?.projects ?? []} threads={db?.sessions ?? []} value={choice.projectId} onChange={choice.setProject} disabled={lockChoices} />}
      picker={<ComposerAgentPicker options={accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a }))} agent={choice.accountId} onAgentChange={choice.selectAgent} account={choice.selectedAccount} native={native}
        modelConfiguration={db?.preferences?.model_configuration} value={choice.selection} onChange={choice.setSelection} disabled={lockChoices} />} />}
    tools={<>
      <MicButton target onText={text => onDictate(text)} />
      <span className="composer-spacer" />
      {busy && onStop
        ? <Button type="button" className="chat-send" size="icon" variant="outline" aria-label="Stop" title="Stop" onClick={onStop}><Square size={13} /></Button>
        : <Button className="chat-send" size="icon" aria-label="Send" title="Send" disabled={sendDisabled}><ArrowUp size={16} /></Button>}
    </>} />;
}
