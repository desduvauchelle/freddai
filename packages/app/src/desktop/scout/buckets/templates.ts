/** Starter bucket templates (docs/scout-mail-actions.md "Starter buckets") and the default step labels shared with store.ts. Pure. */
import type { Bucket, BucketStep, StepKind } from "../types";
import { STEP_DEFS } from "./editor-model";

const EXTRA: Partial<Record<StepKind, { label: string; tool?: string }>> = { read_thread: { label: "Read the thread", tool: "Gmail" }, match_issue: { label: "Match issue" }, use_skill: { label: "Use a skill", tool: "Skill" } };

/** Human label and tool for a step kind: "Unsubscribe" / "Gmail", "Add as task" / "Scout". */
export function stepDefaults(kind: StepKind): { label: string; tool?: string } {
  const d = STEP_DEFS.find(x => x.kind === kind);
  return d ? { label: d.label, ...(d.tool ? { tool: d.tool } : {}) } : EXTRA[kind] ?? { label: kind };
}

/** A step with id `<bucketId>-st<n>` (n from 1) and the default label/tool unless given. */
export function makeTemplateStep(bucketId: string, index: number, s: Partial<BucketStep> & { kind: StepKind }): BucketStep {
  const d = stepDefaults(s.kind);
  return { ...s, id: s.id || `${bucketId}-st${index + 1}`, kind: s.kind, label: s.label || d.label, ...(s.tool || d.tool ? { tool: s.tool || d.tool } : {}) };
}

export const COLD_PITCH_REPLY = "Thanks, not interested. Please take me off your list.";
export const STARTER_BUCKET_IDS = { newsletters: "starter-newsletters", coldPitches: "starter-cold-pitches", alerts: "starter-alerts-to-tasks" } as const;

/** A starter's id for one mail account: `starter-newsletters--<sourceId>`, so each account gets its own independent set. */
export const starterIdFor = (baseId: string, sourceId: string): string => `${baseId}--${sourceId}`;
/** Is this starter already present for `sourceId`? The per-account id, or a legacy un-suffixed bucket that lists that account. */
export const hasStarterFor = (buckets: Bucket[], baseId: string, sourceId: string): boolean =>
  buckets.some(b => b.id === starterIdFor(baseId, sourceId) || (b.id === baseId && b.sourceIds.includes(sourceId)));

function starter(now: number, sourceIds: string[], o0: Pick<Bucket, "id" | "name" | "code" | "priority" | "catches" | "whenText" | "skillCheck"> & { description: string; steps: (Partial<BucketStep> & { kind: StepKind })[]; rules?: Bucket["conditions"]["rules"]; stopIf?: string[] }): Bucket {
  const o = { ...o0, id: sourceIds.length === 1 ? starterIdFor(o0.id, sourceIds[0]!) : o0.id };
  const steps = o.steps.map((s, i) => makeTemplateStep(o.id, i, s));
  return {
    id: o.id, name: o.name, code: o.code, description: o.description, workspaceId: null, enabled: false, priority: o.priority, trigger: "new_message", sourceIds: [...sourceIds],
    conditions: { match: "all", rules: o.rules ?? [] }, skillCheck: o.skillCheck, steps, stopIf: o.stopIf ?? [], followThrough: false,
    createdAt: now, updatedAt: now, suggested: false, examples: { positive: [], negative: [] },
    catches: o.catches, whenText: o.whenText, doText: steps.map(s => s.label).join(", then "),
  };
}

/**
 * The three starter buckets, disabled and not suggested, so the UI can offer them. Stable ids (STARTER_BUCKET_IDS):
 * check `state.buckets.buckets` before adding to avoid duplicates. Priorities sit after user buckets (1000+).
 * Saving one enabled does not start it: the caller activates Training through the host (`auto.activate(id, "training")`).
 */
export function starterBuckets(now: number, sourceIds: string[] = []): Bucket[] {
  return [
    starter(now, sourceIds, {
      id: STARTER_BUCKET_IDS.newsletters, name: "Newsletters", code: "NL", priority: 1000,
      description: "Bulk mail, promotions and mailing lists: unsubscribe, then archive.",
      skillCheck: { skill: "scout", question: "Is this bulk mail, a promotion or a mailing list (Gmail CATEGORY_PROMOTIONS, a List-Unsubscribe sender, no personal address), not a personal message?" },
      catches: { summary: "Bulk mail, promotions, mailing lists", looksFor: "newsletters, promotions, CATEGORY_PROMOTIONS", skips: "personal mail, receipts you need" },
      whenText: "newsletter, promotion or mailing list",
      steps: [{ kind: "unsubscribe", detail: "Uses the sender's unsubscribe link. Can't be undone." }, { kind: "archive", label: "Archive it" }],
      stopIf: ["it is from a person writing to you directly"],
    }),
    starter(now, sourceIds, {
      id: STARTER_BUCKET_IDS.coldPitches, name: "Cold pitches", code: "CP", priority: 1001,
      description: "Unsolicited sales or partnership offers: reply that you are not interested, then archive.",
      skillCheck: { skill: "scout", question: "Is this an unsolicited sales or partnership offer from a company or person the user has no relationship with?" },
      catches: { summary: "Unsolicited sales or partnership offers", looksFor: "cold outreach, demos, partnership offers", skips: "customers, partners, people you wrote to" },
      whenText: "unsolicited sales or partnership offer",
      steps: [{ kind: "draft_reply", label: "Draft a reply", detail: COLD_PITCH_REPLY, tool: "Gmail", asksIfUnsure: true }, { kind: "archive", label: "Archive it" }],
      stopIf: ["the sender is a customer, partner or someone the user has written to before"],
    }),
    starter(now, sourceIds, {
      id: STARTER_BUCKET_IDS.alerts, name: "Alerts to tasks", code: "AT", priority: 1002,
      description: "CI failures, security and build alerts become tasks.",
      skillCheck: { skill: "scout", question: "Is this a CI failure, a security alert or a failed build or deploy?" },
      rules: [{ id: `${STARTER_BUCKET_IDS.alerts}-c1`, field: "from", op: "is_in", value: "@github.com" }],
      catches: { summary: "CI failures, security and build alerts", from: "@github.com", looksFor: "failed runs, Dependabot and security alerts" },
      whenText: "CI failure, security or build alert",
      steps: [{ kind: "create_task" }],
    }),
  ];
}
