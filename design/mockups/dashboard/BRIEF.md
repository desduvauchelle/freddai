# Shared brief: Freddai dashboard redesign mockups (v2)

You are building ONE throwaway HTML mockup: a redesign direction for the Freddai app's real dashboard.
Freddai is a desktop + iPhone app where the user (Denis) talks to an AI called **Master Chief**, who delegates work to
agent threads inside projects. The dashboard's centrepiece is the **virtual office** ("Campus"): an isometric toy town on a
canvas, one open building per project with desks, a navy HQ where Master Chief sits, a clock shrine for schedules, lawns
where idle agents hang out. Characters sit at desks when working, stand at the door with an orange "!" when they need
Denis, and walk to HQ carrying a document when done.

**A previous round of mockups was rejected because they did not look like the real dashboard.** So:
- FIRST look at the real app: `/Users/denisduvauchelle/Documents/code/freddai/output/showandtell-2026-12-09/home-raw.png`
  (desktop) and `ios-dashboard.png` (iPhone), and the baseline replica
  `/Users/denisduvauchelle/Documents/code/freddai/output/dashboard-mockups/v2/00-current.src.html` (+ `shots/00-current-390.png`,
  `shots/00-current-1280.png`). Your mockup must feel like the same app, redesigned: same neutral grey/white chrome, same
  dormouse avatar, same office, same wording ("Master Chief", "Needs you", "Open thread", "Pages", "Projects", "Recent").
- The REAL office renderer is in the kit. You MUST use it (never draw a fake office). Read `v2/kit/README.md` and
  `v2/kit/campus-entry.ts` for the API, and copy patterns from `00-current.src.html`.

## How Denis uses the app (design for this)
1. Master Chief is the centre. "I talk to him and then he passes on the order to the correct project and I see that thread
   being created down there, and an animation, a virtual workspace happening. That's the main flow." Often by voice, often
   on iPhone. He wants to SEE the work spin up in the office.
2. Going into a project or talking to a project agent directly is rare now: reachable, not prominent.
3. Pages (self-contained HTML documents agents make for him: "Snapshot", "Weekly digest"…, scoped global / workspace /
   project) are growing and need a real home on the dashboard.
4. He is overwhelmed by notifications, requests and suggestions. Calm and scannable beats dense. No wide tables, no
   sideways scrolling on phone.
5. **The dashboard is the permanent home and never gets replaced.** Threads, Pages and project deep-dives slide in OVER it
   (right-hand panel on desktop, bottom sheet on phone) and close back to the exact same dashboard state: Escape on
   desktop, close button / tap on the dimmed backdrop on phone. The office keeps animating behind the panel.

## Rules
- Work only in `/Users/denisduvauchelle/Documents/code/freddai/output/dashboard-mockups/v2/`. Create only your own files:
  `<NN-name>.src.html` (source with kit markers), `<NN-name>.html` (built, self-contained, via
  `node kit/build.mjs <NN-name>.src.html <NN-name>.html` run from `v2/`), and screenshots `shots/<NN-name>-*.png`.
  Do NOT edit kit files or any other file in the repo (four other agents are building sibling mockups in the same folder
  right now). If you hit a kit bug, work around it in your own file and report it. No git commands that change state, no
  worktrees, no commits.
