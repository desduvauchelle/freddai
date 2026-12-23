import { describe, expect, it } from "vitest";
import { formatProposalResult } from "./proposalResult";

it("turns a started-thread payload into a human line", () => {
  expect(formatProposalResult('{"thread":"cb3cb075-309e-4054-8c4a-08463112d8dc"}')).toBe("Started");
});
it("keeps plain text and defaults empty results", () => {
  expect(formatProposalResult("Scheduled for 9am")).toBe("Scheduled for 9am");
  expect(formatProposalResult(null)).toBe("Approved.");
});
it("never dumps raw JSON", () => {
  expect(formatProposalResult('{"message":"Saved it"}')).toBe("Saved it");
  expect(formatProposalResult('{"status":"queued","count":3,"id":"x"}')).toBe("status: queued · count: 3");
  expect(formatProposalResult('{"nested":{"a":1}}')).toBe("Done.");
  expect(formatProposalResult("[1,2]")).toBe("Done (2 items).");
  expect(formatProposalResult("{broken")).toBe("Done.");
});

const T = "249f87f2-da4e-4ed4-b9d4-4051ff45efe6", P = "cd3cbf94-0902-419f-baf7-94a75d7f7b6f";
const started = `{"thread":"${T}","link":"freddai://thread/${T}","title":"READ-ONLY investigation. Change nothing: no edits, no...","project":"${P}","delivered":"started","watching":true,"status":"starting","note":"The thread was not running, so interrupt behaved like queue."}`;
const queued = `{"thread":"${T}","link":"freddai://thread/${T}","title":"Freddai computer-use pointer design","project":"${P}","delivered":"queued","watching":true,"status":"running"}`;
const startTask = '{"thread":"cb3cb075-309e-4054-8c4a-08463112d8dc"}';
const schedule = `{"ok":true,"schedule":"${T}","action":"run"}`;
const interrupted = `{"thread":"${T}","link":"freddai://thread/${T}","title":"Landing page","project":"${P}","delivered":"interrupted","watching":true,"status":"running"}`;

describe("formatProposalResult real results", () => {
  it("send message: started", () => {
    expect(formatProposalResult(started)).toBe('Message delivered to "READ-ONLY investigation. Change nothing: no edits, no". The thread was idle, so it was started.');
  });
  it("send message: queued, interrupted, paused, unknown, no title", () => {
    expect(formatProposalResult(queued)).toBe('Message queued for "Freddai computer-use pointer design". It will be read when the current work finishes.');
    expect(formatProposalResult(interrupted)).toBe('Message delivered to "Landing page" now, into its current work.');
    expect(formatProposalResult('{"title":"X","delivered":"queued","note":"The thread\'s queue is paused (it was stopped)."}')).toBe('Message queued for "X". Its queue is paused, so it waits until you resume it.');
    expect(formatProposalResult('{"title":"X","delivered":"weird"}')).toBe('Message sent to "X".');
    expect(formatProposalResult('{"delivered":"started"}')).toBe("Message delivered to the thread. The thread was idle, so it was started.");
  });
  it("start task and schedule action", () => {
    expect(formatProposalResult(startTask)).toBe("Started");
    expect(formatProposalResult(schedule)).toBe("action: run");
  });
  it.each([started, queued, interrupted, startTask, schedule, '{"thread":"x","link":"freddai://thread/y"}', '{"url":"https://a.b/c","status":"ok"}', "{broken"])("never leaks JSON, ids or links: %s", raw => {
    const out = formatProposalResult(raw);
    expect(out).not.toMatch(/^[{[]/);
    expect(out).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(out).not.toContain("://");
    expect(out.length).toBeGreaterThan(0);
  });
});
