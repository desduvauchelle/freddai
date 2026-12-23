# Master Chief instruction-adherence replay (live, before/after)

Replays the 2026-12-16 incident (model restated "Never repeat or paraphrase Denis's request" violations) and five control
cases against the real `codex app-server` (gpt-6.3-astra, effort low, read-only, approvalPolicy never, ephemeral threads),
OLD arm vs NEW arm. Live model calls: costs tokens, results vary run to run.

Run: `python3 scripts/tests/instruction-replay/replay.py --reps 3 --jobs 4` (`--cases 1,5` to subset, `--keep` keeps the temp dir).
Summarise: `python3 scripts/tests/instruction-replay/analyze.py results/<dir>/results.json`. Raw JSON-RPC per run is in `results/<dir>/raw/`.

- Temp `CODEX_HOME` in `/tmp/freddai-instr-replay-<ts>/home` (deleted at the end): config pins file credential storage (no Keychain),
  disables apps/plugins/web search; `auth.json` is a symlink to the account's auth file. No Freddai tools or MCP servers.
- Cases 3-6 get `folder_mcp.py`, a read-only stand-in tool server for the temp folder (the real AGENTS.md disables shell).
- Fixtures come from the rollout (AGENTS.md = row 4247, message = row 4251) and the working-copy `voiceCallMarkup.ts`.
  `new_developer_instructions.txt` = chief `developerInstructions` incl. standing section with the real USER.md (regenerate with
  `instructions_with_standing(true, standing_instructions(Commander dir))`). Skills omitted in both arms. NEW recall block is rewritten by hand in `replay.py`.
