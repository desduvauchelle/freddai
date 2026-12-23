# Disk guard

`scripts/disk-guard.py` keeps rebuildable output bounded. Tests: `python3 scripts/tests/disk-guard/test_disk_guard.py`.

| Command | Does | Runs from |
|---|---|---|
| `cargo` | Removes incremental units idle 2 days, then the oldest above 6 GiB per profile, and `.rcgu.o` leftovers older than 3 days. Takes Cargo's own lock, skips if busy. | `native:install`, `ios:install`, `ios-sim-fixture.sh` |
| `require --gb 12` | Tries `tmp` and `cargo`, then exits 75 if space is still short | the same scripts, before queueing |
| `tmp` | Removes Xcode `Build/Intermediates.noindex` in `/private/tmp` after 6 idle hours. Apps, projects, dSYMs and logs stay. | hourly LaunchAgent |
| `transcripts` | APFS-compresses `.jsonl` transcripts idle 8 days | LaunchAgent, once a day |
| `hourly` | `tmp`, `transcripts`, and a notification below 40 GiB free (at most every 6 hours) | LaunchAgent `com.freddai.disk-guard` |

**launchd cannot read `~/Documents`.** macOS returns "Operation not permitted". The older daily job treated that as "nothing to free" and logged success from Dec 2 to Dec 22, 2026 without cleaning a single Rust target. A denied target is now logged as `no_access`.

**Compressed transcripts are ordinary files.** The filesystem decompresses on read, so the agent CLIs, resume, import and search need no changes. Size, mode and mtime are kept. Each file is hashed through the filesystem before it replaces the original. Appending turns it back into a plain file. Programs that read `st_blocks` will see less space.

**Installed copy.** The LaunchAgent runs `~/.local/bin/disk-guard.py`. After editing the script: `cp scripts/disk-guard.py ~/.local/bin/`.

**Turn it off:** `launchctl bootout gui/$(id -u)/com.freddai.disk-guard` and delete its plist. Log: `~/Library/Logs/disk-guard.jsonl`.
