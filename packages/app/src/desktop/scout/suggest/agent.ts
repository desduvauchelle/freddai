/**
 * "Find new suggestions" through the Scout agent. Same launcher as the inflow check: the host's restricted triage thread
 * (`onRunTriage`). The agent saves with the narrow host tool `freddai_scout_suggest_buckets` (crates/core/src/scout_auto.rs), which merges ONLY
 * `suggestedBuckets` into scout-inbox.json (validated like write_inbox, names already suggested or bucketed are skipped, atomic write).
 * The prompt forbids `freddai_scout_write_inbox`, and the tool cannot touch items, so no ownership or status can change.
 * The app then reloads (store.ts `loadScoutState` turns the file's `suggestedBuckets` into pending suggested buckets) and diffs before/after.
 */
import type { Item, ScoutState } from "../types";
import { suggestedBucketsRule } from "../triage-prompt";

/** Emails sent to the agent, newest first. */
export const MAX_SUGGEST_EMAILS = 100;
export const SUGGEST_TOOL = "freddai_scout_suggest_buckets";

export interface SuggestionsPromptInput { state: ScoutState; emails: Item[]; now: number }

export function buildSuggestionsPrompt({ state, emails }: SuggestionsPromptInput): string {
  const sample = [...emails].sort((a, b) => b.receivedAt - a.receivedAt).slice(0, MAX_SUGGEST_EMAILS);
  const known = state.buckets.buckets;
  const already = known.filter(b => b.suggested || b.suggestion).map(b => `${b.name}${b.suggestion ? ` (${b.suggestion.status})` : ""}`);
  const live = known.filter(b => !b.suggested).map(b => ({ name: b.name, enabled: b.enabled, description: b.description ?? b.catches?.summary ?? null, conditions: [...b.conditions.rules.map(r => `${r.field} ${r.op} ${r.value}`), ...(b.onlyAfterRead ? ["only after the mail is marked as read"] : [])] }));
  return [
    `You are Scout. SUGGESTIONS ONLY: look for patterns in the emails below, none of which belongs to any bucket, and propose new suggested buckets. Do not read mail, do not call any connector, do not route, label, archive, draft or file proposals, and do not call \`freddai_scout_write_inbox\`: nothing about the inbox changes in this run.`,
    ``,
    `Emails in no bucket (${sample.length}${emails.length > sample.length ? ` newest of ${emails.length}` : ""}), as compact lines "id | from | subject | preview":`,
    ...sample.map(i => `${i.id} | ${i.from?.name ?? ""} <${i.from?.email ?? ""}> | ${i.title} | ${(i.preview ?? "").replace(/\s+/g, " ").slice(0, 140)}`),
    ``,
    `Existing buckets (do not duplicate; a group one of them already catches is not a new suggestion): ${JSON.stringify(live)}`,
    suggestedBucketsRule(already),
    `matchedItemIds must be ids from the email list above. Propose only patterns you can see in these emails.`,
    ``,
    `SAVE: call \`${SUGGEST_TOOL}\` with {suggestedBuckets: [...]} (the entries described above, at most 5). Freddai validates them, skips names already suggested or already a bucket, and returns {added, skipped}. If it rejects the input it names the field path: fix that field and call it again. If you see no pattern, do not call the tool.`,
    ``,
    `FINISH with one sentence: how many suggestions you added, or that you found no pattern. Be loud about any tool error.`,
  ].join("\n");
}

export interface AgentSuggestDeps {
  state: ScoutState;
  emails: Item[];
  now: number;
  /** Starts the restricted Scout triage thread (the `onRunTriage` the inflow pull uses) and returns its thread id. */
  run: (prompt: string) => Promise<string | void>;
  /** Resolves when the thread has finished; rejects when it failed or timed out. */
  waitForThread: (thread: string) => Promise<void>;
  /** Reloads Scout state from disk (this is where the saved suggestions become pending suggested buckets). */
  reload: () => Promise<ScoutState>;
}

/** One suggestions-only agent run. Returns the reloaded state and the ids of suggestions that were not there before. Every failure throws with a reason. */
export async function runAgentSuggestions(d: AgentSuggestDeps): Promise<{ state: ScoutState; added: string[]; thread: string }> {
  const before = new Set(d.state.buckets.buckets.map(b => b.id));
  const thread = (await d.run(buildSuggestionsPrompt({ state: d.state, emails: d.emails, now: d.now }))) || undefined;
  if (!thread) throw new Error("The Scout agent did not return a thread to wait for.");
  await d.waitForThread(thread);
  const state = await d.reload();
  const added = state.buckets.buckets.filter(b => b.suggested && b.suggestion?.status === "pending" && !before.has(b.id)).map(b => b.id);
  return { state, added, thread };
}
