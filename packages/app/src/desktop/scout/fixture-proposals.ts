import type { ActionPreview } from "./auto-api";
import type { ProposalView } from "./proposals/proposals-model";
import { NOW } from "./fixture-buckets";

/** Builder shared by the sample state, tests and the screenshot harness. Defaults to a pending Gmail reply. */
export function makeProposal(over: Partial<ProposalView> & { id: string; item_id: string }): ProposalView {
  return {
    request_id: `req-${over.id}`, issue_id: `iss-${over.id}`, bucket_id: "b-client", bucket_revision: "rev-1",
    evidence: [], actions: [], stop_reason: null, state: "pending", created_at: NOW - 20 * 60_000, decided_at: null,
    approved_revision: null, run_thread: null, results: [], held_reason: null, ...over,
  };
}

export const sendAction = (step_id: string, account: string, destination: string, args: unknown = { subject: "Re: your request", body: "(draft body)" }): ActionPreview =>
  ({ step_id, kind: "send_reply", tool: "Gmail send", support: "enforced", account, destination, args, args_hash: `h-${step_id}` });
export const logAction = (step_id: string, destination: string): ActionPreview =>
  ({ step_id, kind: "log", tool: "Lucy CRM note", support: "internal", account: "Lucy", destination, args: { note: "Quote sent" }, args_hash: `h-${step_id}` });
export const manualAction = (step_id: string): ActionPreview =>
  ({ step_id, kind: "add_crm", tool: "HubSpot", support: "unsupported", account: null, destination: null, args: { stage: "Quoted" }, args_hash: `h-${step_id}` });

/** Sample-data proposals for the built-in fixture (sample: true). Nothing here is real. */
export function fixtureProposals(): ProposalView[] {
  return [
    makeProposal({ id: "sp-tc3", item_id: "tc-3", occurrences: 3,
      evidence: [{ source: "Gmail · Recursive", text: "Could you resend the March invoice and a payment link?" }],
      actions: [sendAction("s1", "denis@recursive.example", "tom@cbas.example", { subject: "Re: invoice", body: "Hi Tom, here is the invoice and payment link." }), logAction("s2", "CBAS · Lucy CRM")] }),
    makeProposal({ id: "sp-tc2", item_id: "tc-2", occurrences: 1, created_at: NOW - 35 * 60_000,
      evidence: [{ source: "Slack · Recursive", text: "Can we change the hero copy on the home page? Draft attached in the doc." }],
      actions: [{ ...sendAction("s1", "Recursive Slack", "#mantle-tax", { text: "Confirmed: updating the hero copy today." }), kind: "post_message", tool: "Slack post" }],
      stop_reason: "client messages always get your eyes" }),
    makeProposal({ id: "sp-tc6", item_id: "tc-6", bucket_id: "b-sales", state: "stale", created_at: NOW - 50 * 60_000,
      evidence: [{ source: "Gmail · LiveCase", text: "Can you send pilot pricing for 3 sections next term?" }],
      actions: [sendAction("s1", "you@livecase.example", "steven.hyde@boisestate.example"), manualAction("s2")],
      held_reason: "Bucket changed since this was proposed" }),
  ];
}
