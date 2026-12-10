import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureState } from "../fixture";
import { makeProposal } from "../fixture-proposals";
import type { ActionPreview } from "../auto-api";
import type { Bucket, BucketStep, Source } from "../types";
import { ActivationStrip } from "./ActivationStrip";
import { automaticBlockers, stepUnavailable, SUPPORTED_STEPS } from "./auto-model";
import { AUTOMATIC_SEND_NOTE, newStep, parseRecipients, stepConfigProblems } from "./editor-model";
import { STEP_INFO } from "./step-info";
import { ProposalCall } from "../proposals/ProposalParts";
import { OUTGOING_UNDO_TEXT, outgoingMail, stepSummary } from "../proposals/proposals-model";
import { buildActivity } from "../activity/activity-model";
import { parseBucketsFile } from "../store";

afterEach(cleanup);

const src = (o: Partial<Source>): Source => ({ ...fixtureState().items.sources.find(x => x.kind === "gmail")!, ...o });
const KINDS = ["read_thread", "match_issue", "snooze", "notify", "send", "forward"] as const;

describe("stepUnavailable", () => {
  const services = src({ id: "s-svc", serviceId: "svc-1" });
  const agent = src({ id: "s-agent", serviceId: undefined });
  const slack = src({ id: "s-slack", kind: "slack" as Source["kind"], serviceId: undefined });
  it("a Gmail account connected through a mail service can do every step", () => {
    for (const k of KINDS) expect(stepUnavailable(k, [services]), k).toBeUndefined();
  });
  it("a Gmail account read through an agent cannot read its thread, send or forward, with the reason naming it", () => {
    const name = agent.nickname || agent.label;
    expect(stepUnavailable("read_thread", [agent])).toBe(`Not available for ${name}: this Gmail account is read through an agent, not a connected mail service, so Scout cannot read its thread itself`);
    expect(stepUnavailable("send", [agent])).toBe(`Not available for ${name}: this Gmail account is read through an agent, not a connected mail service, so Scout cannot send mail from it`);
    expect(stepUnavailable("forward", [agent])).toBe(`Not available for ${name}: this Gmail account is read through an agent, not a connected mail service, so Scout cannot forward mail from it`);
    for (const k of ["match_issue", "snooze", "notify"]) expect(stepUnavailable(k, [agent]), k).toBeUndefined();
  });
  it("no sources and non-Gmail sources do not block, and no kind says Not available yet", () => {
    for (const k of [...KINDS, "label", "log", "custom"]) {
      for (const list of [[], [slack], [services], [agent]]) expect(stepUnavailable(k, list) ?? "").not.toMatch(/Not available yet|connected through Services/);
    }
    expect(stepUnavailable("send", [])).toBeUndefined();
    expect(stepUnavailable("send", [slack])).toBeUndefined();
  });
});

describe("Automatic with the new step kinds", () => {
  it("is not blocked by them, but still by file_ticket, add_crm and custom", () => {
    const st = fixtureState();
    const b: Bucket = { ...st.buckets.buckets[0]!, sourceIds: [st.items.sources.find(x => x.kind === "gmail")!.id], steps: KINDS.map(k => ({ id: k, kind: k, label: k })) };
    expect(automaticBlockers(b, st.items.sources)).toEqual([]);
    for (const k of KINDS) expect(SUPPORTED_STEPS.has(k)).toBe(true);
    for (const k of ["file_ticket", "add_crm", "custom"] as const) expect(automaticBlockers({ ...b, steps: [{ id: "x", kind: k, label: "X" }] }, st.items.sources).length).toBe(1);
  });
  it("the mode switch says sending and forwarding always wait for your OK, only when the bucket has such an enabled step", () => {
    const st = fixtureState();
    const base = st.buckets.buckets[0]!;
    const strip = (steps: BucketStep[]) => render(<ActivationStrip bucket={{ ...base, steps }} sources={st.items.sources} sample />);
    strip([{ id: "f", kind: "forward", label: "Forward", recipients: ["a@b.c"] }]);
    expect(screen.getByTestId("automatic-send-note").textContent).toBe(AUTOMATIC_SEND_NOTE);
    expect(AUTOMATIC_SEND_NOTE).toBe("Sending and forwarding always wait for your OK, even in Automatic");
    cleanup();
    strip([{ id: "s", kind: "send", label: "Send", detail: "x", enabled: false }, { id: "n", kind: "notify", label: "Notify me" }]);
    expect(screen.queryByTestId("automatic-send-note")).toBeNull();
  });
});

