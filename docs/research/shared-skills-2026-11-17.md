# Shared skills across harnesses (research, 2026-11-17)

Problem: a skill installed for one harness (Claude Code, Codex, Gemini, OpenCode, Cursor, Copilot...) is invisible to the others. Freddai has no skills feature of its own today.

## 1. Where Freddai stands

- The only skill code is the slash-command lister in `crates/core/src/commands.rs` (`list_slash_commands`, `skill_dir` at ~219). It reads Claude only: `<project>/.claude/skills`, `<home>/skills` (home = account `CLAUDE_CONFIG_DIR` or `~/.claude`), and plugin skills found under `<home>/plugins`. Codex gets only `<CODEX_HOME>/prompts/*.md`. Every ACP harness (gemini, antigravity, grok, opencode, cursor, copilot) shows only what it reported in `available_commands_update`, so a fresh draft shows nothing until that provider has run once.
- `default_home` (~392) knows claude and codex only. `~/.agents`, `~/.gemini`, `~/.cursor` are never touched.
- No skills UI, no install, no create, no sync. Settings sections live in `packages/app/src/desktop/SettingsPanel.tsx:10-30`, bodies routed in `DesktopApp.tsx` (~2699, `dialog` union at 702, titles ~2465). Agent config (`AgentConfigSettings.tsx` + `crates/core/src/agent_config.rs`) is the closest model: per-account, atomic writes with backups, preserves unknown keys.
- Reusable injection points: per-account homes via `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `GEMINI_CLI_HOME` / `GROK_HOME` (`runtime.rs:~692-712`, home map at 792 and 4269); MCP injection translated per harness in `agent_mcp.rs` (Codex `-c mcp_servers.*`, Claude `--mcp-config`, ACP `params.mcpServers`); harness table in `provider_capabilities.rs:85-96`.
- `procedures.rs` is a separate learned-how-to store (Commander-only prompt injection, MCP search for workers). It is not a skills store and has no file projection. Keep it separate.

## 2. What others do

### Ecosystem (Agent Skills standard, agentskills.io)
- Layout `name/SKILL.md` (+ `scripts/`, `references/`, `assets/`). Frontmatter: `name` (= folder name, `[a-z0-9-]`, <=64) and `description` (<=1024) required; optional `license`, `compatibility`, `metadata`, `allowed-tools`. Claude-only extras (`disable-model-invocation`, `when_to_use`, `paths`, `hooks`, `model`) are silently ignored elsewhere.
- `.agents/skills` (project) and `~/.agents/skills` (user) are the de facto shared location. Read natively by Codex, Gemini CLI, Cursor, OpenCode, Copilot, Windsurf/Devin, Zed, Warp, Kilo, Cline. **Claude Code does not read it** and has no extra-dirs setting for skills (unverified by test, docs only). Cursor and OpenCode also read `.claude/skills`, so a skill linked into both places can list twice.
- Context cost: every harness lists name+description only (progressive disclosure). Claude caps the listing at ~1% of context (`skillListingBudgetFraction`, 1,536 chars per description, `skillOverrides` name-only/off). Codex caps at 2% (`skills.max_context_tokens`, `[[skills.config]]` to disable). So a big shared set does crowd Claude and Codex; per-harness toggles and short descriptions are the fix.

| Harness | User dir | Project dir | Reads ~/.agents/skills | Toggle mechanism |
|---|---|---|---|---|
| Claude Code | ~/.claude/skills | .claude/skills | no | `skillOverrides` |
| Codex | ~/.agents/skills | .agents/skills | yes | `[[skills.config]]` |
| Gemini CLI | ~/.gemini/skills or ~/.agents/skills | .gemini/skills or .agents/skills | yes | `/skills disable`, `/skills link` |
| Cursor | ~/.cursor/skills, ~/.agents/skills (+ .claude, .codex) | same | yes | per-skill toggle |
| OpenCode | ~/.config/opencode/skills, ~/.claude/skills, ~/.agents/skills | same | yes | `skill` permission; `"skills": [paths]` |
| Copilot | ~/.copilot/skills, ~/.agents/skills | .github/skills, .claude/skills, .agents/skills | yes | none |

### Vercel `skills` CLI (skills.sh)
Canonical copy in `.agents/skills/<name>`, symlinked into agent dirs that need it (`--copy` optional), ~75 agents known, `skills-lock.json` with per-skill hash + git commit, `check`/`update`/`remove`. Known bugs: relative symlinks break when the agent dir is itself a symlink (#456); local-path installs are copied, not linked (#748).

### n8n Nod
Single harness (Pi). Built-in skills are curated files in the repo, loaded read-only via a `skills` tool (`list`/`read`/`save`/`patch`); catalog (name+description) in the system prompt, bodies and `references/` on demand. Default discovery is off; strict validation fails startup on duplicates or name/folder mismatch. No install/marketplace/toggles/scope. Learned skills live in the memory document, are redacted by a curator model, capped at 40 x 6,000 chars, LRU-evicted, and frozen against agent writes once the owner edits them. Freddai's `procedures.rs` already covers that half.

### T3 Code, Conductor
T3 Code ships only a per-provider `$` picker scanning native folders. A `.agents/skills` canonical store + symlink manager, per-agent toggles and a drift view are proposed but not merged (PR #17513 closed, #28492 open). Conductor documents nothing about skills.

## 3. Proposed design for Freddai

**Principle (decided 2026-11-17):** Freddai owns a private canonical store and only symlinks outward. `~/.agents/skills` is written by many tools, so it cannot be the source of truth; it is a projection target like any other harness dir. The harnesses keep doing their own progressive disclosure; Freddai never injects skill bodies into prompts.

1. **Private store.** `<app-data>/skills/<name>/SKILL.md` plus `skills-lock.json` (source, commit, content hash). Nothing else writes there, so "what Freddai installed" is exact. Project scope uses `<repo>/.agents/skills/<name>` (checked in, teammates get it) with its own lockfile.
2. **Projection.** Absolute symlinks from the store into `~/.agents/skills/<name>` (read natively by Codex, Gemini, Cursor, OpenCode, Copilot) and into `~/.claude/skills/<name>` plus every separate-login Claude home. Project scope: relative symlink `.claude/skills/<name>` -> `../../.agents/skills/<name>`. Never overwrite a real directory; a same-name real dir with different content is a `conflict` shown per harness. A symlink pointing into our store is ours by definition, so update and uninstall are exact. Everything else found in harness dirs is listed as **discovered** (source `external`, or `plugin` for Claude plugin skills) and a filesystem watcher keeps the page honest.
3. **Adopt existing skills.** Scan every native dir (table above, plus Claude plugin skills). Real dirs found only in one harness get a "Share with all agents" action: move into the canonical store, leave a symlink behind. Plugin skills (`plugin:name`) cannot be moved; show them as Claude-only.
4. **Settings > Skills page** (new section, wired in the three `SettingsPanel`/`DesktopApp` places, modelled on Agent config):
   - List: name, description, scope, source (local / git URL / plugin), and a per-harness visibility matrix (native, linked, not visible, conflict).
   - Per-harness on/off per skill, written through each harness's own mechanism (Claude `skillOverrides`, Codex `[[skills.config]]`, OpenCode `skill` permission, Gemini `/skills disable` equivalent in config). A Claude "name-only" option to save budget.
   - Install from GitHub URL or skills.sh slug (own git fetch into the canonical store, `skills-lock.json`-style hash + commit for update/remove), Create (template with name = folder, validated), Edit in app, Remove.
   - Budget strip: estimated listing cost vs Claude 1% and Codex 2% caps, and a lint on descriptions (>1,536 chars, missing "use when").
   - Loud errors: invalid frontmatter, name/folder mismatch, duplicates, conflicts. No silent skips.
5. **Discovery in `commands.rs`.** Read the canonical store and each harness's native dirs for every provider, not just Claude, so the composer `/` list is right on a fresh draft.
6. **Out of scope for now.** Promoting a `procedures.rs` procedure to a SKILL.md; skills in prompts via MCP (`freddai_skills` list/read tool, Nod-style) as a fallback for harnesses without native support.

## 4. Open points
- Whether Codex reads `~/.agents/skills` when `CODEX_HOME` is overridden to an account dir (likely yes since `.agents` is HOME-relative, untested).
- Claude Code not reading `.agents/skills` is from docs, not tested on the installed version.
- Zed/Warp/Kilo rows come from search snippets.

## 5. Suggested slices
1. `crates/core/src/skills.rs`: registry scan, link/unlink, conflict detection, create, git install + lock, one Tauri command `skills`. Tests on a temp HOME.
2. Settings > Skills page + wiring.
3. `commands.rs` discovery for all providers.
4. Per-harness toggles writing each harness's config.
