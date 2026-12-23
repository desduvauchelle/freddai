/**
 * Typed functions over `client.scout(...)` for every Scout operation a phone may call. No UI, no state.
 * Argument shapes mirror the desktop clients (auto-api.ts, feed-api.ts, notes-api.ts, mail-api.ts, store.ts); the Mac's own
 * error text reaches the caller unchanged and nothing falls back to empty data.
 */
import type { CompanionClient } from '../companion';
import type { ScoutOperation } from './types';
import type { ActivateArgs, Activation, AutoState, DeleteBucketResult, Issue, IssueAction, Proposal, PropState, RunItemParams, RunItemResult, RunStatus, UndoResult } from '../../desktop/scout/auto-api';
import type { FeedPage } from '../../desktop/scout/feed/feed-model';
import type { MailThreadData } from '../../desktop/scout/mail/mail-api';
import { toNote, toNoteWithHistory, type RawNote, type NoteWithHistory } from '../../desktop/scout/notes/notes-api';
import { applySourcePrefs, deriveSourcePrefs, parseBucketsFile, parseItemsFile, parseSourcePrefsFile } from '../../desktop/scout/store';
import type { ConnectorsStatus, ProviderId } from '../../connectors-client';
import type { OpenRouterDecisionModel, OpenRouterModelCheck, OpenRouterStatus } from '../../openrouter-client';
import { SCOUT_FILES } from '../../desktop/scout/types';
import type { BucketsFile, ItemsFile, Note, ScoutFileName, Source, SourcePrefsFile } from '../../desktop/scout/types';

/** The host's `{path?, exists, content}` file answer (the Mac never sends its path to a phone). */
type FileAnswer = { exists: boolean; content: string | null };
const need = (client: CompanionClient) => <T,>(operation: ScoutOperation, input?: unknown): Promise<T> =>
  client.scout ? client.scout<T>(operation, input) : Promise.reject(new Error('This version of Freddai cannot reach Scout. Update the app.'));

async function readFile(client: CompanionClient, name: ScoutFileName): Promise<string | null> {
  const answer = await need(client)<FileAnswer>('scout_file_read', { name });
  return answer.exists && answer.content != null ? answer.content : null;
}
const writeFile = (client: CompanionClient, name: ScoutFileName, file: unknown) =>
  need(client)<unknown>('scout_file_write', { name, content: JSON.stringify(file, null, 2) }).then(() => undefined);

// ---- Automation state and proposals
export const loadAutoState = (client: CompanionClient) => need(client)<AutoState>('scout_auto_state', {});
export const listProposals = async (client: CompanionClient, opts: { state?: PropState; bucket_id?: string } = {}): Promise<Proposal[]> =>
  (await need(client)<{ proposals: Proposal[] }>('scout_auto_proposals', { state: opts.state ?? null, bucket_id: opts.bucket_id ?? null })).proposals;
export const runStatus = (client: CompanionClient, proposalId: string) => need(client)<RunStatus>('scout_auto_run_status', { proposal_id: proposalId });
/** Approve or reject. Approving a proposal that sends or forwards mail sends it: the phone shows the outgoing message first. */
export const respondProposal = (client: CompanionClient, id: string, decision: 'approve' | 'reject', requestId?: string) =>
  need(client)<{ proposal: Proposal; unchanged?: boolean; retried?: boolean }>('scout_auto_respond', { id, decision, request_id: requestId ?? null });
export const issueAction = (client: CompanionClient, id: string, action: IssueAction, opts: { until?: number | string; note?: string } = {}) =>
  need(client)<{ issue: Issue }>('scout_auto_issue_action', { id, action, until: opts.until ?? null, note: opts.note ?? null });
export const undoProposal = (client: CompanionClient, proposalId: string) => need(client)<UndoResult>('scout_auto_undo', { proposal_id: proposalId });
/** `revision` is the bucket's `current_revision`. Off = "draft", Baby monitor = "training", Automatic = "automatic". */
export const setBucketMode = (client: CompanionClient, args: ActivateArgs) =>
  need(client)<Activation>('scout_auto_activate', { bucket_id: args.bucket_id, mode: args.mode, revision: args.revision, account: args.account ?? null, project: args.project ?? null });
