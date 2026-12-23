import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retriesScheduled, UnsubscribeStatus, unsubscribeStatusText } from "./UnsubscribeStatus";
import { InflowSummary } from "./InflowSummary";
import { NOW, testCheck, testState } from "./test-state";
import { makeProposal } from "../fixture-proposals";
import type { MutedSender } from "../auto-api";
import { outcomeSummary } from "../proposals/proposals-model";
import { resultOutcome, unsubscribeKindText, unsubscribeNote } from "../rules/run-log-model";

afterEach(cleanup);
const m = (sender: string, kind = "http_400"): MutedSender => ({ sender, account: "you@x", bucket_id: "b-news", reason: "HTTP 400", kind, created_at: NOW });
const apiOf = (list: MutedSender[]) => {
  let cur = list;
  return { mutedSenders: vi.fn(async () => cur), unmuteSender: vi.fn(async (a: { sender: string }) => { cur = cur.filter(x => x.sender !== a.sender); return cur; }) };
};
const soft = (outcome: string, extra: Record<string, unknown> = {}) => ({ step_id: "s1", claim_id: null, state: "skipped", error: "Unsubscribe unavailable", evidence: { unsubscribe: { outcome, reason: "HTTP 400 raw", ...extra } } });
const acts = [{ step_id: "s1", kind: "unsubscribe" }, { step_id: "s2", kind: "archive" }] as never;

describe("unsubscribe soft outcomes in text", () => {
  it("reads calmly and keeps the raw reason out of the headline", () => {
    const results = [soft("unavailable", { muted: true }), { step_id: "s2", claim_id: "c", state: "executed" }];
    expect(outcomeSummary({ actions: acts, results })).toBe("Archived · Unsubscribe not available · future mail from this sender is archived automatically");
    expect(unsubscribeNote(results[0])?.reason).toBe("HTTP 400 raw");
    expect(outcomeSummary({ actions: acts, results: [soft("unavailable"), results[1]] })).toBe("Archived · Unsubscribe not available");
  });
  it("retry_scheduled says so, with the time when a clock is given", () => {
    const r = soft("retry_scheduled", { next_retry_at: NOW + 2 * 3_600_000 });
    expect(unsubscribeNote(r)?.text).toBe("Unsubscribe will be retried automatically");
    expect(unsubscribeNote(r, NOW)?.text).toBe("Unsubscribe will be retried automatically in 2 h");
  });
  it("missing evidence never crashes and the old soft outcome is unchanged", () => {
    expect(unsubscribeNote({ state: "skipped" })).toBeUndefined();
    expect(unsubscribeNote({ state: "skipped", evidence: { unsubscribe: "weird" } })).toBeUndefined();
    expect(outcomeSummary({ actions: acts, results: [{ step_id: "s1", claim_id: null, state: "skipped", error: "No unsubscribe link — archived only" }, { step_id: "s2", claim_id: "c", state: "executed" }] })).toBe("No unsubscribe link — archived only · Archived");
  });
  it("the waiting-for-owner step is a calm running note, not a failure", () => {
    const o = resultOutcome({ step_id: "s1", claim_id: null, state: "running", evidence: { waiting_for: "owner", thread: "t1" } }, "use_skill", null);
    expect(o).toMatchObject({ state: "running", note: "Waiting for you in the thread", soft: true });
  });
  it("maps kinds to plain language", () => {
    expect([unsubscribeKindText("http_400"), unsubscribeKindText("http_500"), unsubscribeKindText("network"), unsubscribeKindText("no_form"), unsubscribeKindText("provider_hid_url"), unsubscribeKindText("zzz"), unsubscribeKindText(undefined)]).toEqual([
      "the unsubscribe page rejected the request", "the unsubscribe page kept failing", "the unsubscribe page kept failing", "the unsubscribe page needs a manual step", "the mail provider hid the unsubscribe link", "no working unsubscribe route", "no working unsubscribe route"]);
  });
  it("status text", () => {
    expect(unsubscribeStatusText(3, 0)).toBe("3 senders could not be unsubscribed, their mail is now archived automatically");
    expect(unsubscribeStatusText(0, 1)).toBe("1 unsubscribe will be retried automatically");
  });
});

describe("UnsubscribeStatus", () => {
  it("shows one neutral line, expands to senders, and Stop auto-archiving unmutes and refreshes", async () => {
    const api = apiOf([m("emails@songkick.com"), m("news@x.com", "no_form")]);
    render(<UnsubscribeStatus api={api} retries={0} />);
    const line = await screen.findByRole("button", { name: /2 senders could not be unsubscribed/ });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(line);
    expect(screen.getByText("the unsubscribe page rejected the request")).toBeTruthy();
    expect(screen.getByText("the unsubscribe page needs a manual step")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop auto-archiving emails@songkick.com" }));
    await waitFor(() => expect(screen.queryByText("emails@songkick.com")).toBeNull());
    expect(api.unmuteSender).toHaveBeenCalledWith({ sender: "emails@songkick.com", account: "you@x", bucket_id: "b-news" });
    expect(screen.getByRole("button", { name: /1 sender could not be unsubscribed/ })).toBeTruthy();
  });
  it("a host without the method logs once and shows nothing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = { mutedSenders: vi.fn(async () => { throw new Error("unknown command scout_auto_muted_senders"); }), unmuteSender: vi.fn() };
    const { container } = render(<UnsubscribeStatus api={api} retries={0} />);
    await waitFor(() => expect(api.mutedSenders).toHaveBeenCalled());
    expect(container.textContent).toBe("");
    expect(err.mock.calls.filter(c => c[0] === "scout.muted_senders_unavailable")).toHaveLength(1);
    err.mockRestore();
  });
  it("counts today's retry_scheduled proposals and shows them in the Inflow summary", async () => {
    const p = makeProposal({ id: "r1", item_id: "i1", state: "executed", decided_at: NOW - 60_000, actions: acts, results: [soft("retry_scheduled", { next_retry_at: NOW + 1000 }), { step_id: "s2", claim_id: "c", state: "executed" }] });
    expect(retriesScheduled([p], NOW - 3_600_000)).toBe(1);
    render(<InflowSummary state={{ ...testState, sample: false }} now={NOW} check={testCheck} proposals={[p]} mutedApi={apiOf([])} />);
    expect(await screen.findByText("1 unsubscribe will be retried automatically")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
