# Review — Freddai promo (64.4 s, 1920x1080, 30 fps)

## Creative calls
- Storyline built: founder voice, "life before and after". Each of the seven comparisons opens on the old way, then a caused transition reveals the same moment in Freddai. Copy, labels and sample data are ported from the live site (`apps/web/src/components/Story.tsx`, `en.ts`).
- Not built: (a) one continuous project followed from spoken idea to verified result; (b) a kinetic-type cut of the founder lines only, no product scenes.
- Narration never says the product name aloud (pronunciation of "Freddai" unconfirmed); the name is on screen in s02 and s10.
- No "open source" claim (no licence file in the repo), no pricing, no scheduling.

## Sound
- Voice: local Kokoro `am_michael` (HeyGen not signed in). One wav per scene in `assets/voice/`; text in `.scratch/vo/`.
- Music: Denis's existing bed from `promo-videos/freddai-shorts` (`assets/music/bed.wav`), offset 10.7 s so its lift lands on the reveal at 5.2 s, volume 0.14.
- SFX: whoosh on the seven pivots, tick on the nine clicks, pop on the end-card mark (same source project).
- Measured, not heard: final file -15.7 LUFS integrated, -1.3 dBTP (ffmpeg loudnorm applied after render).

## Checked
- `check`: 0 errors. Frames inspected: review beat sheets, every scene end frame, the fix-pass frames, and a contact sheet cut from the rendered MP4.
- Not checked: playback at full speed by a human; the phone-width sheet was generated but not studied line by line.

## Warnings kept
- `line_unread` (12): labels that swap on a click or at the pivot by design; the s06 "Sent" state holds 1.6 s vs a 1.72 s floor.
- `text_below_floor` (5): the 26px BEFORE tags.
- `timeline_track_too_dense`, `svg_round_cap_hidden_dash`, overflow infos: intentional layers, off-frame cursors and stage rings.

## Weakest shots
- s04 after: the two posters are small inside a large card.
- s02: the real app screenshot is a 1200px capture shown small; a sharper, larger capture would land harder.
- Before cards are sparse in their first half second (s06, s07, s08).
