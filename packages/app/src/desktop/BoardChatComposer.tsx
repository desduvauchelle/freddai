import { useRef, useState, type ReactNode } from "react";
import { noteSend } from "../motion/sendFlight";
import type { BoardComposerContext } from "../boards/board-chat";
import type { Attachment } from "./types";
import { agentDisplayName, type Database, type PermissionMode } from "./types";
import { NewThreadComposer } from "./NewThreadComposer";
import { effectivePermissionMode } from "./PermissionSelect";
import type { HomeLaunchPlan } from "./home-launch";
import { getDraft, setDraft as setStoredDraft, useDraft } from "./drafts";
import { clearVoice, consumeVoice, markVoice } from "./voiceOrigin";
import { focusEnd, joinDictation } from "./voice";

/** What the board chat's composer chose when the user sent. Mirrors the new-thread composer's launch options. */
export type BoardChatChoices = {
  text: string; account: string; model: string | null; effort: string | null; speed: string | null;
  permission_mode: PermissionMode; worktree: boolean; attachments: Attachment[];
};

export const boardChatTarget = (boardId: string) => `board-chat:${boardId}`;

/**
 * The board chat's empty state: the app's real new-thread composer (NewThreadComposer) with its own state, so typing here never
 * touches the New thread dialog. The project is fixed by the board, so there is no project chip. Agent, model, effort, speed,
 * permission and worktree start from what a new thread in that project would use (`plan`) and stay local to this chat.
 */
export function BoardChatComposer({ context, db, native, plan, attachments, setAttachments, staging, dropActive, dropCount, chips, onPasteFiles, onAttach, launch }: {
  context: BoardComposerContext;
  db: Database;
  native: boolean;
  plan: HomeLaunchPlan;
  attachments: Attachment[];
  setAttachments: (files: Attachment[]) => void;
  staging: number;
  dropActive: boolean;
  dropCount?: number;
  chips: (files: Attachment[], set: (files: Attachment[]) => void, staging: number) => ReactNode;
  onPasteFiles: (files: File[]) => void;
  onAttach: () => void;
  launch: (choices: BoardChatChoices) => Promise<string>;
}) {
  const key = boardChatTarget(context.board.id);
  const draft = useDraft(key);
  const setDraft = (value: string | ((previous: string) => string)) => {
    const next = typeof value === "function" ? value(getDraft(key)) : value;
    if (!next) clearVoice(key);
    setStoredDraft(key, next);
  };
  const [accountId, setAccountId] = useState(plan.ok ? plan.account : db.accounts[0]?.id ?? "");
  const [model, setModel] = useState(plan.ok ? plan.model ?? "" : "");
  const [effort, setEffort] = useState(plan.ok ? plan.effort ?? "default" : "default");
  const [speed, setSpeed] = useState(plan.ok && plan.speed === "fast" ? "fast" : "");
  const [permission, setPermission] = useState<PermissionMode>(plan.ok ? plan.permission_mode : "bypass");
  const [worktree, setWorktree] = useState(plan.ok ? plan.worktree : false);
  const input = useRef<HTMLTextAreaElement>(null);
  const account = db.accounts.find(a => a.id === accountId);

  function changeAgent(id: string, nextModel: string) {
    if (db.accounts.find(a => a.id === id)?.provider !== account?.provider) { setModel(nextModel); setEffort("default"); setSpeed(""); }
    setAccountId(id);
  }
  async function send() {
    const text = draft;
    if (!text.trim() || context.busy || staging) return;
    noteSend(input.current, { voice: consumeVoice(key) });
    const files = attachments;
    const started = await context.submit(() => launch({
      text, account: accountId, model: model.trim() || null,
      effort: effort === "default" || !["codex", "claude"].includes(account?.provider ?? "") ? null : effort,
      speed: speed === "fast" ? "fast" : null,
      permission_mode: effectivePermissionMode(account?.provider, permission), worktree, attachments: files,
    }));
    if (!started) return;
    if (getDraft(key) === text) setStoredDraft(key, "");
    setAttachments([]);
  }

  return <NewThreadComposer onSend={() => void send()} dropActive={dropActive} dropCount={dropCount}
    chips={chips(attachments, setAttachments, staging)} attachmentCount={attachments.length} native={native}
    input={{ inputRef: input, threadId: key, "aria-label": "Message about this board", placeholder: context.placeholder, disabled: context.busy, value: draft, suggestions: { context: { project: plan.ok ? plan.project : undefined, account: account?.id } }, onValueChange: setDraft, onPasteFiles: native ? onPasteFiles : undefined }}
    agentPicker={{ options: db.accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a })), agent: accountId, onAgentChange: changeAgent, account, native, modelConfiguration: db.preferences.model_configuration, value: { model, effort, speed: speed || undefined }, onChange: value => { setModel(value.model); setEffort(value.effort); setSpeed(value.speed === "fast" ? "fast" : ""); }, disabled: !native || context.busy }}
    onAttach={onAttach}
    onDictation={(text, button) => {
      setDraft(previous => joinDictation(previous, text)); markVoice(key);
      setTimeout(() => focusEnd(button.closest("form")?.querySelector("textarea")), 0);
    }}
    permission={{ provider: account?.provider, value: permission, onChange: setPermission, disabled: context.busy }}
    showAndTellProject={plan.ok ? plan.project : undefined}
    worktree={{ value: worktree, onToggle: () => setWorktree(!worktree) }}
    send={{ title: "Start thread", disabled: !native || !!staging || context.busy || !draft.trim() }}
  />;
}
