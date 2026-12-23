import type { ComponentProps, ReactNode } from "react";
import { ArrowUp, EyeOff, GitBranch, Plus } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { MessageComposer, type MessageComposerProps } from "../conversation/MessageComposer";
import { ComposerOptions } from "./AgentComposer";
import { ComposerAgentPicker } from "./ComposerAgentPicker";
import { MicButton, VoiceNotice } from "./VoiceControls";
import { PermissionSelect } from "./PermissionSelect";
import { ShowAndTellButton } from "./show-and-tell/ShowAndTellButton";
import { canShowAndTell } from "./show-and-tell/showAndTell";
import type { PermissionMode } from "./types";
import { PRIVATE_THREAD_HINT } from "@freddai/shared/agent/types";

export const PRIVATE_UNSUPPORTED_HINT = "Private threads are available on Claude, Ollama, OpenRouter and Codex accounts.";

export type NewThreadComposerProps = {
  onSend: () => void;
  dropActive?: boolean;
  dropCount?: number;
  /** The attachment strip (file chips), rendered above the input. */
  chips: ReactNode;
  attachmentCount: number;
  input: MessageComposerProps["input"];
  /** Project chip next to the agent picker; omitted when the project is fixed by the caller. */
  chip?: ReactNode;
  agentPicker: ComponentProps<typeof ComposerAgentPicker>;
  /** Extra status line under the input (e.g. "Choose a project"). */
  notice?: ReactNode;
  native: boolean;
  onAttach: () => void;
  onDictation: (text: string, button: HTMLElement) => void;
  /** Controls only some callers have (the new-thread screen's voice call button). */
  extraTools?: ReactNode;
  permission: { provider?: string; value: PermissionMode; onChange: (mode: PermissionMode) => void; disabled?: boolean };
  showAndTellProject?: string;
  worktree: { value: boolean; onToggle: () => void };
  /** Private (incognito) thread switch. Omitted where a private launch is not offered (board chat). `supported` is false for providers the host refuses. */
  private?: { value: boolean; onToggle: () => void; supported: boolean; disabled?: boolean; /** Why it is unavailable; defaults to the provider message. */ unsupportedHint?: string };
  send: { title: string; disabled: boolean; describedBy?: string };
};

/** The one new-thread composer: used by the New thread screen and by a board's chat, so both get the same dictation, attachments, agent/model/permission controls and worktree toggle. */
export function NewThreadComposer({ onSend, dropActive, dropCount, chips, attachmentCount, input, chip, agentPicker, notice, native, onAttach, onDictation, extraTools, permission, showAndTellProject, worktree, private: privateThread, send }: NewThreadComposerProps) {
  return (<>
    <MessageComposer onSend={onSend} dropActive={dropActive} dropCount={dropCount} beforeInput={chips} input={input}
      afterInput={<>
        <ComposerOptions chip={chip} picker={<ComposerAgentPicker {...agentPicker} />} />
        {notice}
        <VoiceNotice target />
      </>}
      tools={<>
        <Button type="button" variant="ghost" size="icon" className="composer-attach" aria-label="Attach files" title="Attach files (⌘ ⇧ U)" onClick={onAttach} disabled={!native}><Plus size={20}/></Button>
        <MicButton target onText={onDictation} />
        {extraTools}
        <PermissionSelect provider={permission.provider} value={permission.value} onChange={permission.onChange} disabled={permission.disabled}/>
        {canShowAndTell(native) && <ShowAndTellButton origin={showAndTellProject ? { project: showAndTellProject } : undefined}/>}
        <Button type="button" variant="ghost" size="icon" className="composer-worktree" aria-label="Separate worktree" aria-pressed={worktree.value} data-active={worktree.value} disabled={!!privateThread?.value} title={privateThread?.value ? "Private threads never use a separate worktree." : worktree.value ? "Separate worktree: on. New branch from the current commit; uncommitted files stay in the original folder." : "Separate worktree: off. Uses the project folder directly. Your choice is remembered."} onClick={worktree.onToggle}><GitBranch size={18}/></Button>
        {privateThread && <Button type="button" variant="ghost" size="icon" className="composer-private" aria-label="Private thread" aria-pressed={privateThread.value} data-active={privateThread.value}
          disabled={(!privateThread.supported && !privateThread.value) || privateThread.disabled} title={privateThread.supported ? PRIVATE_THREAD_HINT : privateThread.unsupportedHint ?? PRIVATE_UNSUPPORTED_HINT} onClick={privateThread.onToggle}><EyeOff size={18}/></Button>}
        <span className="composer-spacer"/>
        {attachmentCount > 0 && <span className="sr-only" role="status">{`${attachmentCount} file${attachmentCount === 1 ? "" : "s"} attached`}</span>}
        <Button className="chat-send" size="icon" aria-label="Start thread" title={send.title} aria-describedby={send.describedBy} disabled={send.disabled}><ArrowUp size={16}/></Button>
      </>}
    />
    <p className="sr-only">Enter to start · Shift Enter for new line</p>
  </>);
}