export const pauseBucket = (client: CompanionClient, bucketId: string, paused: boolean) => need(client)<Activation>('scout_auto_pause', { bucket_id: bucketId, paused });
export const deleteBucket = (client: CompanionClient, bucketId: string) => need(client)<DeleteBucketResult>('scout_auto_delete_bucket', { bucket_id: bucketId });
export const runItem = (client: CompanionClient, params: RunItemParams) => need(client)<RunItemResult>('scout_auto_run_item', { ...params });
/** Up to 40 seconds on the Mac; rejects with `already_running` text when a sync is in progress. */
export const syncNow = (client: CompanionClient) => need(client)<SyncResult>('scout_sync_now', {});
export interface SyncResult { syncedAt: number; sources: { sourceId: string; fetched: number; newItems: number; error?: string }[]; matched: number; proposed: number; executed: number; needsAgent: number }

// ---- Feed and notes
export const listFeed = (client: CompanionClient, args: { limit?: number; before?: string; /** Keep only the posts of this mail address; the Mac filters before paging, so `nextBefore` pages the filtered list. */ account?: string } = {}) =>
  need(client)<FeedPage>('scout_feed_list', { ...(args.limit !== undefined ? { limit: args.limit } : {}), ...(args.before ? { before: args.before } : {}), ...(args.account ? { account: args.account } : {}) });
export const markFeedRead = (client: CompanionClient, ids: readonly string[]) =>
  need(client)<{ marked: number }>('scout_feed_mark_read', { ids: [...ids] });
export const listNotes = async (client: CompanionClient): Promise<Note[]> => (await need(client)<{ notes: RawNote[] }>('scout_notes_list', {})).notes.map(toNote);
export const getNote = async (client: CompanionClient, id: string): Promise<NoteWithHistory> => toNoteWithHistory(await need(client)<RawNote>('scout_notes_get', { id }));
export const markNoteRead = async (client: CompanionClient, id: string): Promise<Note> => toNote(await need(client)<RawNote>('scout_notes_mark_read', { id }));

