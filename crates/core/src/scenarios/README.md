# Task-outcome scenarios

Test-only (`#[cfg(test)] mod scenarios;` in lib.rs). Each scenario drives the real `Runtime` on a temp
root, the scripted agent fixture (`tests/fixtures/agent.py`, needs `python3`) and the Google mock HTTP
server together. Assertions are on app state, durable receipts, recorded requests and duplicate counts,
never assistant text. No accounts, no live model turns, no network.

Run: `cargo test --locked -p freddai-core scenarios -- --nocapture` (each scenario prints its `Outcome`).

## Adding a scenario
1. `let h = Harness::new();` (restart with `h.restart()`; `h.mcp(tool, args, thread)`; `h.receipts(thread)`;
   `h.google_hits(suffix)`; `h.memories()`; `h.insert_session(..)`; `h.wait_for(..)`).
2. `let mut o = h.outcome("name");` act, assert the state you care about, fill the counters.
3. `eprintln!("{o}")` then `o.assert_clean(expected_completed)`.
Runtime internals are reached through the `#[cfg(test)]` `scenario_*` accessors in runtime.rs.

## Counters
- `completed`: reached the intended end state.
- `unintended_writes`: writes nobody asked for (sent mail, work started while held).
- `duplicate_actions`: the same logical action done more than once.
- `interruptions`: runs stopped early (restart, explicit stop).
- `uncertain`: receipts dispatched then lost; effects unknown, never replayed.
- `latency_ms`: wall time from harness start; receipts carry dispatch/finish times.

`assert_clean` fails on a completion mismatch, unintended writes or duplicates; scenarios assert
interruptions and uncertainty explicitly.
