# drop-zone drag tool

Real OS-level file drag (CGEvents) from a Finder window into the Freddai window, so Tauri's native
`tauri://drag-enter/over/leave/drop` events fire. Synthetic DOM drags do not exercise these.

## Build / run

    swiftc -O drag.swift -o drag          # once (binary is local, do not commit)
    ./drag <mode> [options]               # or: swift drag.swift <mode> [options]

Needs Accessibility permission for the host terminal. Uses the real pointer; keep runs short.
Never run during a live voice call in Freddai.

## Modes

- `drop`           mouse down on the file(s) in Finder, drag to the composer, hold, release (files attach).
- `cancel-escape`  same, but press Escape while hovering, then release (nothing attached).
- `cancel-out`     same, but drag back out to the Finder window and release there (nothing attached).

## Options

- `--files a,b,c`        fixture names (default `notes.txt`); all are selected, the first one is grabbed.
- `--hold <s>`           hover time over the composer (default 1.0).
- `--shot <path.png>`    `screencapture -x -l <windowid>` of the Freddai window, taken mid-hover.
- `--record <path.mov>`  `screencapture -v -V <s> -R <Freddai window rect>`; starts before the drag.
- `--record-seconds <n>` clip length (default 4).
- `--finder-bounds x,y,w,h`  Finder window bounds (default: beside Freddai if there is room).
- `--target x,y`         absolute screen drop point; `--target-rel fx,fy` fraction of the app window.
                         Default: the composer text area found via Accessibility, else window bottom-centre.
- `--dir <path>`         fixtures folder (default `./fixtures`); `--app <name>` (default `Freddai`).
- `--dry-run`            print the plan only; touches nothing.

## Examples

    ./drag drop --files notes.txt --shot out/single-hover.png --hold 1.2
    ./drag drop --files notes.txt,report.pdf,photo.png --shot out/multi-hover.png
    ./drag cancel-escape --shot out/cancel-hover.png
    ./drag cancel-out --record out/hover.mov --record-seconds 4

The tool restores the pointer and the previously frontmost app afterwards. It fails loudly (non-zero
exit, message on stderr) if a window covers the Finder row or the drop point. After a real `drop`,
remove the attachment chips in the composer by hand; never press Send.
