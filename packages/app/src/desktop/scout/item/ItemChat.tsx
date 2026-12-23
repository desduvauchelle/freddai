import { MessageSquare, ShieldAlert } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { threadMessageFetcher } from "../../threadMessage";
import { joinDictation } from "@freddai/shared/voice/voice";
import { Button } from "@freddai/ui/components/button";
import { useState } from "react";
import { launchThread, queueMessage, respond, stop } from "@freddai/shared/agent/client";
import { useFreddaiSnapshot } from "@freddai/shared/agent/useFreddaiSnapshot";
import { ThreadTranscript } from "../../../conversation/ThreadTranscript";
import { Permission } from "../../AgentRequest";
import { AgentComposer, useAgentChoice } from "../../AgentComposer";
import type { Account } from "../../types";
import type { Item } from "../types";
import { cachedThreadText } from "../mail/mail-api";
import { buildItemPrompt, itemContentText, type PromptContext } from "./prompt";

export interface ItemChatConfig {
  accounts: { id: string; name: string; provider: string }[];
  defaultAccount?: string;
}

/**
 * Safety heuristic: anything that sends, accepts, deletes or pays should be announced by the agent as a line
 * starting with "CONFIRM:". When the latest assistant message contains one, we render a confirm button above
 * the composer that sends "Confirmed" back. The agent itself must still hold the action until it sees it.
 */
export function confirmRequest(text: string): string | null {
  const m = /CONFIRM:\s*(.+)/.exec(text);
  return m ? m[1]!.trim() : null;
}

/** Inserts the full cached thread text before the "User message:" tail of the chat prompt, when cached. */
function withThreadText(item: Item, prompt: string): string {
  const full = cachedThreadText(item.id);
  if (!full) return prompt;
  const i = prompt.lastIndexOf("\n\nUser message:\n");
  const block = `\n\nFull thread text:\n${full}`;
  return i < 0 ? prompt + block : prompt.slice(0, i) + block + prompt.slice(i);
}

/** Same authenticated agent transport as the old inbox chat: launchThread, queueMessage, respond, stop. */
export function ItemChat({ item, promptCtx, chat, onThreadStarted }: { item: Item; promptCtx: PromptContext; chat: ItemChatConfig; onThreadStarted: (itemId: string, threadId: string) => void }) {
  const [started, setStarted] = useState<string | null>(null);
  const session = item.thread ?? started;
  const { db, error: connectionError } = useFreddaiSnapshot({ openThreads: session ? [session] : [] });
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  // Same pickers as the thread composer: the live snapshot when it has accounts, else the accounts Scout was given.
  const pool = db && db.accounts.length ? db : { accounts: chat.accounts as Account[], preferences: db?.preferences };
  const choice = useAgentChoice(pool, { account: chat.defaultAccount });
  const { accountId: account } = choice;
  const thread = db?.sessions.find(s => s.id === session);
  const busy = sending || ["starting", "running", "waiting"].includes(thread?.status ?? "");
  const lastAssistant = [...(thread?.messages ?? [])].reverse().find(m => m.role === "assistant")?.text ?? "";
  const confirm = confirmRequest(lastAssistant);
  const provider = chat.accounts.find(a => a.id === (thread?.account ?? account))?.provider ?? db?.accounts.find(a => a.id === thread?.account)?.provider ?? "codex";

  const send = async (message: string) => {
    if (!message.trim() || sending) return;
    setSending(true); setError("");
    try {
      if (session) await queueMessage(session, message);
      else {
        if (!account) throw new Error("Choose an agent first.");
        const id = await launchThread({ account, scout: true, prompt: withThreadText(item, buildItemPrompt(item, promptCtx, message)), options: choice.launchOptions() });
        setStarted(id);
        onThreadStarted(item.id, id);
      }
      setText("");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setSending(false); }
  };

  return (
    <div className="sit-chat">
      <div className="sit-chat-scroll">
        {!session && (
          <div className="sit-chat-empty">
            <MessageSquare size={20} aria-hidden="true" />
            <b>Ask about this item</b>
            <span>The agent gets the full item, its context and the steps that ran. Ask a question, change the draft, or say &quot;make this a rule&quot;.</span>
          </div>
        )}
        {session && (
          <ThreadTranscript threadId={thread?.id} fetchMessage={thread ? threadMessageFetcher(thread.id) : undefined} messages={thread?.messages ?? []} active={busy} density="compact">
            {thread?.pending && <Permission key={JSON.stringify(thread.pending.request_id ?? thread.pending.id)} pending={thread.pending} provider={provider} onReply={(allow, answers) => respond(session, JSON.stringify(thread.pending!.request_id ?? thread.pending!.id), allow, answers)} />}
          </ThreadTranscript>
        )}
      </div>
      {(error || connectionError) && <p role="alert" className="sit-chat-error">{error || connectionError}</p>}
      {confirm && !busy && (
        <div className="sit-confirm"><ShieldAlert size={14} aria-hidden="true" /><span>{confirm}</span><Button type="button" size="sm" onClick={() => void send("Confirmed. Go ahead.")}>Confirm</Button></div>
      )}
      <AgentComposer hideProject db={pool} choice={choice} native={isTauri()} lockChoices={!!session}
        input={{ value: text, onValueChange: setText, "aria-label": "Message the agent", placeholder: "Ask, or tell the agent what to change…" }}
        onSend={() => void send(text)} onDictate={t => setText(p => joinDictation(p, t))}
        busy={busy && !!session} onStop={() => session && void stop(session).catch(e => setError(String(e)))}
        sendDisabled={sending || !text.trim() || (!session && !account)} />
    </div>
  );
}
