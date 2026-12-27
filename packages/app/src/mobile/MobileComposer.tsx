import { useId, useRef, type ReactNode, type Ref } from 'react';
import { ArrowUp, Loader2, Paperclip, Plus, Square, X } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { MessageComposer } from '../conversation/MessageComposer';
import { ComposerAgentPicker, type AssistantOption } from '../desktop/ComposerAgentPicker';
import { PermissionSelect } from '../desktop/PermissionSelect';
import type { AgentSelection, Model } from '../desktop/agent-selection';
import type { ModelConfiguration } from '../desktop/model-levels';
import type { Attachment, PermissionMode } from '../desktop/types';

/** The pickers and file strip: everything the host app supplies from its own state, so every surface wires them the same way. */
export type MobileComposerControls = {
  provider?: string;
  /** Model the host dispatched on the thread's latest turn (names a level alias on a provider without levels). */
  dispatchedModel?: string | null;
  permission: PermissionMode;
  /** Full access is chosen but the thread's agent cannot give it now: shown as on hold. */
  permissionHeld?: boolean;
  /** Reply surfaces: the pick the Mac has not received yet, the only mode a reply carries (`replyPermission`). */
  sendPermission?: PermissionMode;
  /** The model was picked here for a Master Chief / manager chat: it wins over the level fixed in Settings (`composerOptions`). */
  ownerPick?: boolean;
  /** A reply carrying `sendPermission` was queued. */
  onPermissionSent?: () => void;
  onPermissionChange: (mode: PermissionMode) => void;
  agentOptions: AssistantOption[];
  agent: string;
  /** The thread's connection was removed and no replacement is chosen yet: the picker warns and asks for one. */
  agentMissing?: boolean;
  onAgentChange: (id: string, model: string) => void;
  selection: AgentSelection;
  onSelectionChange: (selection: AgentSelection) => void;
  modelConfiguration?: ModelConfiguration;
  /** The connection can list models itself (`client.models`). */
  nativeModels: boolean;
  loadModels?: () => Promise<Model[]>;
  files: readonly Attachment[];
  onRemoveFile: (id: string) => void;
  onAttach: (list: FileList | File[] | null) => void | Promise<void>;
  onPasteFiles: (files: File[]) => void;
  /** Attaching is not possible right now (offline, busy, no `client.attach`). */
  attachDisabled: boolean;
  /** Files are being copied to the Mac. */
  staging: boolean;
  /** Everything else that locks the pickers (offline, an action in flight). */
  controlsDisabled: boolean;
};

export type MobileComposerProps = MobileComposerControls & {
  /** `new` starts a thread (Start thread); `reply` continues one (Send reply / Queue message). */
  mode: 'new' | 'reply';
  onSend: (steer: boolean) => void;
  canSend: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  inputRef?: Ref<HTMLTextAreaElement>;
  rows?: number;
  ariaLabel?: string;
  placeholder?: string;
  /** A reply to a running thread: the send button queues. */
  busy?: boolean;
  /** Shown above the input (quote chip, "choose a project" notice). */
  beforeInput?: ReactNode;
  /** Present while a turn can be stopped: renders the Stop button. */
  stop?: { pending: boolean; disabled: boolean; onStop: () => void };
};

/**
 * The web composer of the companion app: attach "+" with its file strip, access mode, agent / model picker, Stop, send,
 * paste-to-attach and the help text. MobileApp's new-thread and conversation screens, the board chat's empty state and
 * the embedded thread conversation all render this one component. It has no dictation control: voice on iOS lives in the
 * native composer, never in this web one.
 */
export function MobileComposer(props: MobileComposerProps) {
  const { mode, onSend, canSend, draft, onDraftChange, inputRef, rows = 2, ariaLabel, placeholder, busy = false, beforeInput, stop,
    provider, dispatchedModel, permission, permissionHeld, onPermissionChange, agentOptions, agent, agentMissing, onAgentChange, selection, onSelectionChange, modelConfiguration, nativeModels, loadModels,
    files, onRemoveFile, onAttach, onPasteFiles, attachDisabled, staging, controlsDisabled } = props;
  const fileInput = useRef<HTMLInputElement>(null), helpId = `${useId()}-composer-help`;
  return <MessageComposer className="companion-composer" toolsClassName="companion-composer-tools" onSend={onSend}
    beforeInput={<>
      {beforeInput}
      <input ref={fileInput} type="file" multiple hidden aria-label="Choose attachments" onChange={e => {
        const input = e.target;
        // The FileList is live: attach reads it synchronously, then the input is cleared so the same file can be picked again.
        void Promise.resolve(onAttach(input.files)).finally(() => { input.value = ''; });
      }} />
      {!!files.length && <div className="companion-attachments">{files.map(file => <span key={file.id}><Paperclip size={13} /><span>{file.name}</span><Button type="button" variant="ghost" size="icon" aria-label={`Remove attachment ${file.name}`} onClick={() => onRemoveFile(file.id)}><X size={14} /></Button></span>)}</div>}
    </>}
    input={{ inputRef, rows, 'aria-describedby': helpId, 'aria-label': ariaLabel ?? (mode === 'new' ? 'New thread prompt' : 'Reply'),
      placeholder: placeholder ?? (mode === 'new' ? 'Describe the task…' : busy ? 'Draft your next message…' : 'Message your agent…'),
      value: draft, keyboard: 'adaptive', onPasteFiles, onValueChange: onDraftChange }}
    tools={<>
      <Button type="button" variant="ghost" size="icon" className="companion-attach" aria-label="Attach files" disabled={attachDisabled} onClick={() => fileInput.current?.click()}><Plus size={20} /></Button>
      {provider && <PermissionSelect provider={provider} value={permission} held={permissionHeld} onChange={onPermissionChange} disabled={controlsDisabled} />}
      <span className="companion-composer-spacer" />
      <ComposerAgentPicker options={agentOptions} agent={agent} missing={agentMissing} onAgentChange={onAgentChange} native={nativeModels} provider={provider} dispatchedModel={dispatchedModel} modelConfiguration={modelConfiguration}
        loadModels={loadModels} value={selection} onChange={onSelectionChange} disabled={controlsDisabled} />
      {stop && (stop.pending
        ? <Button type="button" variant="ghost" size="icon" aria-label="Stopping…" aria-busy="true" disabled><Loader2 size={16} className="activity-spin" aria-hidden="true" /></Button>
        : <Button type="button" variant="ghost" size="icon" aria-label="Stop current turn and pause queue" disabled={stop.disabled} onClick={stop.onStop}><Square size={16} /></Button>)}
      <Button type="submit" size="icon" className="companion-send" aria-label={mode === 'new' ? 'Start thread' : busy ? 'Queue message' : 'Send reply'} disabled={!canSend}><ArrowUp size={20} /></Button></>}
    afterTools={<>
      {staging && <p className="companion-attachment-status" role="status">Copying attachments to your Mac…</p>}
      <p id={helpId} className="sr-only">Return inserts a new line on iPhone. Command or Control Enter steers an active turn. During an active turn, Send lets Freddy decide whether to queue, steer or interrupt, and queued messages offer Steer and Interrupt buttons. Stop pauses pending messages.</p></>} />;
}