- Built file: fully self-contained (inline CSS/JS, no network, no external fonts/images, no localStorage/cookies: it runs
  in `<iframe sandbox="allow-scripts">` with CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
  img-src data: blob:`, where touching localStorage throws). Keep it under 300 KB.
- Use `kit/tokens.css` variables for all chrome colours. Provide a small, unobtrusive settings control (e.g. a "⋯" or
  palette button in a corner) with: Light / Dark toggle (`data-theme="dark"` on `<html>`), and two light tints
  (`data-tint="parchment"`, `data-tint="mist"`). The office scene itself keeps its daylight colours in both themes (as in
  the real app); make sure the card around it looks right in dark.
- Responsive: iPhone first (390px wide, one column, `document.documentElement.scrollWidth <= innerWidth` always), and a
  real desktop layout at 1280px+. Touch targets ≥ 40px on phone. Use `orientation:'portrait'` for the office on phone when
  its box is taller than wide, landscape otherwise; call `campus.resize()` on window resize and whenever its box changes.
- It must FEEL like the app, not like a documentation page: no big explanatory header. Put the "idea / best at / gives up"
  note (2 to 3 short lines) behind a small "About this direction" pill that opens a popover, plus an "All directions" link
  (`<a href="freddai://page/page_57c857ed8ccf">`) in the same popover.
- Sample data: start from `window.FREDDAI_SAMPLE` (fictional projects/threads/pages). No real email or CRM content.

## The key moment (animated, replayable)
A visible "Replay" button (small, in a corner; also auto-plays once ~1s after load). Sequence, about 12 to 16 seconds:
1. Denis's request appears going to Master Chief (voice-style: e.g. a "Listening…" state then the transcribed text
   "Ask the Relay team to add a health check to the push queue").
2. Master Chief acknowledges and delegates: a NEW thread is added to a project via `campus.setThreads([...])` with state
   `'starting'` then `'working'`: the new character must be visibly created in the real office (call
   `campus.focusProject(projectId)` and/or position a DOM callout using `campus.getAnchor('thread'|'project', id)` so the
   eye is led to it; re-read the anchor every frame or on an interval while it is shown, characters move).
3. After a few seconds of working, the thread flips to `'needs-you'` (character walks to the door, orange "!" appears),
   and your direction's Needs-you UI shows the card with buttons **Done**, **Drop**, **Open thread**.
4. Pressing **Done** on that card sets the thread to `'done'` (character walks to HQ with the document, ~15 s, do not
   wait for it), removes the card and updates every count on the page. All counts/pills/dots in your DOM must be derived
   from one threads array so they always agree with the office.
Replay resets to the initial state and runs again, leaving exactly one copy of the new thread. Under
`prefers-reduced-motion: reduce`, skip the choreography and show the end state of step 3 immediately.

## Sliding panels (must work)
At least: tap a thread (in your UI, or a character in the office via `onOpenThread`) → thread panel with a short fake
conversation and a composer; tap a page → page panel showing a plausible mini page (e.g. "Snapshot": 3 stat tiles and a
short list); tap a project (building via `onSelectProject`, or your project list) → project panel with its threads, its
pages and "Give an order" (mic + text). Panels slide in over the dashboard (right panel ~min(520px, 92vw) on desktop,
bottom sheet ~88vh on phone), dim the dashboard slightly, close on Escape / close button / backdrop, and the dashboard's
scroll position and state are unchanged afterwards.

## Self-check before reporting (use Playwright or headless Chrome over file://; start no long-lived servers)
At 390x844 and 1280x800, in light and dark:
- screenshots: `shots/<NN-name>-390-light.png`, `-390-dark.png`, `-1280-light.png`, `-1280-dark.png`, `-390-mid.png`
  (mid-animation, new thread visible in the office), `-390-needs.png` (end of step 3), `-390-panel.png`, `-1280-panel.png`.
  LOOK at every one of them yourself and fix what looks wrong (overlaps, clipped text, office too small to read, empty
  gaps, low contrast in dark). On phone the office must stay large enough that characters and project signs are readable.
- no horizontal scroll at load, mid-animation, end, and with each panel open;
- no console/page errors; runs to the end state inside `<iframe sandbox="allow-scripts" srcdoc>` with the CSP above;
- theme toggle and both tints change the background; Replay leaves exactly one new thread; Done updates counts and the
  office (thread state becomes done); Escape and close button close each panel; reduced motion reaches the end state.

## Report back (short; no file dumps, no tables)
Path and size of the built file; one line on how each of these is handled: where Master Chief lives, how the new thread
appears in the office, where Needs-you sits, how Pages are reached, where projects hide, how panels slide in; check
results with real output; which screenshots you actually looked at; anything not verified or not built.
