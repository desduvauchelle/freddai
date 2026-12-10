import { NOW } from "../inflow/test-state";
import { logAction, makeProposal, manualAction, sendAction } from "../fixture-proposals";
import type { ProposalView } from "./proposals-model";

/** Proposals for the inflow test-state items (c1, c2 client; g1 bug) plus one whose item is not in the inbox. Shared by tests and the screenshot harness. */
export function testProposals(): ProposalView[] {
  const t = (min: number) => NOW - min * 60_000;
  return [
    makeProposal({ id: "p-c1", item_id: "c1", occurrences: 3, created_at: t(10),
      evidence: [{ source: "Gmail · LiveCase", text: "Can you send pilot pricing for 3 sections next term?" }],
      actions: [sendAction("s1", "you@livecase.example", "steven.hyde@boisestate.example"), logAction("s2", "Pilot deal · Lucy CRM")],
      stop_reason: "a quote over $1,000 needs your OK" }),
    makeProposal({ id: "p-c2", item_id: "c2", created_at: t(20),
      evidence: [{ source: "Gmail · Parent Association", text: "Please change the hero copy." }],
      actions: [sendAction("s1", "you@pa.example", "team@mantle.example"), manualAction("s2")], held_reason: "Recipient is outside your domain" }),
    makeProposal({ id: "p-g1", item_id: "g1", bucket_id: "b-bug", state: "stale", created_at: t(30),
      actions: [sendAction("s1", "you@livecase.example", "support@livecase.example")] }),
    makeProposal({ id: "p-ghost", item_id: "gone-1", bucket_id: "b-bug", created_at: t(40),
      evidence: [{ source: "Gmail · LiveCase", text: "I cannot log in." }],
      actions: [sendAction("s1", "you@livecase.example", "student@uni.example")] }),
  ];
}
