# Scout in Freddai: product spec (v6)

Scout in Freddai is the desktop mail inbox and automation pane. It reads connected mail, puts each email in a bucket, proposes or performs the bucket's steps, and shows only what needs a person. This file is the product contract; the summary also sits in [spec.md](spec.md) under "Scout". Companion docs: [scout-mail-actions.md](scout-mail-actions.md), [scout-notes.md](scout-notes.md).

Everything below was checked against the code (`crates/core/src/scout_*.rs`, `apps/native/src-tauri/src/{desktop,scout_files,scout_skills}.rs`, `packages/app/src/desktop/scout/**`). Where the standalone Scout app's original doc differed, this file follows Freddai.

## Scope

- **Desktop and Mac satellite only.** Scout is a pane of the Freddai desktop app. Its commands are Tauri commands of the desktop shell; only the operations listed below reach the phone companion. A Mac satellite runs the same pane: every Scout, `openrouter_*`, `connectors_*` and `apple_mail_*` command is forwarded to the host Mac over `/v1/desktop` (`satellite_host.rs`), and all Scout data is read and written in the HOST's `<root>/scout-v6/`, never on the satellite's disk. Host-only, refused with a visible error: uploading or replacing a skill file by `sourcePath` (a file on the satellite's disk, "Uploading skill files from this Mac's disk is only available on the host Mac"; `dataBase64` uploads work), Scout chat and skill threads (`launch` with `scout: true`: "Scout chat and skill threads can only be started on the host Mac"), and the Google sign-in flows (`google_connect_start` and friends: "must be done on your original Mac"). Connector sign-in works: the host returns the provider link and the satellite opens it. `scout_sync_now` forwards with a 120 s budget (the host's own call limit is 40 s). Apple Mail access prompts appear on the host Mac.
- **Phone companion (reduced).** The Freddai phone and tablet apps have a Scout section (dashboard button "Scout", Settings > Scout) with tabs Inflow, Feed, Overview, Buckets, Sources. It calls the paired Mac over `/v1/composer` with exactly the operations in `SCOUT_PHONE_OPERATIONS` (`apps/native/src-tauri/src/companion_operations.rs`), only when the running host advertises `scout_phone` in its `hello`; an older Mac gives "Update Freddai on your Mac to use Scout", never an empty screen. The composer `input` is the host payload (the desktop command's `params`).
  - **On the phone:** read state, proposals, run status, feed, notes, inbox, sources, mail thread, archived mail, connector and model status; approve or reject a proposal (`scout_auto_respond`; a proposal that sends or forwards mail can be approved from the phone too, after the phone shows the outgoing message: recipients, subject and full text, then "Approve & send". The row's button reads "Review & send" and opens that view; a send whose draft cannot be read is not offered for approval. "Approve all" on a bucket with sends asks first and says how many emails will go out); ignore or snooze an issue; undo; set a bucket's mode, pause or delete it; run a bucket on one item; sync now (slow path, up to 40 s); mark notes read; check an OpenRouter model; and write `scout-buckets.json` (rules, Scout model settings), `scout-source-prefs.json` (workspace, project, nickname, pause) and `scout-sources.json` through the same `scout_files` validation on the HOST's `<root>/scout-v6/`. Phones may write only those three files (the inbox and checks files stay host-written), and the Mac's file paths are never sent to a phone.
  - **Mac only, refused on the phone with a readable error:** bucket skills (`scout_skill_*`), the Scout import (`scout_import_run`, `scout_import_status`), API keys and sign-ins (`openrouter_set_key`, `connectors_set_credential`, `connectors_connect`, `connectors_disconnect`, `connectors_set_provider`), composing or sending mail (`scout_mail_send`, `scout_mail_draft`), notes restore and passes, mail archive and attachments. Answering a permission request of a Scout thread that read email stays desktop-window only (the `via` rule on `/v1/respond`, `Runtime::respond_via`); approving a proposal is a separate decision and does not pass through it.
- **Mail only for actions.** Items are email in practice. The item types the UI can render (email, email draft, Slack, event, meeting, to-do, code, note, contact, notification) are display types; the host reads and acts only on mail sources.
- **Storage.** All state is under `<root>/scout-v6/`. Legacy root-level `scout-*` files and the old `scout/` folder are never read or written (see Storage).

## Concepts

| Term | What it is in Freddai |
| --- | --- |
| Source (inbox) | One connected mail account, a `sources` entry of `scout-inbox.json`, with an optional `workspaceId`. |
| Workspace | Groups inboxes and the items that arrive in them. An item's `workspaceId` equals its inbox's workspace when it has one. There are no projects: the inbox file is version 3 and a write containing `projects` is rejected with its field path. |
| Item | One email (thread). Status: `new`, `handled`, `waiting`, `to_check`, `needs_review`, `done`, `ignored`, `snoozed`. Lane: `focus` or `backlog`. |
| Bucket | A rule plus ordered steps. Trigger `new_message`; conditions (`all` or `any` over `from`, `to`, `sender`, `subject_body`, `source`, `attachment`); an optional skill check; `stopIf` conditions; a priority (lower runs first); `followThrough`; optional `onlyAfterRead` ("Only after marked as read"). |
| Owner bucket | The one bucket that owns an item: the first match in priority order. Other matches are recorded in `alsoFits`. |
| Mode | Off, Baby monitor (host name `training`) or Automatic, set by activating a bucket revision. A bucket can also be paused. |
| Proposal | The exact actions a bucket's steps call for on one item, bound to a bucket revision. |
| Inflow | The view of what came in since your last look, with what needs your check. |
| Feed | Summaries posted by `feed` steps. |
| Notes | Markdown notes kept up to date by `update_note` steps (see [scout-notes.md](scout-notes.md)). |

## Views

The sidebar has a "Scout" entry. Overview, Inflow and Feed are the primary views; Buckets, Sources, Activity and Automation threads are in the pane's "..." menu. Settings has Sources and the Scout model. A top bar button reads "N to check" when proposals or unchecked items wait, else "Run inflow now".

- **Overview.** Items grouped by workspace, with focus items above backlog, suggested buckets, suggested item actions, "auto-ran" lines with Undo, tasks, and a Notes tile per workspace (a "No workspace" tile only when a note has none). Column count is a user preference.
- **Inflow.** Opens the saved inbox, then syncs. Shows the pipeline, then "to check" grouped by bucket. Per proposal: Approve, Ignore, Not now; per bucket: Approve all N and, where the host allows, Switch to Automatic. Executed proposals show Done and Undo; failed ones show the step error. Finish shows the wrap-up (what you checked, what is left).
- **Item thread.** Click an item: the full email on the left (messages, attachments, what Scout did, how it reasoned, the draft), chat with an agent on the right. The chat starts a Freddai agent thread on the first message and queues later ones. Anything that sends, deletes or changes mail waits for approval.
- **Buckets.** Bucket list, editor with examples (positive, negative, archived mail), Run now with a run log, per-step models for skill steps, and a bucket chat. Starter templates: Newsletters (unsubscribe, archive), Cold pitches (draft a reply, archive), Alerts to tasks (create task); all start disabled.
- **Sources.** One row per real account with sync status and a pause switch. Add or connect accounts through the active connector (see below).
- **Activity.** What Scout did across buckets: proposals, note passes, syncs, with step states (pending, approved, running, done, failed, skipped, undone).
- **Feed.** Posts from `feed` steps: sender, subject, summary, highlights, time; a failed summary still posts with its error.
- **Automation threads.** The agent threads Scout started (origins `scout_run`, `scout_skill`). They are hidden from the general thread lists.

## Buckets, modes and approval

- Matching is deterministic (`scout_match`, no model). Mail no rule claimed can optionally be sorted by an OpenRouter decision model (see Models).
- Activating a bucket records its revision (a hash of its definition). Editing the bucket makes the activation stale; approval refuses a stale revision.
- **Baby monitor:** each match is a held proposal. Approve runs exactly the approved actions; Reject discards it.
- **Automatic:** the proposal runs immediately only if every step is supported and enforced, every step account is inside the bucket's sources, no stop reason applies, there is no `use_skill` step (skill steps always wait for approval) and no `send` or `forward` step. **Sending always waits for your OK**: a proposal with a Send or Forward step is held with that reason, shows the exact recipients, subject and text, and only your own approval in Inflow runs it, in every mode (on the Mac, or on the phone after it has shown the outgoing message). A send cannot be undone.
- **Form draft** (`form_draft`, services-connected Gmail only): reads a website contact-form email and prepares one plain-text reply draft with the case's teaching-notes PDF attached, never sending; it runs in Automatic on its own, holds or skips with a named reason, and needs a skill folder with `form-draft.json` (see [scout-mail-actions.md](scout-mail-actions.md#form-draft-step-form_draft)).
- **Step kinds.** Read thread, Match issue, Snooze until, Notify me, Send and Forward work like the other steps; their exact behaviour is in [scout-mail-actions.md](scout-mail-actions.md). A step that cannot run for one source names that source: Read thread, Send and Forward are not available for a Gmail account that is read through an agent instead of a connected mail service.
- Executed steps keep evidence. Reversible steps are undone with `scout_auto_undo`; irreversible ones (unsubscribe) say so.
- **Only after marked as read** (`onlyAfterRead: true` in `scout-buckets.json`; absent or `false` changes nothing and leaves the revision hash as it was): the mailbox steps `archive`, `delete`, `label`, `unsubscribe` and `feed` wait until the whole thread is read at the provider; every other step (for example `notify`) runs at once, in order. Scout never marks mail read. The waiting run is checked by id on every sync and every 15 minutes by the host timer, also with the pane closed. Exact rules in [scout-mail-actions.md](scout-mail-actions.md#only-after-marked-as-read).

## Mail sources and connectors

- One connector provider is active at a time (`<root>/connectors.json`): `composio` (default, bring your own key), `google` (the direct Google sign-in), `imap` (Gmail over IMAP/SMTP with an app password), `apple_mail` (macOS Mail through `osascript`, needs the Automation permission) or `none`.
- Scout talks to all of them through the same Gmail tool-execution interface, so behaviour is provider-agnostic. Failures are errors naming the provider; nothing falls back to another provider.
- While the provider is `apple_mail` on macOS, Scout threads also get `freddai_apple_calendar_list_calendars`, `freddai_apple_calendar_list_events` and `freddai_apple_calendar_create_event`.
- Sync (`scout_sync_now`): every 2 minutes while the pane is mounted, on Run inflow now and on Retry. Incremental read (`in:inbox after:<last sync - 1h>`; first sync `newer_than:7d`), upsert without deleting records, reconcile items archived or deleted outside Scout (at most every 5 minutes per source), deterministic match, then propose or execute. Work that needs a model is flagged `needsAgent` and never runs in the sync. A host thread also checks newsletter buckets every 15 minutes (see [scout-mail-actions.md](scout-mail-actions.md)).

## Models

- **OpenRouter** (key in Keychain `com.freddai.connectors`): classification (decision request per unclaimed email, one option per bucket plus `other`, confidence of at least 0.6 to assign) and Feed summaries (one chat completion). Both send email text and **no tools**. A missing key or model is an error, never a fallback.
- **Agent runs** (Freddai accounts): triage, `use_skill` steps, the note pass, Run now, suggestions and the item, note and bucket chats. Host-started runs are `restricted`, origin `scout_run`, Training policy: `freddai_scout_*` tools work, provider writes are held for the host.

## Storage

Under `<root>/scout-v6/`: `scout-inbox.json`, `scout-buckets.json`, `scout-checks.json`, `scout-sources.json`, `scout-source-prefs.json`, `scout-sync.json`, `scout-mail-preview.json` (host-written, read-only to the UI), `scout-feed.json`, `scout-note-passes.json`, `newsletter-checks.json`, `scout-automation/`, `scout-notes/`, `scout-skills/<bucketId>/<skillName>/SKILL.md`, `scout-workspace/`, `logs/scout-events.log`. Writes are atomic (0600). Legacy `<root>/scout-*.json`, `scout-automation/`, `scout-notes/`, `scout-skills/` and `<root>/scout/` are never read. A version 2 inbox is migrated once at host start (backup under `<root>/backups/`); a failed migration stops the host with a named `storage.*` error. Bucket-private skills are never projected to harnesses.

## Agent launches

A launch needs a project, except Scout launches (`scout: true`), which may omit it and run in the hidden `scout-workspace` project. Any other launch without a project fails with "Missing project". An activation whose project no longer exists keeps running in `scout-workspace` but logs `scout.activation.project_missing` and shows a warning on the bucket.

## MCP tools

`freddai_scout_issue_check`, `_propose`, `_read_mail`, `_run_status`, `_suggest_buckets`, `_write_inbox`, `_write_note`, `_edit_note` (and the Apple Calendar tools above) are listed and callable only on Scout threads (hidden `scout-workspace` project, or legacy `scout_run` / `scout_skill` origin). Other threads do not see them and get "Unknown Freddai tool" if they call one.

## Notifications

Native notifications, with an in-app toast if the engine does not answer within 4 seconds: proposals waiting for approval, an action failed, checking mail or a source failed, an email account needs reconnecting (all on by default), and "Scout handled N emails automatically" (off by default). Nothing fires from the first snapshot, sample data or the browser.

## Import from the standalone Scout app

`scout_import_status` and `scout_import_run` copy the standalone Scout app's data (`com.scout.desktop`, next to Freddai's root) into `scout-v6/`, once, with no force option; see [spec.md](spec.md) for the refusal codes (`scout_not_found`, `already_imported`, `scout_running`, `nothing_to_import`, `validation_failed`, `land_failed`), staging, paused activations, `needs_reconnect` and `unresolved`. The Scout pane offers it as an "Import from the Scout app" card on an empty Scout, and Settings > Scout > Sources keeps it reachable.

## Relation to Email follow-up suggestions

Independent features. Follow-ups keep their own Gmail history poller and held Master Chief proposals; Scout does not feed or consume them.

## Not in Freddai (dropped from the standalone Scout doc)

Projects and project tiles (the inbox file has no projects); an Ollama setting for suggestion runs; a per-source default workspace field; Slack, Zoom, Meet, GitHub or Discord sources (only mail is read); the "9 sources live" counter. The design-only details of the original (animation timings, frame-by-frame inflow animation, the exact header-action table per item type, the data-model table with `runs`, `runSteps` and `inflowChecks` as separate tables) are not contracts here: the real shapes are the types in `packages/app/src/desktop/scout/types.ts` and the files listed under Storage.