describe("step validation", () => {
  const now = 1_800_000_000_000;
  const problems = (steps: BucketStep[]) => stepConfigProblems({ steps }, now).map(p => p.message);
  it("forward needs a recipient and every address needs an @", () => {
    expect(problems([{ id: "f", kind: "forward", label: "Forward" }])).toEqual(['Step "Forward": Add at least one recipient']);
    expect(problems([{ id: "f", kind: "forward", label: "Forward", recipients: [] }]).length).toBe(1);
    expect(problems([{ id: "f", kind: "forward", label: "Forward", recipients: ["a@b.com", "nope"] }])[0]).toMatch(/"nope" is not an email address/);
    expect(problems([{ id: "f", kind: "forward", label: "Forward", recipients: ["a@b.com"] }])).toEqual([]);
  });
  it("send needs its own text or a preceding enabled Draft a reply step", () => {
    expect(problems([{ id: "s", kind: "send", label: "Send" }]).length).toBe(1);
    expect(problems([{ id: "s", kind: "send", label: "Send", detail: "  " }]).length).toBe(1);
    expect(problems([{ id: "s", kind: "send", label: "Send", detail: "Thanks" }])).toEqual([]);
    const draft: BucketStep = { id: "d", kind: "draft_reply", label: "Draft a reply", detail: "Hi" };
    expect(problems([draft, { id: "s", kind: "send", label: "Send" }])).toEqual([]);
    expect(problems([{ id: "s", kind: "send", label: "Send" }, draft]).length).toBe(1);
    expect(problems([{ ...draft, enabled: false }, { id: "s", kind: "send", label: "Send" }]).length).toBe(1);
  });
  it("snooze at a fixed time must lie in the future; the other rules need nothing", () => {
    const snooze = (o: Partial<BucketStep>): BucketStep => ({ id: "z", kind: "snooze", label: "Snooze until", ...o });
    expect(problems([snooze({ snoozeRule: "at", snoozeAt: now - 1 })])).toEqual(['Step "Snooze until": Pick a date and time in the future']);
    expect(problems([snooze({ snoozeRule: "at" })]).length).toBe(1);
    expect(problems([snooze({ snoozeRule: "at", snoozeAt: now + 60_000 })])).toEqual([]);
    expect(problems([snooze({ snoozeRule: "next_week" }), snooze({ id: "z2" }), newStep("snooze")])).toEqual([]);
    expect(problems([snooze({ snoozeRule: "at", snoozeAt: 1, enabled: false })])).toEqual([]);
  });
  it("parses recipients split by commas, semicolons, spaces and new lines", () => {
    expect(parseRecipients("a@x.com, b@x.com;c@x.com\nd@x.com  a@x.com")).toEqual(["a@x.com", "b@x.com", "c@x.com", "d@x.com"]);
    expect(parseRecipients("  ")).toEqual([]);
  });
});