// ---- Data files under the Mac's scout-v6 folder
/** The inbox (items, workspaces, sources as the sync wrote them); null when the Mac has no inbox file yet. */
export async function readInbox(client: CompanionClient): Promise<ItemsFile | null> {
  const answer = await need(client)<FileAnswer>('scout_inbox_read', {});
  return answer.exists && answer.content != null ? parseItemsFile(answer.content) : null;
}
/** scout-sources.json (agent-held mailboxes); null when absent. Opaque to the phone beyond its JSON. */
export async function readSources(client: CompanionClient): Promise<Record<string, unknown> | null> {
  const answer = await need(client)<FileAnswer>('scout_sources_read', {});
  return answer.exists && answer.content != null ? JSON.parse(answer.content) as Record<string, unknown> : null;
}
export const writeSources = (client: CompanionClient, file: Record<string, unknown>) => need(client)<unknown>('scout_sources_write', { content: JSON.stringify(file, null, 2) }).then(() => undefined);
export async function readSourcePrefs(client: CompanionClient): Promise<SourcePrefsFile> {
  const raw = await readFile(client, SCOUT_FILES.prefs);
  return raw == null ? { version: 1, sources: {} } : parseSourcePrefsFile(raw);
}
export const writeSourcePrefs = (client: CompanionClient, prefs: SourcePrefsFile) => writeFile(client, SCOUT_FILES.prefs, prefs);
/** The inbox's sources with the user's choices (pause, workspace, project, nickname) laid over them, like the Mac's Sources page. */
export async function loadSources(client: CompanionClient): Promise<Source[]> {
  const [inbox, prefs] = await Promise.all([readInbox(client), readSourcePrefs(client)]);
  return applySourcePrefs(inbox?.sources ?? [], prefs);
}
/** The fields of a source the phone may change. Empty `workspaceId`, `projectId` or `nickname` clears it. */
export type SourceChange = { paused?: boolean; workspaceId?: string; projectId?: string; nickname?: string };
/** One source with a change laid over it (also used for the phone's optimistic update, so both agree). */
export function applySourceChange(s: Source, change: SourceChange): Source {
  const out: Source = { ...s };
  if (change.paused !== undefined) out.paused = change.paused;
  if (change.workspaceId !== undefined) { if (change.workspaceId) out.workspaceId = change.workspaceId; else delete out.workspaceId; }
  if (change.projectId !== undefined) { if (change.projectId) out.projectId = change.projectId; else delete out.projectId; }
  if (change.nickname !== undefined) { if (change.nickname.trim()) out.nickname = change.nickname.trim(); else delete out.nickname; }
  return out;
}
/** Changes one source's choices and saves them the way the Mac's Sources page does (derived prefs over the existing file); returns the updated sources. */
export async function updateSourcePref(client: CompanionClient, sourceId: string, change: SourceChange): Promise<Source[]> {
  const [inbox, prefs] = await Promise.all([readInbox(client), readSourcePrefs(client)]);
  const current = applySourcePrefs(inbox?.sources ?? [], prefs);
  if (!current.some(s => s.id === sourceId)) throw new Error(`Source ${sourceId} is not in Scout anymore. Refresh and try again.`);
  const next = current.map(s => s.id === sourceId ? applySourceChange(s, change) : s);
  const file = deriveSourcePrefs(next, prefs);
  // deriveSourcePrefs drops cleared fields, but the inbox file (host-written, read-only on the phone) may still carry the old value: an explicit "" records the clearing (`applySourcePrefs` reads "" as unassigned).
  const entry = { ...file.sources[sourceId]! };
  if (change.workspaceId === '') entry.workspaceId = '';
  if (change.projectId === '') entry.projectId = '';
  if (change.nickname !== undefined && !change.nickname.trim()) entry.nickname = '';
  file.sources[sourceId] = entry;
  await writeSourcePrefs(client, file);
  return applySourcePrefs(inbox?.sources ?? [], file);
}
/** scout-buckets.json exactly as the Mac holds it (text); null when absent. Saves start from this, never from the parsed copy, so fields the phone does not know survive. */
export const readBucketsText = (client: CompanionClient): Promise<string | null> => readFile(client, SCOUT_FILES.buckets);
export const readBuckets = async (client: CompanionClient): Promise<BucketsFile> => {
  const raw = await readBucketsText(client);
  return raw == null ? { version: 2, buckets: [], rulesLearned: [] } : parseBucketsFile(raw);
};
/** Replaces the whole file from a parsed copy. The phone's own saves do not use it (they would drop fields the phone does not know); it stays for callers that really own the file. */
export const writeBuckets = (client: CompanionClient, file: BucketsFile) => writeFile(client, SCOUT_FILES.buckets, file);
/** Writes scout-buckets.json from its text (see `readBucketsText`). Callers re-read immediately before and change only what the user edited. */
export const writeBucketsText = (client: CompanionClient, text: string) => need(client)<unknown>('scout_file_write', { name: SCOUT_FILES.buckets, content: text }).then(() => undefined);

// ---- Mail, models, connectors (read only; keys and sign-ins stay on the Mac)
export const mailThread = (client: CompanionClient, args: { account: string; thread_id?: string; message_id?: string }) => need(client)<MailThreadData>('scout_mail_thread', args);
export const listArchived = (client: CompanionClient, args: Record<string, unknown>) => need(client)<unknown>('scout_list_archived', args);
export const openrouterStatus = (client: CompanionClient) => need(client)<OpenRouterStatus>('openrouter_status', {});
export const decisionModels = (client: CompanionClient) => need(client)<OpenRouterDecisionModel[]>('openrouter_decision_models', {});
export const checkOpenrouterModel = (client: CompanionClient, model: string, kind?: 'decisions') => need(client)<OpenRouterModelCheck>('openrouter_check_model', kind ? { model, kind } : { model });
export const connectorsStatus = (client: CompanionClient) => need(client)<ConnectorsStatus>('connectors_status', {});
export const connectorsProvider = (client: CompanionClient) => need(client)<{ provider: ProviderId }>('connectors_provider', {});
