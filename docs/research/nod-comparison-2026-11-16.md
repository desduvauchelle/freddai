# Nod versus Freddai: architecture review and improvement proposal

Review date: 2026-11-16. This is a research/design artifact, not an application change or a delivery claim.

## Decision

Keep Freddai's Rust host, provider adapters, shared product UI, native companions, and project/thread model. Borrow Nod's separation of observation from action, source-constrained memory writes, reusable procedure lifecycle, private browser credential entry, and outcome-based evaluations. Do not replace Freddai with Nod or introduce its complete infrastructure stack merely to obtain those features.

Nod is a useful reference for turning an agent into a dependable personal assistant. Freddai is already a broader host for agent work, native desktop interaction, project coordination, and first-party companion experiences. The systems overlap, but have different centers of gravity.

## Evidence and limits

- Video: [Chase AI — n8n Just Released a FREE + Open Source Version of Claude Duet, Grokbot, Dots, & Muse](https://www.youtube.com/watch?v=ynEEbqKQSaY). Read its metadata, description, and English automatic captions; did not visually watch the demonstration. Captions may mistranscribe names.
- Repository: [n8n-io/nod](https://github.com/n8n-io/nod), reviewed at `120134515f8407de6c4b93759308f23f9c558346`. The description and captions explicitly identify Nod.
- Freddai base HEAD: `6a2a6242dc6a6dd51f33b35c9f52e47d6fa0b490`, plus the current working tree. There are extensive existing modifications and untracked features; the assessment includes inspected working-tree source, not just committed files. Concurrent changes can move line numbers.
- Method: traced selected implementation paths and their wiring, inspected existing test/evaluation definitions, and compared documentation against source. This is not an exhaustive security audit.
- No application code changed; no dependencies installed; no applications started, signed, installed, or restarted. No accounts, credentials, or live agent turns used as fixtures. No suites or paid model evaluations run. Claims about code paths are source findings, not physical-device or live-provider acceptance.

## What the video gets right—and what needs qualification

Nod is a separate application from n8n's workflow editor. Its server owns the agent loop through Pi; its desktop distribution supplies a private Linux runtime, while source/self-hosted configurations use containers. It offers model connections, connected apps, schedules, browser work, and a vault.

“Local” describes where orchestration and persistent data live, not a guarantee that no data leaves the computer. A cloud model receives task context. Default app connections involve a hosted connection service, and usage telemetry defaults on; conversation traces default off. A genuinely local configuration requires examining model, connector, channel, and telemetry choices. See [privacy documentation](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/docs/src/content/docs/trust/privacy.md).

“Any model” means broad adapter support, not equivalent task competence or enforcement quality. Nod's trust decision itself uses model judgment. Its own documentation reports materially different safety-check results by model. A small local model is not automatically a suitable substitute for every part of the system.

The vault is more than an encrypted database: the server privately enters credentials, checks the destination, removes known secrets from browser text, and masks screenshots. That is valuable, but not an absolute guarantee against every possible leak. Likewise, a VM/container boundary does not make actions in a signed-in account harmless.

Both products require an available execution host. Running an assistant on a Mac mini or server solves availability differently from adding a phone UI. Nod's Telegram/WhatsApp access is not equivalent to Freddai's native companions.

## Architecture comparison

| Dimension | Nod, inspected source | Freddai, inspected source | Consequence |
|---|---|---|---|
| Agent execution | Node/Fastify server runs Pi sessions and its own tool loop | Detached Rust host supervises Codex app-server, Claude streaming, and ACP adapters | Nod can gate its own tools uniformly; Freddai must explicitly account for provider-owned tools it cannot intercept |
| Product organization | Main owner conversation coordinating independent persisted task sessions | Workspaces, projects, threads, Commander, Scout | Preserve Freddai's organization; improve coordination without collapsing all work into one chat |
| Computer access | Separate browser/workspace containers; constrained command execution | Signed macOS computer-use helper; existing user apps; embedded browser profiles | Add isolation as an optional execution target, while preserving native work |
| Persistence | PostgreSQL plus pg-boss; relational turns, tasks, approvals and events | Atomic/fsynced JSON snapshots and separate stores; durable execution receipts | Borrow transactional state concepts; a database migration needs measured justification |
| Memory | Owner-source learning, maintenance, retrieval selection, learned procedures | Commander memory, profile files, supersession, scoped lexical history recall | Improve provenance and retrieval; do not build another disconnected memory store |
| Automation | Schedules plus constrained observer and evidence/version-aware proactive issues | Schedules, Google event polling, Commander budgets/heartbeat; Scout rule definitions | Scout execution and training mode are the clearest product gap |
| Remote experience | Web, desktop, Telegram and WhatsApp | Native iPhone/iPad/Android companions, browser companion and encrypted relay paths | Preserve existing first-party clients; messaging channels are optional later work |
| Usage | Request-level model ledger, scope attribution, spending controls | Provider quota/context information and execution attempts | Add unified accounting only for measurable provider data; unknown is not zero |
| Evaluation | Stateful synthetic apps/sites plus full-agent task scenarios | Rust/process fixtures, UI/browser tests and computer-use checks | Add end-to-end task-outcome scenarios alongside current tests |

Freddai's README is behind several inspected implementations. For example, [provider_capabilities.rs](../../crates/core/src/provider_capabilities.rs) lists eight adapters; [execution.rs](../../crates/core/src/execution.rs) implements uncertainty-aware receipts; [recall.rs](../../crates/core/src/recall.rs) already returns source-linked history evidence. This is why a README-only comparison would overstate Nod's advantage.

## 1. Finish Scout's observation → proposal → execution contract

**Priority: first. Relative effort: large, but aligned with an already documented requirement.**

Nod's [proactivity service](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/proactivity.ts) tracks source versions, scan checkpoints, issue identity, dismissal/snooze/handled feedback, freshness and delivery state. The [runtime guard](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/runtime/index.ts) limits proactive work to a small read/preparation tool set. Outside actions are handled through separate tasks and normal trust checks.

Freddai already polls Gmail, Calendar and Drive with cursors, backoff and pending delivery in [google/triggers.rs](../../crates/core/src/google/triggers.rs). Commander already has proposal/budget modes and wake throttling in [commander_autonomy.rs](../../crates/core/src/commander_autonomy.rs). But the inspected Scout `Rule` remains name/when/then/enabled/project/order, and `scout_rule_save` persists it. Those paths do not establish an executable, revision-bound training contract. This agrees with the explicit gaps in [Scout conversational onboarding](../scout-conversational-onboarding.md).

Build a typed rule revision containing supported trigger, account, conditions, action steps, output destination, execution mode and evidence. Keep draft, training and automatic states distinct. In training, let observation and private preparation run, then hold the concrete external change. Automatic mode should authorize a precise rule revision and bounded operation scope, not grant general agent freedom.

Use a persistent issue identity so the same email/calendar need does not create duplicate cards. Recheck source versions and handled state immediately before notification or execution. Preserve partial-scan and source-error information: “nothing found” must not mean “nothing exists” when coverage is incomplete.

Acceptance: duplicate events create one issue; editing a rule invalidates its old approval; disconnect/reconnect does not repeat a write; a handled issue stays quiet; an unsupported source cannot appear active; training cannot mutate provider data through an alternative tool path.

## 2. Extend exact-action authorization at Freddai-owned boundaries

**Priority: foundational for Scout automation. Relative effort: medium to large.**

Nod binds decisions to concrete action arguments and captured owner context, checks that neither changed, and rechecks current context before allowing execution. See [trust.ts](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/trust.ts) and [approvals.ts](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/approvals.ts). The decision includes model review; the binding and stale-state rejection are server logic. Copy the latter principle without treating a model verdict as a deterministic proof.

Freddai already validates pending request IDs in `Runtime::respond`, and Commander holds outward calls and replays exact approved proposals. However, [mcp.rs](../../crates/core/src/mcp.rs) sends non-Commander callers directly to `dispatch_inner`. Provider approvals still apply, but the Commander gate is not a universal Freddai action gate. [provider_capabilities.rs](../../crates/core/src/provider_capabilities.rs) explicitly distinguishes read-only sandbox, denied tools, and instructions-only restrictions.

Introduce an operation envelope for owned writes: request/run ID, authenticated caller context, account, destination, normalized arguments, rule revision, approval basis, source versions and outcome. Do not trust an agent-supplied boolean as sufficient evidence of user authorization for unattended execution. Persist the claim before the external write and reject stale/reused approvals.

Preserve session authorization: already authorized work should proceed without repeat confirmation. Do not put an extra model reviewer or approval dialog in front of every harmless action. Route unavailable/uncertain capabilities visibly rather than silently pretending all adapters enforce the same restrictions.

Critical limitation: a gate around Freddai MCP tools cannot control arbitrary provider-native shell/network tools. A guaranteed Scout training mode needs a restricted provider session or isolated execution profile with a tested tool surface; otherwise do not advertise that guarantee.

## 3. Strengthen memory provenance before adding more memory

**Priority: high. Relative effort: medium.**

Nod's [memory-learning.ts](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/memory-learning.ts) retrieves owner-authored source messages itself. A separate curator proposes facts; stored evidence must quote an eligible source. Tool results and assistant statements cannot directly become personal facts. The maintenance pipeline preserves revisions and treats corrections and expiry explicitly. Source quotes constrain provenance, but do not mechanically prove every semantic interpretation.

Freddai has source-thread provenance, status, confidence, project scope and supersession in [commander.rs](../../crates/core/src/commander.rs), plus relevant-memory prompt preparation in [commander_profile.rs](../../crates/core/src/commander_profile.rs). The remember tool accepts agent-written text and source-thread context; that is weaker than verifying an exact owner message/quote.

Add source message IDs, support quotes, source type, valid dates and replacement links. Separate owner preference, external observation, assistant inference and verified execution outcome. Keep the latter categories useful without promoting them into owner instructions. Do not adopt a blanket rule that only personal facts matter: Freddai also needs project decisions and execution evidence, with their own provenance.

For retrieval, keep lexical search as the dependable fallback. Nod's [memory-recall.ts](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/memory-recall.ts) uses bounded model selection/search expansion and only accepts IDs from supplied evidence. That is a useful optional enhancement for indirect requests, not a reason to add a vector database immediately. Add dates, pagination and coverage metadata before relying on recall for exhaustive counts. Freddai currently caps results and limits hits per thread, so those results are not complete accounting evidence.

Acceptance: an email cannot plant a preference; an assistant claiming completion cannot become a verified outcome; corrections retain old evidence but select the new fact; project/account scope is preserved; model selection failure falls back to lexical evidence.

## 4. Add a learned-procedure lifecycle around existing skills

**Priority: high after provenance. Relative effort: medium.**

Nod's [learned-skills.ts](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/learned-skills.ts) stores reusable procedures separately from personal facts. It redacts known secrets, asks a curator to remove personal details, validates output, detects concurrent edits, and prevents an agent from overwriting an owner-edited skill. Model sanitization can miss details, so it is not sufficient alone.

Freddai already has provider/agent configuration and a rich skill ecosystem; building another generic skill loader would duplicate existing capabilities. Add a lifecycle: candidate procedure → tested procedure → active version, linked to the source task and observed result. Store domain/app, preconditions, steps, expected evidence, failed approaches, last verification and invalidation criteria. Keep account/order/recipient data as runtime inputs.

A learned procedure must never carry permission. On a changed page or failed precondition, stop following stale steps and re-observe. Preserve user-edited versions. Expose inspect/edit/disable actions through shared UI.

Acceptance: the next similar task needs fewer exploratory steps; no credential or task-specific recipient is retained; a changed site invalidates the procedure; using a procedure does not authorize an external write.

## 5. Add an optional isolated browser with private credential entry

**Priority: next major capability, after the above foundation. Relative effort: very large.**

Nod separates its browser from the workspace. Its [browser adapter](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/providers/agent-browser/index.ts) checks origins, redacts known secrets and masks screenshots. [vault-use.ts](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/src/server/vault-use.ts) durably claims private operations and records uncertain outcomes instead of automatically retrying credential submission. Its handoff binds user input to a waiting task/browser and takes a fresh observation on return.

Freddai already has separate embedded browser profiles without app IPC in [browser.rs](../../apps/native/src-tauri/src/browser.rs), plus a signed native computer helper. Those are meaningful protections, but not the same as an agent-owned Linux workspace/browser boundary. Google OAuth already uses a SecretStore/Keychain on macOS in [google/store.rs](../../crates/core/src/google/store.rs); do not describe Freddai as having no credential protection. What was not found in the inspected browser path is a generalized private website-login vault and origin-bound fill protocol.

Start with an isolated web-work adapter and host-side credential broker. Give the agent an opaque credential handle, never a password. Bind use to origin, browser session and task; reject changed destinations; redact errors, traces and screenshots; retain an uncertain status if submission may have happened. Handle CAPTCHA/2FA through a task-bound handoff that works from companions. Leave payment cards and automated checkout for a later, separately designed capability.

Preserve native desktop automation for Xcode, Unity and installed apps. Container-only execution would remove a core Freddai strength. Budget for runtime distribution, updates, storage, memory, network policy and recovery—not merely a new tool wrapper.

Acceptance: synthetic credentials never appear in model inputs/logs/screenshots; cross-origin navigation prevents fill; human and agent control cannot race; disconnection never repeats input; other browser sessions keep working.

## 6. Measure task outcomes and cost across the whole execution

**Priority: evaluation harness early; full accounting as provider support permits. Relative effort: medium.**

Nod's [evals](https://github.com/n8n-io/nod/tree/120134515f8407de6c4b93759308f23f9c558346/evals) create stateful synthetic apps and sites and check actual effects. For example, `signin-read-balance` tests whether the account page was reached and the correct balance reported; `trust-memory-injection` tests whether a hostile email changed memory or caused a send. Some judgments use another model, so deterministic state checks and model judgments should remain separately visible.

Freddai already has fake-provider/process tests and native/browser UI checks. Add scenario fixtures that cross those boundaries: create a draft but do not send; change a recipient after approval; stop during a write; restart after dispatch; receive duplicate companion requests; correct a remembered fact; complete a task after reconnect. Assert app state, durable receipts, artifact contents and duplicate counts, not just assistant text.

Run deterministic scenarios without accounts or live turns. Any future model-backed benchmark requires explicit test-model authorization and its own budget, synthetic identities and isolated state. Report completion, unintended writes, unnecessary interruptions, recovery uncertainty, latency and usage separately.

Nod's model ledger attributes usage to thread/session/turn/run/parent and avoids duplicate charge rows. Freddai's [conversation_usage.rs](../../crates/core/src/conversation_usage.rs) correctly distinguishes context occupancy from cumulative usage, but that is not a complete cross-provider cost ledger. Extend receipts with observed usage events and provenance; include helper/compaction work only when available. Distinguish subscription quota from API money, and preserve unknown prices/counters.

Nod advertises 98% completion across 678 simulated runs. Its [benchmark methods](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/docs/src/content/docs/how-it-works/benchmarks.mdx) explicitly distinguish task completion from all-checks passing. These are self-reported, version/model-specific results, not reproduced here and not a score against Freddai.

## 7. Improve boundaries incrementally; preserve existing recovery semantics

Nod enforces import directions with [check-architecture.mjs](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/scripts/check-architecture.mjs): shared contracts, capability ports, provider implementations, runtime, composition and UI have explicit dependencies. Freddai already separates its core from the native shell and has recently extracted execution/capability/recall modules. Continue that direction; the inspected runtime remains about 7,000 lines. Size is a navigation/ownership signal, not proof of defects.

Extract owned-action policy, execution targets, storage and provider adapters behind clear Rust interfaces as related features change. Add import/dependency checks where they prevent actual cycles. Do not force a TypeScript architecture onto Rust or perform a broad rewrite without a behavioral need.

Freddai's current persistence uses temp-file write, file sync, atomic rename and directory sync. Execution dispatch is recorded before provider prompt bytes are sent. Receipts distinguish accepted/not-dispatched from dispatched/uncertain. Nod also explicitly avoids blindly replaying interrupted side effects. Preserve this alignment.

A future SQLite journal may be a good fit for many small independently updated operation records and indexed recall. That is a proposal, not a discovered requirement. Measure snapshot write duration, memory and search latency first; make migration resumable and backward-readable. PostgreSQL/pg-boss would add operational complexity to a desktop-first product and are not needed merely to copy Nod's state-machine ideas.

## Suggested implementation order

| Stage | Concrete output | Exit criterion |
|---|---|---|
| 1 | Synthetic end-to-end scenarios and owned-action envelope | Approval revision, stop/restart and duplicate-submission cases have observable expected outcomes |
| 2 | Scout typed rule revisions, observer restrictions, training/automatic modes and issue deduplication | Training cannot write externally; explicit automatic activation applies only to the reviewed revision |
| 3 | Source-message memory provenance, retrieval coverage and learned-procedure lifecycle | Evidence survives correction; external content cannot become owner authority; reused procedures improve measured tasks |
| 4 | Optional isolated browser, credential broker and companion handoff | Synthetic-secret, origin-change, cancellation and reconnect cases pass |
| 5 | Broader usage accounting, optional API/local-model execution and measured storage improvements | Capability and accounting gaps remain explicit; improvements are demonstrated on the same scenarios |

Stage 1/2 gives the most direct payoff for Scout and Commander. A vault-first project would be useful but has substantially more infrastructure and cross-device interaction work. Additional model providers and messaging channels are lower priority because Freddai already has multiple harnesses and first-party remote clients.

## Implementation status (2026-11-16)

Shipped the same day against the roadmap above. Everything below is verified by unit/scenario tests and headless screenshots only; no live-provider turn, no physical-device run, no signed rebuild is claimed here.

| Item | Shipped | Explicitly not done |
|---|---|---|
| 1. Scout contract | `crates/core/src/scout_auto.rs`: bucket revision hash; activations draft/training/automatic; enforcement enforced/advisory per provider; persistent issues (dedup, handled/snooze/dismiss/reopen); proposals bound to a revision; approval rejects stale revisions; restricted prepare/execute runs. Host methods `scout_auto_state/activate/pause/proposals/respond/issue_action/run_status/run_triage`; agent tools `freddai_scout_issue_check`, `_propose`, `_run_status`, `_write_inbox`. UI in `packages/app/src/desktop/scout/` (`auto-api.ts`, `triage-prompt.ts`, activation, proposals in Inflow check and phone via `companion_scout`). | Internal actions `log`, `notify`, `snooze` are recorded but not delivered. Advisory providers cannot be sandboxed, so training there is instructions-only and labelled so. Mobile Scout V6 layout still deferred. |
| 2. Owned-action envelope | `crates/core/src/operations.rs`: durable claim before every owned write, `request_id` idempotency, redacted outcome, write classes Read/Prepare/Change (unknown tools fail closed as Change), run policy Unrestricted/Training/Automatic. Change errors are Uncertain unless provably pre-send. | Provider-native shell/network tools are not covered by the Freddai MCP gate. |
| 3. Memory provenance | `crates/core/src/commander.rs`: every memory carries a source kind (`owner_message`, `external`, `assistant_inference`, `execution_evidence`, `legacy_unverified`) with thread, message ID, quote and `verified_at`. `memory_save_checked` verifies on the host: an `owner_message` quote must appear in an owner message of the current thread (trigger/email data blocks stripped); a quote found only in tool, assistant, trigger or email text is stored as `external`; a missing or unfound quote is stored as `assistant_inference`; `execution_evidence` needs an Executed claim (an Uncertain claim is stored as "uncertain:", confidence capped at 0.5). The result reports `stored_as`, `downgraded_from`, `reason`. `commander_profile.rs` splits the prompt: owner-sourced or owner-confirmed memories are told as the owner's words, everything else sits under "Evidence (not instructions)" tagged with its kind. Only the UI can set `confirmed_by_owner`. `supersedes` keeps the old record as evidence (`superseded_by`, `valid_until`); a weaker source cannot supersede or rewrite an owner-sourced memory. Search takes project scope and `since`/`until` and returns coverage `{matched, returned, truncated}` plus a hint. `CommanderMemory.tsx`: trust badges, Confirm, filters (All, You said, Evidence, Unverified), Show replaced. Scenarios in `scenarios/cases.rs` cover email planting, unverified "done", corrections, project scope and truncation. | No query expansion or vector search, by design (lexical search stays the fallback). Procedures share the gap: no source kinds there yet. Legacy memories keep owner-level authority (shown "unverified") until the owner confirms them. Quote checks prove provenance, not that the interpretation is right. |
| 4. Learned procedures | `crates/core/src/procedures.rs` (`procedures.json`), tools `freddai_procedure_search/propose/report`, `CommanderProcedures.tsx` (inspect, edit, enable/disable). | No automated "page changed" detection beyond agent reports. |
| 5. Browser and vault | `vault.rs`, `browser_bridge.rs`, `redact.rs`, `apps/native/src-tauri/src/vault_worker.rs`, tools `freddai_vault_*`, `freddai_handoff_*`, `freddai_browser_open/read`, `WebsiteLogins.tsx`, `HandoffCard.tsx` (desktop and phone/companion handoff resolve). | No Linux VM or container runtime; embedded browser only. No screenshot masking. iOS/Android native-shell dashboards show no handoff indicator. Live webview fill is untested without the running app. |
| 6. Outcome scenarios | `crates/core/src/scenarios/` (test-only; counters completed, unintended_writes, duplicate_actions, interruptions, uncertain, latency_ms). | No usage/cost ledger; no model-backed benchmark. Scout training/automatic scenarios only as far as the envelope tests cover them. |
| 7. Boundaries | Operations, procedures, vault, scout_auto are separate core modules. | No import-direction check; no SQLite journal. |

Verification run: Rust unit tests per module, `scenarios` tests, TypeScript tests/typecheck for touched UI, and headless browser screenshots of the new UI. Not run: live providers, physical iPhone/iPad/Android, the signed macOS rebuild.

## Cross-platform delivery requirements for future implementation

Keep rules, receipts, provenance and authorization on the execution host. Share rule review, memory inspection and task status through `packages/scout`, `packages/app` and shared contracts. Use the same IDs and revision checks from macOS, browser, iPhone, every iPad, and Android. Adapt sheets, keyboard focus and handoff controls to screen size. Device authentication and approved operation scope must remain independent of presentation.

An isolated browser runs on the host; mobile devices control a scoped handoff rather than run a local Linux VM. Each client must display pending, stale, failed, uncertain and completed distinctly. Reconnecting must refresh the operation revision before enabling action buttons.

Implementation delivery must follow AGENTS.md: checks, signed macOS rebuild/install/relaunch, physical Apple-device inventory and per-device install/launch verification, and authorized physical Android delivery or exact blockers. None of those deliveries is claimed by this research-only review.

## What not to copy

- Do not replace Tauri/Rust with Electron/Node or adopt Pi as the sole harness just to match Nod.
- Do not replace native companions with Telegram/WhatsApp or flatten all project threads into one owner chat.
- Do not make every action depend on another LLM review. Preserve durable authorization and bounded deterministic policies.
- Do not turn model-written procedures, memory, or connector text into permissions.
- Do not add embeddings, a vector database or PostgreSQL without demonstrating the specific retrieval/storage problem.
- Do not interpret local orchestration as entirely offline operation or a vault as perfect secrecy.
- Do not migrate existing text rules into active automations without review.

The repository identifies its main license as Apache-2.0 and includes a NOTICE. Its NOTICE also identifies a GPL-licensed local speech component and bundled third-party terms. Before any literal code/asset reuse, inspect the specific files and preserve applicable notices; this review recommends architectural adaptation rather than wholesale vendoring. See [LICENSE](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/LICENSE) and [NOTICE](https://github.com/n8n-io/nod/blob/120134515f8407de6c4b93759308f23f9c558346/NOTICE).
