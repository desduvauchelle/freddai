import { describe, expect, it } from "vitest";
import { diffCompletions, expireCompletions } from "./useCompletionPing";

const snap = (rows: { id: string; status: string }[]) => new Map(rows.map(r => [r.id, r.status]));

describe("diffCompletions", () => {
  it("never pings on the first snapshot", () => expect(diffCompletions(null, [{ id: "a", status: "done" }])).toEqual([]));
  it("pings running/starting -> done", () => expect(diffCompletions(snap([{ id: "a", status: "running" }, { id: "b", status: "starting" }]), [{ id: "a", status: "done" }, { id: "b", status: "done" }])).toEqual(["a", "b"]));
  it("does not ping done -> done or running -> failed", () => expect(diffCompletions(snap([{ id: "a", status: "done" }, { id: "b", status: "running" }]), [{ id: "a", status: "done" }, { id: "b", status: "failed" }])).toEqual([]));
  it("does not ping threads that were not previously seen", () => expect(diffCompletions(snap([{ id: "a", status: "running" }]), [{ id: "z", status: "done" }])).toEqual([]));
});

describe("expireCompletions", () => {
  it("drops entries after 2.5s and keeps fresh ones", () => {
    const m = new Map([["old", 0], ["new", 2000]]);
    expect([...expireCompletions(m, 2600)]).toEqual([["new", 2000]]);
    expect(expireCompletions(m, 100)).toBe(m);
  });
});
