import { useRef, useState, type ReactNode } from "react";
import { ArrowUp, Phone, Plus } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { MessageComposer } from "../../conversation/MessageComposer";
import { noteSend } from "../../motion/sendFlight";
import { ShowAndTellButton } from "../show-and-tell/ShowAndTellButton";
import { canShowAndTell } from "../show-and-tell/showAndTell";
import { ComposerAgentPicker } from "../ComposerAgentPicker";
import { ComposerOptions } from "../AgentComposer";
import { PermissionSelect } from "../PermissionSelect";
import { MicButton, VoiceNotice } from "../VoiceControls";
import { useVoiceCall } from "../voiceCall";
import { useMacCallFocus } from "../useCallFocus";
import type { CallFocusWire } from "../../conversation/callFocus";
import { clearVoice, consumeVoice, markVoice } from "../voiceOrigin";
import { getDraft, setDraft as setStoredDraft, useDraft } from "../drafts";
import { focusEnd, joinDictation } from "../voice";
import { agentDisplayName, type Account, type Attachment, type PermissionMode } from "../types";
import type { ModelConfiguration } from "../model-levels";
import "../../call-start.css";

/** What the manager's first-message composer collected. Anything left undefined falls back to the host's defaults. */
export type ManagerFirstRequest = {
  text: string; attachments: Attachment[];
  account: string; model: string; effort: string; speed?: string;
  permissionMode: PermissionMode;
  /** The text was dictated (mic) or spoken in a voice call. */
  voice: boolean;
  /** Started by the Phone button: the first utterance of a hands-free call. */
  voiceCall: boolean;
  /** Voice-call utterances: which thread "this one" meant when the user began speaking (a manager is always a Master Chief-kind destination). */
  focus?: CallFocusWire;
};

/** Draft key for one project's manager composer, so each manager keeps its own unsent text. */
export const managerDraftKey = (projectId: string) => `manager-first:${projectId}`;

/**
 * The thread composer for a manager with no thread yet: same MessageComposer and tools as a thread page, minus the
 * project chip and worktree toggle (the project is fixed). Files are staged by the host (`pickFiles` / `stageFiles`).
 */
