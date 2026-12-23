import "./scout-models-stub";
import { createRoot } from "react-dom/client";
import "@freddai/ui/styles.css";
import "../../src/desktop/desktop.css";
import "../../src/appearance/appearance.css";
import "../../src/desktop/scout/scout-shell.css";
import "../../src/desktop/scout/rules/rules.css";
import { RunLog } from "../../src/desktop/scout/rules/RunLog";
import { fixtureState } from "../../src/desktop/scout/fixture";
import { makeProposal } from "../../src/desktop/scout/fixture-proposals";
import type { ScoutAutoApi } from "../../src/desktop/scout/auto-api";

// ?error=1 adds a failed read-state lookup to the parked run; ?dark=1 switches the theme.
const q = new URLSearchParams(location.search);
if (q.get("dark") === "1") { document.documentElement.classList.add("dark"); document.documentElement.dataset.freddaiAppearance = "dark"; }
else document.documentElement.dataset.freddaiAppearance = "light";
const lookupError = q.get("error") === "1" ? "Could not check whether this was read: Gmail answered 503 (backend unavailable)" : undefined;

const state = fixtureState();
const item = state.items.items[0]!;
const act = (kind: string, step_id: string) => ({ step_id, kind, tool: null, support: "enforced", account: null, destination: null, args: null, args_hash: step_id }) as never;
const parked = makeProposal({
  id: "parked", item_id: item.id, bucket_id: "b-bug", state: "executing", created_at: Date.now() - 4 * 60_000,
  actions: [act("notify", "s1"), act("feed", "s2"), act("archive", "s3")],
  results: [
    { step_id: "s1", claim_id: null, state: "executed" },
    { step_id: "s2", claim_id: null, state: "running", evidence: { waiting_for: "read" }, ...(lookupError ? { error: lookupError } : {}) },
    { step_id: "s3", claim_id: null, state: "running", evidence: { waiting_for: "read" }, ...(lookupError ? { error: lookupError } : {}) },
  ],
});
const api = { proposals: async () => ({ proposals: [parked] }), notePasses: async () => ({ passes: [] }), undo: async () => { throw new Error("not used"); } } as unknown as ScoutAutoApi;
createRoot(document.getElementById("root")!).render(
  <main className="scout-app" style={{ padding: 16, maxWidth: 760 }}>
    <h2 style={{ margin: "0 0 12px" }}>Build failures</h2>
    <RunLog bucketId="b-bug" items={state.items.items} api={api} />
  </main>,
);