describe("step help text", () => {
  it("describes the six steps for real, with their limits, and no em dashes or Not available yet", () => {
    for (const k of KINDS) {
      const t = `${STEP_INFO[k].what} ${STEP_INFO[k].where} ${STEP_INFO[k].note ?? ""}`;
      expect(t, k).not.toMatch(/Not available yet|Meant to|does nothing|—|connected through Services|already in the conversation/);
    }
    expect(STEP_INFO.send.note).toContain("always waits for your OK");
    expect(STEP_INFO.send.note).toContain("cannot be undone");
    expect(STEP_INFO.forward.note).toContain("always waits for your OK");
    expect(STEP_INFO.snooze.note).toContain("Scout only: the email stays in your Gmail inbox");
    expect(STEP_INFO.read_thread.note).toContain("nothing to undo");
    expect(STEP_INFO.notify.note).toContain("nothing to undo");
    expect(STEP_INFO.match_issue.note).toContain("Undo detaches");
  });
});

describe("step summaries", () => {
  const ex = (evidence: Record<string, unknown>) => ({ state: "executed", evidence });
  it("one line per kind, after the run", () => {
    expect(stepSummary({ kind: "read_thread", args: {} }, ex({ messages: 4 }))).toBe("Read the thread (4 messages)");
    expect(stepSummary({ kind: "read_thread", args: {} }, ex({ messages: 1 }))).toBe("Read the thread (1 message)");
    expect(stepSummary({ kind: "match_issue", args: null }, ex({ title: "Login broken", matched_by: "thread", created: false, count: 3 }))).toBe('Joined issue "Login broken" (3 emails)');
    expect(stepSummary({ kind: "match_issue", args: null }, ex({ title: "Login broken", matched_by: "new", created: true, count: 1 }))).toBe('Opened issue "Login broken"');
    const until = new Date(2030, 0, 15, 9, 0).getTime();
    expect(stepSummary({ kind: "snooze", args: { rule: "tomorrow_morning" } }, ex({ until, rule: "tomorrow_morning" }))).toMatch(/^Snoozed until .*Jan 15.*9:00/);
    expect(stepSummary({ kind: "notify", args: null }, ex({ record: "r1" }))).toBe("Notified you");
    expect(stepSummary({ kind: "send", args: { to: ["a@x.com"], body: "Hi" } }, ex({ message_id: "m" }))).toBe("Replied to a@x.com");
    expect(stepSummary({ kind: "forward", args: { to: ["a@x.com", "b@x.com"] } }, ex({ message_id: "m" }))).toBe("Forwarded to a@x.com, b@x.com");
    expect(stepSummary({ kind: "archive", args: null }, ex({}))).toBeUndefined();
  });
  it("before the run it shows the rule", () => {
    expect(stepSummary({ kind: "snooze", args: { rule: "tomorrow_morning" } })).toBe("Snooze until tomorrow morning");
    expect(stepSummary({ kind: "snooze", args: { rule: "later_today" } })).toBe("Snooze until later today");
    expect(stepSummary({ kind: "snooze", args: { rule: "next_week" } })).toBe("Snooze until next week");
    expect(stepSummary({ kind: "snooze", args: { rule: "at", at: new Date(2030, 0, 15, 9, 0).getTime() } })).toMatch(/^Snooze until .*Jan 15/);
    expect(stepSummary({ kind: "send", args: { to: ["a@x.com"], body: "Hi" } })).toBe("Reply to a@x.com");
    expect(stepSummary({ kind: "forward", args: { to: ["a@x.com"] } })).toBe("Forward to a@x.com");
  });
  it("shows up in the activity step list", () => {
    const st = fixtureState();
    const p = makeProposal({ id: "p1", item_id: "x", state: "executed", actions: [{ step_id: "s1", kind: "snooze", tool: null, support: "internal", account: null, destination: null, args: { rule: "next_week" }, args_hash: "h" } as ActionPreview],
      results: [{ step_id: "s1", claim_id: null, state: "executed", evidence: { until: new Date(2030, 0, 15, 9, 0).getTime(), rule: "next_week" } }] });
    const rows = buildActivity({ proposals: [p], passes: [], buckets: st.buckets.buckets, items: st.items.items, sources: st.items.sources });
    expect(rows[0]!.steps[0]).toMatchObject({ label: "Snooze", summary: expect.stringMatching(/^Snoozed until /) });
  });
});

