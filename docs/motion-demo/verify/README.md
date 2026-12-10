# Motion verification (browser, mocked Tauri IPC)

## How it was launched
- Vite dev server of the native app (already running): `pnpm -C apps/native dev` -> http://localhost:1420/ (code is the uncommitted working tree).
- Plain browser mode has no threads, so `lib.mjs` injects a mocked `__TAURI_INTERNALS__` (same technique as `packages/app/tests/browser/*.browser.mjs`): 1 project, 4 threads, a fake `launch`/`queue_message`/`stage_attachments`, and a `window.__emit(event, payload)` to fire `tauri://drag-*` events.
- Driver: Playwright from `/opt/homebrew/lib/node_modules/@playwright/cli`, Chromium from `~/Library/Caches/ms-playwright` (headless, 1440x900 or 1920x1000).
- Re-run: `node docs/motion-demo/verify/run.mjs` (all scenarios), then `extra.mjs` (selection bar sampling), `hover.mjs`, `tip.mjs`. `FREDDAI_URL` overrides the URL.
- Not the Tauri binary: the real window/WKWebView, native drops and the real host were not exercised. Frames are headless Chromium.

## Artefacts and verdicts
Each interaction has `<name>.webm` (video) and `<name>-{0ms,150ms,400ms}.png` bursts (0 = trigger resolved; screenshot latency adds ~50-100ms).

| Interaction | Files | Verdict |
|---|---|---|
| Dialog open/close (thread "Delete..." dialog) | dialog.webm, dialog-open-*, dialog-close-* | animates as intended (anim `surface-dialog-in, surface-dialog-fade`; 0ms frame is mid-scale/fade, centred) |
| Sheet open/close (thread sheet) | sheet.webm, sheet-open-*, sheet-close-* | animates as intended (anim `surface-sheet-in`; 0ms frame shows sheet mid-slide) |
| Sidebar selection bar across 3 rows | selection-bar.webm, selection-bar-row2/3-* and `-settled` | animates as intended: bar translateY 50 -> 75 -> 89 -> 86 (row 2), 86 -> 111 -> 123 -> 122 (row 3): slides with a small spring overshoot, no jump. Note: the *-0/150/400ms* PNGs were taken 500ms after the click (helper waited), so they show the settled bar; the sampled numbers and the video are the evidence. Rows only change selection via "Open as page"; a plain row click opens the sheet, whose overlay blocks the sidebar |
| Type + send | send-typed.png, send-*, send.webm | animates as intended: bubble flies from the composer to its transcript slot (0ms in composer, 150ms mid-air, 400ms landed); send button dark/pressed at 0ms; no confetti visible. Backend `queue_message`/`launch` was invoked |
| Thread running -> done | completion-*, completion-late-*, completion.webm | animates as intended in the frames (row shows "done" badge + green dot while the row is not selected; `.thread-row-celebrate` set). Sparkle particles are small and I could not clearly resolve them at screenshot scale: check the video |
| Hover primary button + tooltip | hover-primary-*, hover-tooltip.png, hover.webm, hover-tooltip.webm | primary (send) button: animates as intended (transform none -> translateY(-1px), 90-140ms transitions). Tooltip (sheet Close button): appears ~250ms after hover incl. harness overhead vs 180ms configured: animates as intended |
| File drag-over + drop | drop-*, drop-chip.png, drop.webm | animates as intended: dashed outline + "Drop to attach" pill and composer lift on enter; on drop a ripple and the Report.pdf chip appears (0ms chip at drop point, 150ms/400ms flying/settling) |

## Console
- No `pageerror`s and no React errors in any scenario.
- One `Failed to load resource: 404` on every page load (also happens before any interaction; the URL was not captured, unrelated to the animations).
- Initial mock gap fixed in `lib.mjs`: `updater_state` must return `{state:"idle"}` (otherwise the app throws in `updateBanner`; mock issue, not an app bug).
