import type { CompanionClient, CompanionSnapshot } from '../companion';

/**
 * Scout operations a phone may call over `/v1/composer`. Exactly the allowlist in
 * apps/native/src-tauri/src/companion_operations.rs (`SCOUT_PHONE_OPERATIONS`); a Rust test and `scout-client.test.ts` pin both.
 * The `input` of each is the host payload (the desktop command's `params`), never wrapped in `{ params }`.
 */
export type ScoutOperation =
  | 'scout_auto_state' | 'scout_auto_proposals' | 'scout_auto_run_status' | 'scout_feed_list' | 'scout_feed_mark_read' | 'scout_notes_list' | 'scout_notes_get'
  | 'scout_inbox_read' | 'scout_sources_read' | 'scout_file_read' | 'scout_mail_thread' | 'scout_list_archived'
  | 'openrouter_status' | 'openrouter_decision_models' | 'connectors_status' | 'connectors_provider'
  | 'scout_auto_respond' | 'scout_auto_issue_action' | 'scout_auto_undo' | 'scout_auto_activate' | 'scout_auto_pause' | 'scout_auto_delete_bucket'
  | 'scout_auto_run_item' | 'scout_sync_now' | 'scout_notes_mark_read' | 'scout_sources_write' | 'scout_file_write' | 'openrouter_check_model';

/** The props every Scout tab receives. `snapshot` carries `workspaces` and `projects`. */
export type ScoutTabProps = { client: CompanionClient; snapshot: CompanionSnapshot };

export type ScoutTabId = 'inflow' | 'feed' | 'overview' | 'buckets' | 'sources';
export const SCOUT_TABS: { id: ScoutTabId; label: string }[] = [
  { id: 'inflow', label: 'Inflow' }, { id: 'feed', label: 'Feed' }, { id: 'overview', label: 'Overview' }, { id: 'buckets', label: 'Buckets' }, { id: 'sources', label: 'Sources' },
];

export const SCOUT_UPDATE_MAC_MESSAGE = 'Update Freddai on your Mac to use Scout.';

/** Scout is offered only when this build can call it and the running host on the Mac advertises it (`hostCapabilities.scout`). */
export const scoutAvailable = (client: CompanionClient, snapshot: CompanionSnapshot): boolean => !!client.scout && snapshot.hostCapabilities?.scout === true;

export const errorMessage = (e: unknown): string => e instanceof Error ? e.message : typeof e === 'string' ? e : JSON.stringify(e);