describe("pending send and forward proposals", () => {
  const act = (kind: string, args: unknown): ActionPreview => ({ step_id: "s1", kind, tool: "Gmail", support: "enforced", account: "me@x.com", destination: "a@x.com", args, args_hash: "h" });
  const card = { stale: false } as never;
  it("extracts the exact recipients, subject and body", () => {
    expect(outgoingMail(act("send", { mode: "reply", to: ["a@x.com", "b@x.com"], subject: "Re: Hi", body: "Thanks" }))).toEqual({ mode: "reply", to: ["a@x.com", "b@x.com"], subject: "Re: Hi", body: "Thanks" });
    expect(outgoingMail(act("send", { to: ["a@x.com"], body: "T" }))!.subject).toBeUndefined();
    expect(outgoingMail(act("archive", {}))).toBeUndefined();
  });
  it("a pending send shows To, the subject, the full body, the undo sentence and the held reason in one block", () => {
    const p = makeProposal({ id: "p1", item_id: "x", state: "pending", held_reason: "Sending always waits for your OK", actions: [act("send", { mode: "reply", to: ["a@x.com", "b@x.com"], subject: "Re: Pricing", body: "Line one\nLine two" })] });
    render(<ProposalCall proposal={p} card={card} />);
    const block = screen.getByTestId("outgoing-s1");
    expect(block.querySelector("[data-testid=outgoing-to]")!.textContent).toBe("a@x.com, b@x.com");
    expect(block.textContent).toContain("Re: Pricing");
    expect(block.querySelector("[data-testid=outgoing-body]")!.textContent).toBe("Line one\nLine two");
    expect(block.textContent).toContain(OUTGOING_UNDO_TEXT);
    expect(OUTGOING_UNDO_TEXT).toBe("A sent email cannot be undone.");
    expect(screen.getAllByTestId("held-reason").length).toBe(1);
    expect(block.querySelector("[data-testid=held-reason]")!.textContent).toBe("Held: Sending always waits for your OK");
  });
  it("without a subject a send shows Re: original subject and a forward Fwd: original subject; a forward says who it forwards to", () => {
    const p = makeProposal({ id: "p2", item_id: "x", state: "pending", actions: [act("forward", { mode: "forward", to: ["boss@x.com"], body: "FYI" })] });
    render(<ProposalCall proposal={p} card={card} />);
    const block = screen.getByTestId("outgoing-s1");
    expect(block.textContent).toContain("Forwards this email to:");
    expect(block.textContent).toContain("boss@x.com");
    expect(block.textContent).toContain("Fwd: original subject");
    expect(block.textContent).not.toContain("Re: original subject");
    expect(block.textContent).toContain("FYI");
  });
});

describe("saved buckets keep the new step fields", () => {
  it("snoozeRule, snoozeAt and recipients survive parsing; a bad rule is rejected loudly", () => {
    const step = { id: "s", kind: "forward", label: "Forward", recipients: ["a@b.com"] };
    const snooze = { id: "z", kind: "snooze", label: "Snooze until", snoozeRule: "at", snoozeAt: 1900000000000 };
    const bucket = { id: "b", name: "N", code: "NN", enabled: true, priority: 0, trigger: "new_message", conditions: { match: "all", rules: [] }, steps: [step, snooze] };
    const out = parseBucketsFile(JSON.stringify({ version: 2, buckets: [bucket], rulesLearned: [] }));
    expect(out.buckets[0]!.steps).toEqual([step, snooze]);
    const bad = { ...bucket, steps: [{ ...snooze, snoozeRule: "whenever" }] };
    expect(() => parseBucketsFile(JSON.stringify({ version: 2, buckets: [bad], rulesLearned: [] }))).toThrow(/snoozeRule/);
  });
});
