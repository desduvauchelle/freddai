# Scout mail actions in Freddai

Contract for how Scout reads and acts on Gmail mail in Freddai. Verified against `crates/core/src/{scout_auto,scout_mail,scout_mail_host,scout_sync,scout_newsletter_poll,scout_unsubscribe_web}.rs`, `crates/core/src/connectors/**` and `packages/app/src/desktop/scout/**`. Product context: [scout-v6-spec.md](scout-v6-spec.md). Summary: [spec.md](spec.md), section "Scout".

## Two paths, one rule: the host writes, the agent does not

- **Reads** are a direct incremental sync by the host (`scout_sync_now`, via the active connector), matched to buckets deterministically (`scout_match`, no model). Baby monitor buckets file a held proposal for approval; Automatic buckets execute when eligible. A model runs only for suggestions, drafts text, note markdown and skills; the sync flags such items `needsAgent` and never runs them.
- **Writes on a connector-served Gmail account** (Composio, direct Google sign-in, IMAP or Apple Mail provider) are performed in-process by the host through the connector's tool execution, never by the agent, so they are enforced, logged and reversible. Tool names starting `services_` mark these host-run steps.
- **Writes on any other directly connected Google account** are performed by a restricted agent run through the `freddai_mail_*` tools, bound to the approved actions' argument hashes.
- A proposal that mixes host-run and agent-run mail steps is refused ("edit the bucket so one mailbox connection runs it").

## Skill and chat threads: what is free and what is held

A `use_skill` step and the Scout chats start agent threads that read untrusted mail text. They are not restricted runs, so the safeguard in `crates/core/src/scout_safeguard.rs` applies instead (see [spec.md](spec.md), "Scout safeguard"):

