# Scene builder brief (shared by all builders)

Project: /Users/denisduvauchelle/Documents/code/freddai/videos/freddai-promo (a HyperFrames video: HTML + GSAP rendered frame by frame). Other builders are working on OTHER scene files in this project at the same time.

## Rules of engagement
- You write ONLY the scene files assigned to you in `compositions/`. Never edit index.html, SPEC.md, another scene file, or anything outside this project. Never touch the website source (read-only). No git commands that change state.
- Read first, in this order: `SPEC.md` in the project (look, motion, anatomy, your shots, banned list), then
  `/Users/denisduvauchelle/Library/Application Support/com.freddai.desktop/accounts/3a4b59cc-e436-47e3-8bde-40b27e83ea58/skills/hyperframes/references/format.md` (composition contract) and `.../references/motion.md` (same folder). Then the website source named in SPEC.md for your scenes (port markup, labels and sample data verbatim; restyle at video scale with absolute px, no cqw/vw units).
- Each scene file already exists as a stub: keep its structure (`<template>`, `<style>`, root `<div id="root" data-composition-id="sNN" data-width="1920" data-height="1080">`, a `<script>` that registers `window.__timelines["sNN"]`), replace the stub content.

## Contract (violations break the render)
- Everything inside `<template>`. Style the scene root as `#root{position:absolute;inset:0}`. Prefix every other id and class with the scene id (`s03-card`), since all scenes share one page.
- The full-bleed stage/background is its own child element (`class="clip" data-start="0" data-duration="<scene duration>"`), not a background on `#root`.
- Timed elements: `class="clip"`, `data-start`, `data-duration` (seconds, scene-local), written in the HTML (not created by script), each with an id. Simplest reliable pattern: a few full-duration `.clip` layers (before layer, after layer, title layer, cursor layer) and animate their CHILDREN with GSAP. Never tween `display`/`visibility`/`autoAlpha` on a `.clip`; never put a CSS `transform` on an element GSAP transforms (set the start state in `fromTo`). Animate transforms/opacity/clip-path, not left/top/width/height.
- One paused timeline per scene: `const tl = gsap.timeline({paused:true}); ... window.__timelines["sNN"] = tl;` registered after all tweens. `fromTo` only (or `tl.set`). Deterministic: no Math.random, Date, timers, fetch, `repeat:-1` (use finite repeats computed from the scene duration). Waveform bar heights come from a fixed array or a sin() of the index.
- Asset paths are relative without a leading slash: `assets/fonts/...`, `assets/brand/dormouse.svg`, `assets/brand/icon.svg`, `assets/brand/denis.jpg`, `assets/shots/desktop.png`, `assets/shots/companion.png`, `assets/shots/office-v2-full-1440.png`.
- Fonts: declare the `Space` @font-face from SPEC.md in each scene's `<style>`; `JetBrains Mono` and `Inter` resolve by name. No other families (no system-ui, no ui-monospace).
- The timeline must end at or before the scene's duration; land end states at least 0.1 s before the end.

## Checks you must run (from the project directory)
Use this launcher for every CLI command (quote the path, it has spaces):
`HF="/Users/denisduvauchelle/Library/Application Support/com.freddai.desktop/accounts/3a4b59cc-e436-47e3-8bde-40b27e83ea58/skills/hyperframes/scripts/plugin-cli.mjs"; node "$HF" <command>`
- `node "$HF" check --json` : fix every error and weigh every warning that names YOUR files (ignore findings in other builders' files or their stubs).
- `node "$HF" snapshot --at <global seconds, comma separated> ` : writes PNGs under `snapshots/`; pass GLOBAL film times (scene start + local time; starts are listed below). If `--out`/output flags exist (`node "$HF" snapshot --help`), write to `snapshots/<your scene id>/` so builders do not overwrite each other. OPEN the PNGs with the Read tool and look at them critically: SPEC "QA" frames for each scene (frame 0 / pivot-0.5 / pivot+1.0 / end-0.2), plus one mid-transition frame. Fix what looks wrong (overlaps, clipped text, text under 28px, empty frame, unreadable contrast, a card smaller than the SPEC minimum, elements popping with no move), then re-snapshot what you changed. Iterate until the frames look like a designed, finished film, not a wireframe.

Scene starts (global seconds): s01 0.0, s02 5.2, s03 9.6, s04 17.0, s05 24.2, s06 30.6, s07 36.6, s08 44.2, s09 50.0, s10 56.8.

## Report back (short)
Per scene: what is on screen in phase A / transition / phase B, the snapshot file paths you inspected, remaining check warnings in your files with why you kept them, and anything in SPEC.md you could not do or deviated from. No file dumps.
