import { MessageSquare } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { threadMessageFetcher } from "../../threadMessage";
import { joinDictation } from "@freddai/shared/voice/voice";
import { useEffect, useRef, useState } from "react";
import { launchThread, queueMessage, respond, stop } from "@freddai/shared/agent/client";
import { useFreddaiSnapshot } from "@freddai/shared/agent/useFreddaiSnapshot";
import { ThreadTranscript } from "../../../conversation/ThreadTranscript";
import { Permission } from "../../AgentRequest";
import { AgentComposer, useAgentChoice } from "../../AgentComposer";
import type { Account } from "../../types";
import type { Note } from "../types";
import type { ItemChatConfig } from "../item/ItemChat";
import { noteErrorText } from "./notes-api";

/** The first message of a notepad chat: the note, the request and the one way the agent may change the note. */
export function buildNotePrompt(note: Pick<Note, "id" | "title" | "markdown">, userText: string): string {
  return [
    `Scout notepad · ${note.title}`,
    `Note id: ${note.id}`,
    `Title: ${note.title}`,
    `Current markdown:\n${note.markdown.trim() ? note.markdown : "(empty)"}`,
    `User request:\n${userText.trim()}`,
    "Edit this notepad by calling the tool `freddai_scout_edit_note` with `note_id`, the FULL new `markdown` (empty string to clear it) and a one-line `summary`. Never reply with the edited text only; always call the tool. Then confirm in one sentence what changed.",
  ].join("\n\n");
}

export interface NoteChatProps {
  note: Note;
  chat: ItemChatConfig;
  /** Persists the thread on the note (`scout_notes_set_thread`); resolves with the updated note. */
  setThread: (noteId: string, threadId: string) => Promise<Note>;
  /** Called with the note the host returned once the thread is linked. */
  onLinked?: (note: Note) => void;
  /** True while the agent is working; the panel uses it to refresh the note. */
  onBusyChange?: (busy: boolean) => void;
}

/** Chat beside a notepad, built like ItemChat: launchThread for the first message, queueMessage after. */
export function NoteChat({ note, chat, setThread, onLinked, onBusyChange }: NoteChatProps) {
  const [started, setStarted] = useState<string | null>(null);
  const session = note.threadId ?? started;
  const { db, error: connectionError } = useFreddaiSnapshot({ openThreads: session ? [session] : [] });
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [linkError, setLinkError] = useState("");
  const [sending, setSending] = useState(false);
  const pool = db && db.accounts.length ? db : { accounts: chat.accounts as Account[], preferences: db?.preferences };
  // The host runs the thread in Scout's internal workspace folder; there is no project to choose.
  const choice = useAgentChoice(pool, { account: chat.defaultAccount });
  const { accountId: account } = choice;
  const thread = db?.sessions.find(s => s.id === session);
  const busy = sending || ["starting", "running", "waiting"].includes(thread?.status ?? "");
  const provider = chat.accounts.find(a => a.id === (thread?.account ?? account))?.provider ?? db?.accounts.find(a => a.id === thread?.account)?.provider ?? "codex";
  const onBusy = useRef(onBusyChange);
  onBusy.current = onBusyChange;
  useEffect(() => { onBusy.current?.(busy); }, [busy]);

  const send = async (message: string) => {
    if (!message.trim() || sending) return;
    setSending(true); setError("");
    try {
      if (session) await queueMessage(session, message);
      else {
        if (!account) throw new Error("Choose an agent first.");
        const id = await launchThread({ account, scout: true, prompt: buildNotePrompt(note, message), options: choice.launchOptions() });
        setStarted(id);
        setLinkError("");
        try { onLinked?.(await setThread(note.id, id)); }
        catch (e) {
          const message = noteErrorText(e);
          console.error("scout.note.set_thread_failed", { noteId: note.id, threadId: id, message });
          setLinkError(`Couldn't link this chat to the notepad: ${message}. Restart Scout to finish the update.`);
        }
      }
      setText("");
    } catch (e) { setError(noteErrorText(e)); } finally { setSending(false); }
  };

  return (
    <div className="sit-chat">
      <div className="sit-chat-scroll">
        {!session && (
          <div className="sit-chat-empty">
            <MessageSquare size={20} aria-hidden="true" />
            <b>Ask about this notepad</b>
            <span>Tell the agent what to add, change, remove or clear. It edits the notepad and says what changed.</span>
          </div>
        )}
        {session && (
          <ThreadTranscript threadId={thread?.id} fetchMessage={thread ? threadMessageFetcher(thread.id) : undefined} messages={thread?.messages ?? []} active={busy} density="compact">
            {thread?.pending && <Permission key={JSON.stringify(thread.pending.request_id ?? thread.pending.id)} pending={thread.pending} provider={provider} onReply={(allow, answers) => respond(session, JSON.stringify(thread.pending!.request_id ?? thread.pending!.id), allow, answers)} />}
          </ThreadTranscript>
        )}
      </div>
      {linkError && <p role="alert" className="sit-chat-error" data-testid="note-link-error">{linkError}</p>}
      {(error || connectionError) && <p role="alert" className="sit-chat-error">{error || connectionError}</p>}
      <AgentComposer hideProject db={pool} choice={choice} native={isTauri()} lockChoices={!!session}
        input={{ value: text, onValueChange: setText, "aria-label": "Message the agent", placeholder: "Tell the agent what to change in this notepad…" }}
        onSend={() => void send(text)} onDictate={t => setText(p => joinDictation(p, t))}
        busy={busy && !!session} onStop={() => session && void stop(session).catch(e => setError(String(e)))}
        sendDisabled={sending || !text.trim() || (!session && !account)} />
    </div>
  );
}
