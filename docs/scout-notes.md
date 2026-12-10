# Scout notes: the "Keep a note updated" step in Freddai

Contract shared by the host (`crates/core/src/{scout_notes,scout_auto}.rs`) and the UI (`packages/app/src/desktop/scout/{notes,rules,overview}/**`). Verified against the code. Product context: [scout-v6-spec.md](scout-v6-spec.md). Desktop-first: the phone companion reads notes and marks them read (`scout_notes_list`, `scout_notes_get`, `scout_notes_mark_read`); restore, thread binding and passes stay on the Mac.

## Why

Recurring mail such as school digests carries a little that matters and a lot that does not. Instead of reading every digest, add a step to the bucket, "Keep a note updated", with instructions written like a skill prompt. Each time an item matches, an agent proposes the note's new content; the host writes it reversibly and the bucket's later steps (archive, ...) run as usual.

## Data

- Step kind `update_note`, label "Keep a note updated", class Internal (host-run, reversible), allowed in Automatic. Fields: `detail` = the instructions (required); `noteTitle?` (default: the bucket name); `noteWorkspaceId?` (default: the matched item's workspace). Freddai has no projects, so the standalone doc's `noteProjectId` does not exist.
- Note file: `<root>/scout-v6/scout-notes/<noteId>.json`, `noteId` = `note-<bucketId>-<stepId>` (one note per step), written atomically, mode 0600:
  `{id, title, bucketId, stepId, workspaceId, markdown, updatedAt, updatedBy, readAt?, threadId?, history: [{at, markdown, proposalId}]}`.
  `history` keeps the last 10 versions (newest first). Limits: `markdown` at most 20000 characters; `note_summary` at most 200.
- Proposal action args for an `update_note` step (from `freddai_scout_propose`): `{"note_markdown": "<full new note>", "note_summary": "<what changed>", "note_unchanged": false}` or `{"note_unchanged": true, "note_summary": "..."}`. `note_markdown` is required unless `note_unchanged`. Errors carry the field path.

## Host behaviour

- Execution: `note_unchanged` records the step as executed with `{note, changed: false}`; otherwise the host pushes the previous version to `history`, writes the new markdown and records `{note, changed: true, summary, ...}`. `update_note` runs first within a proposal, then mail steps in bucket order. Undo restores the previous version (`restore_note`); an unchanged note adds no undo entry.
- Baby monitor: the host files or refreshes ONE pending `update_note` proposal per note (same id), and the note is not written until approved. Automatic writes immediately.
- Timeline line on the item: `Note "<title>" updated` or `Note unchanged`.
- Host commands (the phone may call only `scout_notes_list`, `scout_notes_get` and `scout_notes_mark_read`; the rest are desktop-only): `scout_notes_list`, `scout_notes_get` (with history), `scout_notes_restore {id, at}` (user-driven; the replaced version goes to history), `scout_notes_mark_read {id}`, `scout_notes_set_thread {id, threadId}`, `scout_notes_passes {bucket_id?, thread?}`, `scout_notes_run_pass`. `scout_auto_state` buckets carry `notes` (step id, note id, title, workspace id, markdown, updated_at) for activated buckets so the triage prompt can include the current note.

## The note pass (Run now and automatic)

- Run now on a bucket with an enabled `update_note` step first runs ONE agent pass per note step over all emails of the click, then the per-email mail steps. Launch: a restricted Scout run (`scout_run` origin, Training policy) through `scout_notes_run_pass {bucket_id, prompt, account?, request_id?}`. The run is started in the hidden `scout-workspace` project; the agent account is the bucket's activation account, else the project default. A paused bucket refuses with a named error.
- The prompt holds the step instructions, the current note, and per email sender, subject, date and body (the item's thread, else the mail thread read, else the preview; a failed fetch is a warning).
- Write: MCP tool `freddai_scout_write_note {bucket_id, step_id, markdown | unchanged, summary?, item_ids?}` (validated like `update_note` args; history kept; `updatedBy` = `note-pass-<thread>`). Each pass is logged in `<root>/scout-v6/scout-note-passes.json` (last 200 entries) with `restore_at`; undo is `scout_notes_restore {id, at: restore_at}` from the note panel. A pass that ends without a logged write, or takes 15 minutes without one, is an error shown in the panel ("Note ... was NOT updated: <reason>. The mail steps still ran."); the mail steps still run. In Baby monitor the pass only files the pending proposal.
- Automatic pass after a sync: when a sync brings in mail landing in a bucket with an enabled `update_note` step (bucket enabled, not suggested, activated in Baby monitor or Automatic, not paused), the same pass runs without a click (desktop host only; not sample data). Targets are emails owned by the bucket not yet covered by a logged pass of that bucket and step; at most 25 per pass (the 25 most recent); one round at a time; a bucket locked by a manual Run now is skipped until the next sync. A failure logs `scout-auto-note.failed` and shows a toast `Note "<title>" was not updated`; the same items are not retried in that app session.

## Unread state and the Overview

- A note is unread when `updatedAt > (readAt ?? 0)`. An agent write that changes the markdown bumps `updatedAt` and leaves `readAt`; an unchanged pass never touches the file. `scout_notes_mark_read` sets `readAt = max(readAt, updatedAt)`. A user restore sets `readAt` to the new `updatedAt`; undo restores do not. The app marks a note read when its panel opens and when the open note reloads newer; on failure it rolls back, logs `scout-notes.mark_read_failed` and shows an error.
- Each note is a row in its workspace's Notes tile (icon, title, "updated ... ago", a dot while unread; unread first, then newest). A note whose workspace is missing uses its bucket's workspace, else sits in a "No workspace" tile shown only when such notes exist.
- Clicking a row opens a split panel: the note (rendered markdown, history with Restore) on the left, a chat on the right. The first message launches an agent thread whose prompt carries the note id, title, current markdown and the instruction to call `freddai_scout_edit_note`; later messages are queued on that thread. The thread id is saved with `scout_notes_set_thread` so the chat survives a restart; if that call fails the pane shows "Couldn't link this chat to the notepad: ..." and logs `scout.note.set_thread_failed`.

## MCP tools

`freddai_scout_write_note` and `freddai_scout_edit_note {note_id, markdown, summary?}` are Scout-thread-only like every `freddai_scout_*` tool (listed and callable only on threads in the hidden `scout-workspace` project or with legacy `scout_run` / `scout_skill` origin). `edit_note` replaces the whole body through `scout_notes::update` (history kept, `updatedBy` = `chat`, `threadId` preserved); an empty `markdown` clears the note; an unknown `note_id` is a tool error.

## Triage prompt and UI

- For each activated bucket with an `update_note` step the triage prompt includes the instructions, the note title and current markdown (or "(empty)"), and the rule: propose `note_markdown` as the FULL new note (merge, keep entries as `- YYYY-MM-DD · <fact> (from "<subject>")`, apply the instructions including what to drop), or `note_unchanged: true` with a one-line reason.
- Bucket editor: "Keep a note updated" in the Add step row, with Instructions, Note title and a workspace select (optional). Inflow and proposal rows label the step "Update note" and show the `note_summary`. Undo on the proposal restores the note.
- Not in scope: editing the note by hand in the panel (read-only), sharing notes across buckets, notes for non-email items.

## Dropped from the standalone Scout doc (not true in Freddai)

- Note path `<root>/scout-notes/` (it is `<root>/scout-v6/scout-notes/`); `noteProjectId`, "project" fallbacks and the note-pass "first non-Commander project" (Freddai has workspaces, and the pass runs in `scout-workspace`).
- "A notepad chat edit works from any chat thread": `freddai_scout_edit_note` is listed only on Scout threads.
- The phone's Scout Overview shows notes read-only from the paired Mac (list, open, mark read); editing, restore and note chat stay on the Mac.