export function ManagerFirstComposer({ projectId, projectName, native, accounts, modelConfiguration, initial, defaultPermission = "bypass", starting = false, onSend, pickFiles, stageFiles, renderChips }: {
  projectId: string; projectName: string; native: boolean;
  accounts: Account[]; modelConfiguration?: ModelConfiguration;
  initial: { account: string; model: string; effort: string; speed?: string };
  defaultPermission?: PermissionMode;
  starting?: boolean;
  onSend: (request: ManagerFirstRequest) => void | Promise<void>;
  /** Opens the file dialog and stages the choice. */
  pickFiles?: () => Promise<Attachment[]>;
  /** Stages pasted clipboard files. */
  stageFiles?: (files: File[]) => Promise<Attachment[]>;
  renderChips?: (files: Attachment[], set: (files: Attachment[]) => void, staging: number) => ReactNode;
}) {
  const key = managerDraftKey(projectId);
  const draft = useDraft(key);
  const setDraft = (value: string | ((previous: string) => string)) => {
    const next = typeof value === "function" ? value(getDraft(key)) : value;
    if (!next) clearVoice(key);
    setStoredDraft(key, next);
  };
  const [account, setAccount] = useState(initial.account), [model, setModel] = useState(initial.model), [effort, setEffort] = useState(initial.effort), [speed, setSpeed] = useState(initial.speed ?? "");
  const [permission, setPermission] = useState<PermissionMode>(defaultPermission);
  const [files, setFiles] = useState<Attachment[]>([]), [staging, setStaging] = useState(0), [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const selected = accounts.find(a => a.id === account) ?? accounts[0];
  const locked = starting;
  const stage = async (load?: () => Promise<Attachment[]>) => {
    if (!load) return;
    setStaging(n => n + 1); setError("");
    try {
      const added = await load();
      setFiles(old => [...old, ...added.filter(a => !old.some(o => o.id === a.id))]);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setStaging(n => n - 1); }
  };
  const submit = (text: string, voiceCall: boolean, voice: boolean, focus?: CallFocusWire) => {
    const value = text.trim();
    if (!value || locked || staging || !selected) return;
    const request: ManagerFirstRequest = { text: value, attachments: files, account: selected.id, model, effort, speed: speed || undefined, permissionMode: permission, voice, voiceCall, ...(focus ? { focus } : {}) };
    setError("");
    return Promise.resolve(onSend(request)).then(() => { setFiles([]); if (getDraft(key) === text) setStoredDraft(key, ""); }, (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); });
  };
  const macFocus = useMacCallFocus(native);
  const call = useVoiceCall({
    threadId: `manager-first-call:${projectId}`,
    enabled: native && !!selected && !locked,
    thread: {
      isBusy: () => locked,
      stopTurn: async () => {},
      sendText: async (prompt, _attachments, options) => { await submit(prompt, true, true, options?.focus); },
      getFocus: macFocus.getFocus,
    },
    view: { busy: locked, messages: [] },
  });
  return <>
    {error && <p role="alert" className="inline-error">{error}</p>}
    <MessageComposer className="chat-composer chief-first-composer" onSend={() => { noteSend(input.current, { voice: consumeVoice(key) }); void submit(draft, false, false); }}
      beforeInput={renderChips?.(files, setFiles, staging)}
      input={{ id: "manager-first-composer", inputRef: input, autoFocus: true, "aria-label": `Message ${projectName}'s manager`, placeholder: `Message ${projectName}'s manager`, disabled: locked, readOnly: locked, value: draft, onValueChange: setDraft,
        onPasteFiles: native && stageFiles && !locked ? pasted => void stage(() => stageFiles(pasted)) : undefined, suggestions: { context: { project: projectId, account: selected?.id } } }}
      afterInput={<>
        <ComposerOptions chip={null} picker={<ComposerAgentPicker options={accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a }))} agent={selected?.id ?? ""}
          onAgentChange={(id, nextModel) => { if (accounts.find(a => a.id === id)?.provider !== selected?.provider) { setModel(nextModel); setEffort("default"); setSpeed(""); } setAccount(id); }}
          account={selected} native={native} modelConfiguration={modelConfiguration} value={{ model, effort, speed: speed || undefined }}
          onChange={value => { setModel(value.model); setEffort(value.effort); setSpeed(value.speed === "fast" ? "fast" : ""); }} disabled={!native || locked} />} />
        <VoiceNotice target />
      </>}
      tools={<>
        <Button type="button" variant="ghost" size="icon" className="composer-attach" aria-label="Attach files" title="Attach files" onClick={() => void stage(pickFiles)} disabled={!native || !pickFiles || locked}><Plus size={20} /></Button>
        <MicButton target onText={(text, button) => {
          setDraft(previous => joinDictation(previous, text)); markVoice(key);
          setTimeout(() => focusEnd(button.closest("form")?.querySelector("textarea")), 0);
        }} />
        {native && <Button type="button" variant="ghost" size="icon" className="call-start" aria-label="Start voice call" title="Start a hands-free voice call" disabled={!call.canStart} onClick={() => call.start()}><Phone size={18} /></Button>}
        <PermissionSelect provider={selected?.provider} value={permission} onChange={setPermission} disabled={locked} />
        {canShowAndTell(native) && <ShowAndTellButton origin={{ project: projectId }} />}
        <span className="composer-spacer" />
        {files.length > 0 && <span className="sr-only" role="status">{`${files.length} file${files.length === 1 ? "" : "s"} attached`}</span>}
        <Button className="chat-send" size="icon" aria-label="Start thread" title={locked ? "Starting…" : "Start thread"} disabled={!native || !!staging || locked || !selected || !draft.trim()}><ArrowUp size={16} /></Button>
      </>} />
  </>;
}
