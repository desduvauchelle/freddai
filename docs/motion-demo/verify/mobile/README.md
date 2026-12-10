# Companion web layer motion verification (390x844, touch, headless Chromium)

Re-run (Vite dev server on :1420 must be up; nothing is started or killed by the script):
`node docs/motion-demo/verify/mobile/run.mjs` (override with `FREDDAI_URL`, `PLAYWRIGHT_MODULE`). Raw numbers land in `verify.json`.
Fixture: `packages/app/tests/fixtures/mobile-motion.html` (stock `createFixtureClient`, exposes `window.__client` so the driver can flip a status). Not the native shell, not WKWebView, no real host.

| Scenario | Files | Verdict |
|---|---|---|
| Typed send | send.webm, send-typed/0ms/60ms/150ms/400ms.png | OK: the pending bubble gets a WAAPI flight (1 animation on the new user row), 0 confetti canvases created. The fixture acks instantly so screenshots (50-100ms late) show the bubble already landed; the video is the evidence. |
| Screens threads -> conversation -> back | screens.webm, screens-*.png | OK: forward sets `data-nav=forward` + `companion-screen-fwd-a` (rise 12px); back sets `back` + `companion-screen-back-b` (slide from -16px); a/b alternate so repeats restart without remounting. |
| Sheet open, short drag, long drag | sheet.webm, sheet-open/dragging/exiting-90ms/closed.png | OK: sheet top 84 -> 134 at 50px drag and 244 at 160px (follows the finger); 50px release springs back to 84 and stays open; 160px release sets `data-sheet-exiting`, slides down from the finger position, scrim fades, then closes. |
| Running -> done row ping | ping.webm, ping-sweep-150ms/550ms.png | OK: `companion-row-celebrate` + "done" badge appear after the next poll, both gone after ~2.5s (class and badge count 0). |
| Reduced motion | reduced.webm, verify.json | OK: screen animation is the 100ms fade (no transform keyframes), sweep `::after` is `display:none`. |

Notes: the one 404 in the send scenario is a stray resource (not an app error from this change). Not covered: real native shell, iOS WKWebView touch feel, voice-confetti (needs native dictation), banner/error enter-exit (no failing fixture client), `DashboardMic` pop.