- **Free:** reading mail, calendar, Drive, CRM and history; `freddai_scout_*` bookkeeping; the `services` server in its read-only form (discovery, and executes whose every slug is a known read); the skill's own files under `scout-v6/scout-skills/`.
- **Held for the owner's OK, shown with the exact arguments:** every outward or state-changing step, including shell, web fetch/search, file edits, `freddai_mail_modify` and drafts (`freddai_mail_draft`; its `list` action is a Read by classification, but the tool stays unlisted in these threads), calendar/Drive/CRM writes, and any change to a connected service. Changes to connected services go through `freddai_service_write {toolkit, slug, account, arguments}`: the owner approves that exact call in the thread's approval card (desktop only), the host executes exactly those arguments once through the connector (`execute_tool`, operations claim keyed by request id; same arguments never run twice), or the agent gets the decline. A slug that is not positively known to be a read is a write.
- **Mail never leaves from these threads by itself:** `freddai_mail_send` (and the old `freddai_gmail_send`) and `services_gmail_send` stay refused (the existing "Sending always waits for your OK" rule, carried out by a bucket's send step in Inflow).
- **Not available:** computer use, browser tools, vault, hand-offs, starting tasks, schedules, triggers, memory writes.
- **Accounts:** Claude, Codex, OpenRouter. Any other account is refused with the account named, as a failed skill step and a warning on the bucket.

## Connector tool execution

`ServiceConnector::execute_tool(toolkit, slug, connected_account_id: Option<&str>, arguments)` (default: `Err("<provider> cannot execute tools")`). `None` picks the first active account of the toolkit; several Gmail accounts are addressed by `connected_account_id`. A provider failure is an `Err` naming the provider and its text; nothing is retried silently. Providers: `composio`, `google`, `imap`, `apple_mail`, `none` (one active at a time, `<root>/connectors.json`); each implements the same `GMAIL_*` slugs, so `scout_mail.rs` is provider-agnostic.

## Host mail operations (`scout_mail.rs`)

Every function takes the account email, resolves its connected account through the active connector, validates that Gmail ids are hex, and returns structured evidence.

| op | What it does | Evidence |
| --- | --- | --- |
| archive | removes `INBOX` from each message (per message; the error names the failing message and how many already changed) | `{message_ids, removed_labels: ["INBOX"]}` |
| restore | adds `INBOX` back | `{message_ids, added_labels: ["INBOX"]}` |
| trash / untrash | `GMAIL_MOVE_TO_TRASH` / `GMAIL_UNTRASH_MESSAGE` per message (recoverable Trash, never a permanent delete) | `{trashed}` |
| label | finds the label id by name (case-insensitive, `GMAIL_LIST_LABELS`), creates a missing label, adds it | label id in the evidence |
| create_draft(thread_id, to, body) | `GMAIL_CREATE_EMAIL_DRAFT` on the thread | `{draft_id, message_id}` |
| delete_draft | deletes that draft | `{draft_id}` |
| unsubscribe(message_id) | fetches the full message; tries the one-click endpoint, then the footer link and header https link (redirects, confirmation links and simple HTML forms, the receiving address in an email field, at most 8 requests per route); if the page cannot confirm, tries the advertised `mailto` address | method used, `http_status`, `message_id`, `irreversible: true` |

JavaScript-only controls, ambiguous preferences and unrecognised confirmations need another supported route or review. A successful `mailto` records a request, not sender confirmation. Unsubscribe uses only https URLs on the web path.

## Step support and Automatic

- `step_support_for(kind, services_gmail)`: on a connector-served account `archive`, `label`, `delete` use `services_gmail_modify`, `draft_reply` uses `services_gmail_draft`, `unsubscribe` uses `services_gmail_unsubscribe`, `send` and `forward` use `services_gmail_send` (Composio, Google sign-in, IMAP and Apple Mail all serve `GMAIL_SEND_EMAIL`, `GMAIL_REPLY_TO_THREAD` and `GMAIL_FORWARD_MESSAGE`), `read_thread` is host-run. On a Gmail account read through an agent (no connector) `send`, `forward` and `read_thread` are unsupported and block Automatic; no agent send tool is ever used.
- `create_task`, `log`, `update_note`, `feed`, `use_skill`, `match_issue`, `snooze` and `notify` are Internal (no provider write) and run by the host (`scout_steps.rs`); `read_thread` is the host's read. `file_ticket`, `add_crm` and `custom` are unsupported and block Automatic.
- Per-step contract (host, in bucket order, evidence stored on the step result):
  - `read_thread`: args `{account, thread_id}`; reads the whole thread through the item's own source connector (same path as `scout_mail_thread`), stores it for this run (`scout-automation/thread-<hash>.json`, removed when the run ends) and returns `{thread_id, messages, subject}`. Later steps of the run use it: `use_skill` hands the skill that thread (no second fetch), `match_issue` uses its subject, `create_task` describes the thread's latest message. No mail change, nothing to undo. A failed read is a failed step with the connector's error; later steps are skipped (except `archive` and `label`, as for every failure), so nothing runs on the single message by accident.
  - `match_issue`: no args. Decides deterministically (no model) whether the email belongs to an open issue of the bucket (`matched-issues.json`): the same Gmail thread first, then the same sender with the same normalised subject (reply and forward prefixes, case and spacing removed); an issue stays open for 30 days after its last email. Otherwise a new issue opens, titled with the email's subject. Evidence `{issue_id, title, matched_by: thread|sender_subject|new, created, count}`; the item gets `issue: {id, title, count}` and a timeline line. A retry on the same item changes nothing. Undo detaches the item (an issue left empty is removed).
  - `snooze`: step parameter `snoozeRule` = `later_today` (in 3 hours, at most 20:00, else tomorrow 09:00), `tomorrow_morning` (09:00), `next_week` (next Monday 09:00) or `at` with `snoozeAt` (epoch ms, must be in the future when the step runs), all in the user's local time, resolved when the step runs. The item becomes `snoozed` with `snoozedUntil` and leaves "Need you". It is a Scout-side snooze only: the email stays in the Gmail inbox. The wake-up is persisted in `scout-automation/snoozes.json`; the host's one-minute Scout timer thread (the newsletter poll thread, which still checks newsletters every 15 minutes) brings due items back as `new` with `resurfacedAt`, `isNew` and a timeline line "Back from snooze", and does nothing, not even create a file, while no snooze exists. An item or time that cannot be handled logs `scout.snooze.wake_failed`. Undo restores the item immediately and cancels the wake-up.
  - `notify`: no args. Appends one record per proposal step to `scout-automation/notify.json` (`{id, bucket_id, bucket_name, item_id, proposal_id, step_id, sender, subject, at}`; the id is a hash of proposal and step, so a replay never duplicates). The desktop UI reads undelivered records with `scout_notify_pending`, shows one Freddai notification (sender and subject; one grouped notification when several arrive together; kind `scoutBucketNotify`, on by default; opening it reveals the item) and acknowledges them with `scout_notify_ack {ids}`, after which they never come back, across restarts either. A notification cannot be undone.
  - `send`: args `{account, mode: "reply", thread_id, message_id, to: [sender], body}`. Replies to the sender of the matched email. The body is the step's own text (`detail`) or, when empty, the body of the nearest preceding `draft_reply` action of the same proposal; nothing else (a caller-supplied different body is refused with its field path, and the recipient must already be in the conversation). A send is only ever planned for connector-served accounts.
  - `forward`: args `{account, mode: "forward", message_id, to: [recipients], body}`. `to` is exactly the `recipients` typed on the step (never read from the email; any other recipient is refused with its field path, and a forward without recipients is not planned); `body` is the step's optional note.
  - **Send and Forward never run unattended.** In Automatic mode a proposal containing either is filed Pending with the held reason "Sending always waits for your OK" (nothing in it runs, not even earlier steps), showing the exact To, text and thread; only the owner's approval in Inflow (`ApprovalOrigin::User`) runs it, from the Mac or from the phone (the phone shows recipients, subject and full text first; "Review & send" then "Approve & send"). The host's automatic approval refuses it, the execution guard blocks any other approval origin (`send_needs_user_approval`), and a manual "run on this email" files it as a held proposal (and is refused on a bucket that is Off). The send runs once through `operations::run_with_scout` with the proposal's stable request id: a retry after a later step failed replays the recorded send instead of sending again; a failed or interrupted earlier attempt is an error that says to check the mailbox. After a send there is no undo (the undo record says so). Scout agent runs (triage, skills, note passes) cannot send either: `freddai_gmail_send` and `services_gmail_send` are held for them.
- Proposal action args: archive, delete `{account, message_ids, thread_id?}`; label `{account, message_ids, label}`; draft_reply `{account, thread_id, to, body}`; unsubscribe `{account, message_id}`; create_task `{title, detail?}`. Invalid args are rejected with the field path.
- Automatic runs a proposal only when: mode is Automatic; enforcement is enforced; no step is unsupported; every enforced step's account is among the bucket's sources; no stop reason; no `use_skill` step; no `send` or `forward` step ("Sending always waits for your OK"); and recipients of a draft are within the conversation. Otherwise it is held with the reason.
- Suggested-bucket step kinds (`freddai_scout_write_inbox` and `freddai_scout_suggest_buckets`, at most 5 suggestions per call): `archive`, `label`, `unsubscribe`, `draft_reply`, `read_thread`, `create_task`, `feed`, `notify`, `log`.

## Execution, failures and undo

- Host-run steps run in order, each inside the idempotent operations envelope with a request id. A failed step is recorded `failed` with its error text. Later steps are `skipped`, **except `archive` and `label`, which still run** so an approved email leaves the inbox (a failed unsubscribe does not hold the archive). The proposal ends `executed`, `partial` or `failed`; nothing is silent.
- Item write-back: after success the item becomes `handled` with `autoRun {text: "<bucket> · <step labels>", confidence: 1, undoable}` and one timeline line per step (for example "Archived by <bucket>", "Unsubscribed (<method>)"); a `create_task` step turns it into a focus task (`type: "todo"`, status stays `new`). On failure the item becomes `needs_review` with a timeline line carrying the error. If the write-back itself fails, the host logs `scout_auto.item_writeback_failed` and the response carries `item_error`; the proposal state stays correct.
- Undo ledger: `scout-automation/undo.json`, one entry per executed proposal with per-step undo records: archive `restore_inbox`; delete `untrash`; label `remove_label`; draft `delete_draft`; note `restore_note`; match_issue `detach_issue`; snooze `unsnooze`; feed post (reversible, no mailbox change); unsubscribe, send and forward are not reversible and say so ("Unsubscribe can't be undone", "A sent email can't be undone"). `scout_auto_undo {proposal_id}` reverses the reversible steps, marks the proposal `undone`, patches the item back to `new` with a timeline line "Restored to inbox by you", and dismisses the issue ("Undone by you") so the next triage does not repeat the action. A failing undo step returns an error naming it and leaves `undone_at` unset; retrying is safe.
- Agent-run (non-connector) proposals are executed by a restricted thread; the host's operations policy only lets it run the approved actions' tools and hashes.

## Newsletter polling

A host thread checks every 15 minutes, starting at host launch and independent of the pane, for enabled, unpaused Automatic enforced buckets with trigger `new_message` whose enabled steps are exactly unsubscribe then archive. For each source in the bucket's accounts it searches the inbox (`in:inbox {category:promotions unsubscribe newsletter digest}`, up to 100), and when the candidate set (a fingerprint of the revision and message ids) changed, or after a day, launches one restricted Scout run that files proposals through `freddai_scout_issue_check` and `freddai_scout_propose`. One run at a time per bucket and source; checks are stored in `newsletter-checks.json`. Errors go to stderr with the poll's name.

## Starter buckets

Created as templates (disabled, no sources until you enable them): Newsletters (NL: unsubscribe, archive), Cold pitches (CP: draft a "not interested" reply, archive), Alerts to tasks (AT: from `@github.com`, create task).

## Mail pane commands

`scout_mail_thread`, `scout_mail_attachment`, `scout_mail_send`, `scout_mail_draft`, `scout_mail_archive` and `scout_list_archived` (read-only archive search) read and act on a thread from the Scout pane. Sends and drafts go through the same idempotent operations envelope keyed by `request_id`. These are desktop commands; they are not in the phone companion's operation list.

## UI

Inflow shows each proposal's action chain, Approve, Ignore, Not now, Approve all N per bucket, and Switch to Automatic when the host allows. Executed proposals show Done and Undo; failed ones show the step error. Undo is available wherever an executed proposal is visible (Handled rows, `autoRun` lines, the item thread header). Tasks render at the top of their workspace tile with a checkbox. Suggested buckets appear as cards (Create bucket starts it in Baby monitor; Not now dismisses).

## Dropped from the standalone Scout doc (not true in Freddai)

- "Failure holds subsequent archive": false; archive and label run after a failed step.
- "No `GMAIL_BATCH_MODIFY_MESSAGES` path": still true, there is no batch path; archive and label modify per message.
- Project tiles and project-scoped task placement: Freddai's inbox has workspaces only.
- The "no back arrow, no Training Mode, no Handled for you" description of the embedded Overview: the Freddai Overview has its own layout described in scout-v6-spec.md.

## Bucket scope: which inbox a bucket's rules apply to
- A bucket's rules apply only to mail from the inboxes in its `sourceIds`. `scout_match::bucket_covers_source` is the one predicate behind ownership (matcher, classifier candidates, `alsoFits`), release and every acting path (propose, run item, execute guard, note pass, backfill, activate, newsletter poll). Buckets on different inboxes never interfere.
- No inbox chosen (empty or missing `sourceIds`) matches nothing: the bucket owns no mail and cannot run (`scout.match.bucket_unbound` is logged each sync while it is switched on). Mail with no `sourceId` is covered by no bucket.
- One owner per email: the matching bucket with the lowest `priority` (missing = 0), then file order. Other matching buckets are listed in `alsoFits` for information; only the owner's steps are proposed or run.
- An open email owned by a bucket that does not cover its source is released to unsorted on the next sync (`scout.match.released_out_of_scope`, one event with the count).
- Rules apply to mail already in Scout on the next sync: every sync claims open emails (new, to_check, needs_review, waiting, snoozed) that have no valid owner with the same deterministic function that owns new mail (`scout_sync::claim_item`), under the inbox lock, setting only `ownerBucketId` and `alsoFits`; handled, done, ignored and validly owned mail is untouched. It runs before the classifier (claimed mail is not sent to the model) and before the backfill (which then files Baby monitor proposals for it; an Automatic bucket's backlog is still held for approval). Logged as `scout.sync.rematched_existing` (counts per bucket id) and counted in the sync's `matched` / `rematched`.
- A bucket with no rules matches only through the Scout model (Settings > Scout > Scout model). While none is set, the bucket shows a warning with a Scout model button and each sync logs `scout.sync.classifier_off_with_rule_less_buckets`.

## Buckets with several inboxes, and labels
- A bucket applies to every inbox in its `sourceIds`. A manual run, a sync proposal and the exec guard take the account from the mail's own source; a proposal whose action names another account of the same bucket is refused. `assess` reports unsupported steps per inbox and names it.
- Activation snapshots the inbox accounts (`source_accounts`). An inbox added later is not covered by Automatic: its mail is held for approval, the bucket row gets `accounts_added_since_activation` and a warning, and the newsletter poll logs `scout.newsletter_poll.source_not_covered`. Switching the mode off and on covers it.
- Labels: no bucket gets a `label` step by default. `scout_mail::label` (which creates a missing Gmail label) is reachable only through a `label` step of the bucket, via `build_actions`; sync, classification and activation never call it.
