# Desk wireframes: audit of the revision

Verified with Playwright (Chromium, local static server) against the files in this folder. Mac at 1440x900, iPhone at 390x844, iPad at 1440x900.

## (a) Hotspot path: click only the in-wireframe hotspot buttons from state 1 to the last state

Each click must advance the state counter by exactly one.

| Scenario | Mac | iPhone | iPad |
|---|---|---|---|
| S1 Idle chat (3 states) | ✓ 2 clicks | ✓ 2 clicks | ✓ 2 clicks |
| S2 Meeting follow-up (4 states) | ✓ 3 clicks | ✓ 3 clicks | ✓ 3 clicks |
| S3 Inspect / edit / undo (8 states) | ✓ 7 clicks | ✓ 7 clicks | ✓ 7 clicks |
| S4 Permission rules (6 states) | ✓ 5 clicks | ✓ 5 clicks | ✓ 5 clicks |
| S5 Personal vs project (6 states) | ✓ 5 clicks | ✓ 5 clicks | ✓ 5 clicks |

Next/Back are kept but were not used in this walk. The iPhone "⋯ menu → Desk" route also works (checked on S1 state 1).

## (b) Feature checklist

| # | Change | Where shown | Verified |
|---|---|---|---|
| 1 | Desk opens on Done today; tabs Done today · Decisions · Rules; Decisions count only when > 0; empty Decisions text; items with badge, time, who, "Went with X · change" | placements B (all devices); S1 states 2-3; S3 state 1; S4 state 1 and 5; S5 states 1, 4, 6; S2 state 4 (after approval). Exception: S2 state 3 (Review in Desk opens Decisions) | ✓ |
| 2 | Neutral Desk entry, no "Needs you" capsule | Mac titlebar "Desk ⌘J" (no count, neutral dot only in S2 s2-3, S4 s2/4-6, S5 s3); iPhone home-bar Desk button + thread ⋯ menu (S1 phone); iPad top-bar Desk button; placements B text/pros/cons; index.html recommendation + "When Freddy asks" line | ✓ |
| 3 | Unread is not attention | Mac sidebar select "Needs attention" with options incl. "Unread", unread threads with dots (all Mac frames); iPhone Overview and iPad grid dots; no count anywhere on Desk buttons or tabs includes unread or Done-today items | ✓ |
| 4 | One Desk header | Sheet bar (Mac, iPad) or page-sheet title (iPhone) is the only "Desk" title; chips and subtitle below; the old inner heading is gone | ✓ |
| 5 | Scenarios S1-S5 under the new rule | S1 (3 states), S2 (4), S3 (8), S4 (6), S5 (6); S2 card has exactly "Yes, do both" / "Review in Desk" / "Not now" and collapses to one quiet line; S3 sent-email Undo disabled with reason, red 403 row with Retry that stays red; S4 matrix + held approval + "Filed note under LiveCase … Went with sender's company · change"; S5 chips, ask-once, Recursive pre-filter | ✓ |
| 6 | Every state reachable by hotspot | see table (a) | ✓ |

## (c) Check results

- Console errors across index, placements A/B/C and 162 scenario states (5 scenarios × 3 devices × all states) at 390 and 1440 wide: **0**.
- Horizontal overflow at 390 px (documentElement.scrollWidth <= 390): index, placements A/B/C and every scenario state on every device: **none**.
- "Needs you" (case-sensitive, full rendered HTML): **0 hits** on all pages and states. The required empty-state sentence "Nothing needs you." is lowercase and still present in the Decisions tab.
- Desk title count: exactly **1** per open drawer in every scenario state on all devices (placement B has three drawers, one per device, one title each); the old inner heading element is absent.
- First open state is Done today in S1, S3, S4, S5, placements A/B/C; S2 opens on Decisions only via "Review in Desk" (intended exception). Other non-default tabs are explicit tab demos (S1 state 3 empty Decisions, S4 state 2 Rules, S4 state 6 Decisions).
