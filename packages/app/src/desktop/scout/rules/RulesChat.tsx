import { useMemo, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { threadMessageFetcher } from "../../threadMessage";
import { joinDictation } from "@freddai/shared/voice/voice";
import { launchThread, queueMessage, respond, stop } from "@freddai/shared/agent/client";
import { useFreddaiSnapshot } from "@freddai/shared/agent/useFreddaiSnapshot";
import { Button } from "@freddai/ui/components/button";
import { ThreadTranscript } from "../../../conversation/ThreadTranscript";
import { AgentComposer, useAgentChoice } from "../../AgentComposer";
import { Permission } from "../../AgentRequest";
import type { Bucket, Source } from "../types";
import { buildRulesPrompt, describeChanges, extractProposals, mergePatch, validatePatch } from "./rules-chat-model";

type Card = { key: string; error?: string; changes: string[]; patch?: ReturnType<typeof validatePatch>["patch"] };
type Outcome = { state: "applied" | "discarded"; changes: string[] };

/** Side chat scoped to one bucket. The agent proposes a JSON patch; nothing changes until the user clicks Apply. */
type ChatProps = { bucket: Bucket; sources?: Source[]; onApply: (next: Bucket) => void; context?: never }
  | { bucket?: never; sources?: never; onApply?: never; context: object };

export function RulesChat({ bucket, onApply, sources = [], context }: ChatProps) {
  const [sessions, setSessions] = useState<Record<string, string>>({});
  const scope = bucket?.id ?? "scout-settings";
  const session = sessions[scope] ?? null;
  const { db, error: connectionError } = useFreddaiSnapshot({ openThreads: session ? [session] : [] });
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const thread = db?.sessions.find(s => s.id === session);
  const busy = sending || ["starting", "running", "waiting"].includes(thread?.status ?? "");
  const choice = useAgentChoice(db);
  const { accountId } = choice;
  const provider = db?.accounts.find(a => a.id === (thread?.account ?? accountId))?.provider ?? "codex";

  const cards = useMemo(() => bucket ? (thread?.messages ?? []).filter(m => m.role === "assistant").flatMap(m => extractProposals(m.text).map((p, i): Card => {
    const key = `${m.id}:${i}`;
    if (!p.ok) return { key, error: p.error, changes: [] };
    const { patch, errors } = validatePatch(p.patch, bucket, sources);
    return errors.length ? { key, error: errors.join(" "), changes: [] } : { key, patch, changes: describeChanges(bucket, patch, sources) };
  })) : [], [thread?.messages, bucket, sources]);

  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true); setError("");
    try {
      const prompt = bucket ? buildRulesPrompt(bucket, sources, text.trim()) : [
        "Help the user understand their Freddai Scout settings. Use the current settings snapshot as data.",
        "Explain settings changes the user can make in Scout. Do not edit files, change settings, or operate on connected services.",
        JSON.stringify(context),
        text.trim(),
      ].join("\n\n");
      const ask = bucket ? undefined : { permission_mode: "ask" as const };
      if (session) await queueMessage(session, prompt, ask);
      else {
        if (!accountId) throw new Error("Choose a connected agent.");
        const id = await launchThread({ account: accountId, scout: true, prompt, options: { ...choice.launchOptions(), ...ask } });
        setSessions(s => ({ ...s, [scope]: id }));
      }
      setText("");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setSending(false); }
  };
  const apply = (c: Card) => {
    if (!bucket || !onApply || !c.patch) return;
    onApply(mergePatch(bucket, c.patch));
    setOutcomes(o => ({ ...o, [c.key]: { state: "applied", changes: c.changes } }));
  };

  return (
    <aside className="flex min-h-0 flex-col gap-2" aria-label={bucket ? `Chat about ${bucket.name}` : "Scout settings conversation"}>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!session && <p className="p-3 text-xs text-muted-foreground">{bucket
          ? `Ask to change ${bucket.name}. Review proposed edits before applying them.`
          : "Ask about your Scout sources, buckets, or automation settings."}</p>}
        {session && (
          <ThreadTranscript threadId={thread?.id} fetchMessage={thread ? threadMessageFetcher(thread.id) : undefined} messages={thread?.messages ?? []} active={busy} density="compact">
            {cards.map(c => {
              const out = outcomes[c.key];
              return (
                <div key={c.key} className="my-2 rounded-lg border bg-card p-3 text-sm" data-testid="proposal-card">
                  <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Proposed change</div>
                  {c.error ? <p role="alert" className="text-xs text-destructive">Can't apply this proposal: {c.error}</p>
                    : (out?.changes ?? c.changes).length === 0 ? <p className="text-xs text-muted-foreground">This proposal changes nothing.</p>
                    : <ul className="list-disc pl-4 text-xs">{(out?.changes ?? c.changes).map((x, i) => <li key={i}>{x}</li>)}</ul>}
                  {out ? <p className="mt-2 text-xs font-medium">{out.state === "applied" ? "Applied" : "Discarded"}</p> : (
                    <div className="mt-2 flex gap-2">
                      {!c.error && <Button size="sm" disabled={c.changes.length === 0} onClick={() => apply(c)}>Apply</Button>}
                      <Button size="sm" variant="ghost" onClick={() => setOutcomes(o => ({ ...o, [c.key]: { state: "discarded", changes: c.changes } }))}>Discard</Button>
                    </div>
                  )}
                </div>
              );
            })}
            {thread?.pending && <Permission key={JSON.stringify(thread.pending.request_id ?? thread.pending.id)} pending={thread.pending} provider={provider} onReply={(allow, answers) => respond(session, JSON.stringify(thread.pending!.request_id ?? thread.pending!.id), allow, answers)} />}
          </ThreadTranscript>
        )}
      </div>
      {(error || connectionError) && <p role="alert" className="px-1 text-xs text-destructive">{error || connectionError}</p>}
      <AgentComposer hideProject db={db} choice={choice} native={isTauri()} lockChoices={!!session}
        input={{ value: text, onValueChange: setText, "aria-label": bucket ? "Message Scout about this bucket" : "Message Scout about settings", placeholder: bucket ? "Describe a change to this bucket…" : "Ask about Scout settings…" }}
        onSend={() => void send()} onDictate={t => setText(p => joinDictation(p, t))}
        busy={busy && !!session} onStop={() => session && void stop(session).catch(e => setError(String(e)))}
        sendDisabled={sending || !text.trim() || (!session && !accountId)} />
    </aside>
  );
}
