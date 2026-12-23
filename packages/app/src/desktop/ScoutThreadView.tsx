import { useState } from "react";
import { threadMessageFetcher } from "./threadMessage";
import { ArrowUp, Square, X } from "lucide-react";
import { joinDictation } from "@freddai/shared/voice/voice";
import { queueMessage, stop } from "@freddai/shared/agent/client";
import { Button } from "@freddai/ui/components/button";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import { ThreadTranscript } from "../conversation/ThreadTranscript";
import { MessageComposer } from "../conversation/MessageComposer";
import { Permission } from "./AgentRequest";
import { MicButton } from "./VoiceControls";
import { busy, type Account, type Session } from "./types";

/**
 * One agent thread that Scout started (a skill run, discovery or triage, an item task), shown in a right-hand sheet.
 * Scout has no thread workspace, so this is the whole "Open thread" experience: the transcript, the failure reason, the Permission card
 * when the agent is waiting for approval (the reply goes to the host via `onRespond`) and a reply composer (queued while the agent is busy, Stop while it runs).
 */
export function ScoutThreadView({ thread, accounts, onClose, onRespond }: {
  thread: Session | undefined;
  accounts: Account[];
  onClose: () => void;
  onRespond: (thread: Session, allow: boolean, answers: Record<string, unknown>, scope?: "session") => Promise<void>;
}) {
  const provider = thread ? accounts.find(a => a.id === thread.account)?.provider ?? "codex" : "codex";
  return <section className="thread-detail" aria-label="Thread">
    <div className="pane-title">
      <span className="min-w-0 flex-1 truncate">{thread?.title || "Thread"}</span>
      {thread && <span className="text-muted-foreground">{thread.status}</span>}
      <Button variant="ghost" size="icon" aria-label="Close thread" onClick={onClose}><X size={14} /></Button>
    </div>
    <ScrollArea className="min-h-0 flex-1" viewportProps={{ className: "chat-transcript", role: "region", "aria-label": "Conversation messages" }}>
      {!thread
        ? <p className="native-empty" role="status">Loading conversation…</p>
        : <ThreadTranscript threadId={thread.id} fetchMessage={threadMessageFetcher(thread.id)} messages={thread.messages} tasks={thread.tasks} active={busy(thread)}>
            {thread.error && <p role="alert" className="inline-error">{thread.error}</p>}
            {thread.status === "interrupted" && !thread.error && <p role="alert" className="inline-error">This turn was interrupted.</p>}
          </ThreadTranscript>}
    </ScrollArea>
    {thread?.pending && <div className="p-3">
      <Permission key={JSON.stringify(thread.pending.request_id ?? thread.pending.id)} pending={thread.pending} provider={provider}
        onReply={(allow, answers, scope) => onRespond(thread, allow, answers, scope)} />
    </div>}
    {thread && <ThreadReply key={thread.id} thread={thread} />}
  </section>;
}

/** Follow-up composer for one thread. Keyed by thread id so the draft lives exactly as long as that thread's sheet stays mounted. */
function ThreadReply({ thread }: { thread: Session }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const running = busy(thread);
  const send = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true); setError("");
    try { await queueMessage(thread.id, message); setText(""); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSending(false); }
  };
  return <div className="p-3">
    {error && <p role="alert" className="inline-error">{error}</p>}
    <MessageComposer onSend={() => void send()} input={{ value: text, onValueChange: setText, "aria-label": "Reply to the agent", placeholder: running ? "Queue a message for when the agent is done…" : "Reply to the agent…" }}
      tools={<>
        <MicButton target onText={t => setText(p => joinDictation(p, t))} />
        <span className="composer-spacer" />
        {running && <Button type="button" className="chat-send" size="icon" variant="outline" aria-label="Stop" title="Stop" onClick={() => void stop(thread.id).catch(e => setError(e instanceof Error ? e.message : String(e)))}><Square size={13} /></Button>}
        <Button className="chat-send" size="icon" aria-label={running ? "Queue message" : "Send"} title={running ? "Queue message" : "Send"} disabled={sending || !text.trim()}><ArrowUp size={16} /></Button>
      </>} />
  </div>;
}
