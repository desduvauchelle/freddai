# Freddy Desk: audit and recommendation (2026-12-20)

This is investigation only. Nothing in the app was changed, no live data was touched and nothing was sent. The wireframes are in this folder (`index.html`, `placements.html`, `scenarios.html`).

## What exists today

| Domain | Where it lives | Owner (code) | Where it shows today | Undo |
|---|---|---|---|---|
| Notes / memory | Master Chief `notes/*.md` + `memory.json`; Scout notepads `scout-v6/scout-notes/`; CRM note activities | `commander.rs`, `scout_notes.rs`, `crm.rs` | Chief Tools → Notes and Memory; Scout Overview Notes tile; Settings → Contacts | Scout notes only (restore a version) |
| To-dos | Chief `todos.json`; Scout `todo` items in `scout-inbox.json`; CRM `task` activities | `commander.rs:53`, `scout_auto.rs` (`create_task`), `crm.rs` | Chief "To-dos" tab; Scout Overview; contact sheet | Scout tasks only |
| CRM | **Local** `<root>/crm/contacts.json` + `activities.json`; no deals | `crm.rs`, `mcp_crm.rs` | Settings → Contacts (desktop only) | None |
| Calendar | Google / Apple Calendar, proxied, no local copy | `google/calendar.rs`, `apple_calendar/` | No calendar view; only chat tool output and contact history | None |
| Files | Project folders, Drive (proxied), boards' own data | `google/drive.rs`, `attachments.rs`, `boards.rs` | Threads, boards | None |

There is no Lucy or Pipedrive sync in `crm.rs`. Lucy (LiveCase, Recursive) and Pipedrive are reached only as separate MCP connectors.

### What Freddy can already do in the background

- **Schedules** (cron) and **board refresh runs**.
- **Google triggers**: mail received, calendar changed, Drive changed. They are polled every 120 seconds, and the follow-up classifier only files held proposals.
- **Scout buckets** with Off, Baby monitor and Automatic modes. Steps include `update_note`, `create_task`, `draft_reply`, `notify` and `send`, with Undo.
- **Master Chief** heartbeats, report-back checks, day summaries, and held proposals answered in chat, logged in `actions.log`.
- **Safeguards**: the operations envelope gives idempotent `request_id` writes and a run policy. The Scout safeguard holds CRM, calendar, Drive and mail writes on threads that have read email.

## What's missing

1. **No meeting-end trigger and no transcript intake.** "Calendar changed" is the closest trigger, and Zoom is only an external connector.
2. **Tasks live in three stores and notes in four**, with no links between them. Scout note and task tools are only available on Scout threads, and Chief to-dos only on Chief threads.
3. **No action ledger across tools.** `actions.log` covers Chief only and the Scout feed covers Scout only. CRM, calendar and Drive writes from ordinary threads are only logged.
4. **Undo exists only inside Scout.** CRM, calendar, Chief to-dos and Lucy writes have none.
5. **Deadlines, decisions and exceptions are scattered**: the Chief Waiting tab, Scout Inflow, and per-thread, per-board and per-bucket banners. There is no single list.
6. **Approval rules are per surface** (Commander, Scout safeguard), not per data source and action. Ordinary threads run calendar writes that invite attendees without asking.
7. **Scope**: memory has an optional project. CRM, calendar and files are global. Scout uses workspaces, not projects.

## How to avoid duplicate data

**Rule: Desk keeps references and a ledger, never records.**

| Entity | Source of truth | Freddai keeps |
|---|---|---|
| LiveCase / Recursive contacts, deals, tasks, notes | **Lucy** | external id + link in the ledger; never a `crm/contacts.json` copy |
| Other business CRM (Pipedrive accounts) | Pipedrive | id + link |
| Personal contacts, to-dos, notes | Freddai local (`crm.rs` for contacts, Chief `todos.json` and notes) | the record |
| Events | Google / Apple Calendar | event id + link |
| Mail drafts and sends | Gmail / Apple Mail | draft / message id |
| Documents | Drive / project folder | file id or path |

**Consequences:**
- Before creating a contact, look it up in Lucy for that business. If it's found, link it; never copy it.
- The local CRM is limited to the Personal scope.
- Scout `create_task` should write to the scoped store (Lucy for a business inbox, Chief to-dos for personal) instead of only to `scout-inbox.json`.
- Every ledger entry stores `{source, externalId, before, after, requestId, undoable}`, which is what makes inspect, undo and redo possible without a second copy.

## Placement options

| | A · Master Chief Tools tab | **B · On-demand Desk drawer** | C · Dashboard view |
|---|---|---|---|
| Mac | Tools → "Desk" | Neutral titlebar "Desk ⌘J" button (no count), opening a right sheet (ThreadSheet) | 4th segment: "By project / Overview / Scout / Desk" |
| iPhone | Master Chief → Tools → Desk | Neutral Desk button in the home bar and a Desk item in a thread's ⋯ menu open a page sheet | 3rd home segment |
| iPad | as iPhone | Right sheet over the dashboard or thread | as iPhone |
| Reach from a project thread | No (Chief only) | Yes, pre-filtered to the project | Leaves the thread |
| New nav pattern | None | None (reuses sheets and the capsule) | New segment |
| Main cost | Buried 2–3 levels deep; mixes config with daily work | One more neutral button; sheet-over-sheet on iPhone | Crowds a dense dashboard; leaves the conversation |

## Recommendation

**Go with B, entered through a neutral Desk button.**
- **Entry:** Mac titlebar "Desk ⌘J" with no count (at most a small neutral dot when a genuine Decision exists). iPhone: a Desk button in the home bar next to Master Chief | Overview, plus a Desk item in a thread's ⋯ menu. iPad: the same button in the top bar. There is no "Needs you" capsule; unread finished threads keep their dot and sit under their own "Unread" filter, not under "Needs attention".
- **Desk opens on Done today** (tabs: Done today · Decisions · Rules). Each item shows source badge, time, "by Freddy (background)" or "by you", and a quiet "Went with X · change" where Freddy chose a default. The one exception: "Review in Desk" on a decision card opens Decisions for that bundle. An empty Decisions tab is the normal state.
- **When Freddy asks** (and only then): (1) the next step is outward and irreversible (send, publish, pay, delete, invite, production) with no standing rule; (2) only you can physically do it (sign-in, device, hardware, commercial commitment); (3) a real taste or strategy choice with no defensible default. Otherwise Freddy decides, finishes and reports ("went with X; say if you want Y"). Failures are always loud.
- **Chat** gets a single card per bundle, only for the above.
- **Rules** are a per-source × per-action matrix: Auto, Ask or Never. Reads, new notes and new tasks are Auto with undo. Changing existing business records is Ask. Invite, send and share are always Ask. Delete is Never.
- **Scope** chips are All · Personal · LiveCase · Recursive. Opening Desk from a project thread pre-filters it. An ambiguous item asks once, and the answer becomes a rule.

### Tradeoffs accepted

- One more button in the titlebar, home bar and iPad top bar.
- Desk is not glanceable while closed, by design: no counts, only a neutral dot when a Decision exists.
- Undo depends on each source's API. Lucy and Calendar edits can be reverted by writing the "before" value back. Sent mail can't be undone, so sending always stays Ask.

## Build order (if approved)

1. A cross-tool ledger in core, extending the operations envelope with before/after and undo.
2. Scope plus source routing, with Lucy writes for business scopes.
3. The Desk sheet UI on Mac, then iPhone and iPad.
4. A meeting-end trigger: calendar event end plus transcript fetch.
5. The rules matrix, replacing per-surface holds.
