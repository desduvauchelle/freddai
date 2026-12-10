import { describe, expect, it } from "vitest";
import { makeProposal } from "../fixture-proposals";
import type { PropState } from "../auto-api";
import { bucketReadiness, decisionOf } from "./readiness";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const mk = (n: number, state: PropState, over: { decided_by?: string | null; ago?: number } = {}) =>
  makeProposal({ id: `p${n}`, item_id: `i${n}`, state, decided_by: over.decided_by === undefined ? "user" : over.decided_by, decided_at: NOW - (over.ago ?? DAY), created_at: NOW - 2 * DAY });
const items = (n: number, c?: number) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, confidence: c }));

describe("bucketReadiness", () => {
  it("counts approved vs rejected and averages the matching items' confidence", () => {
    const ps = [...Array.from({ length: 18 }, (_, i) => mk(i, "executed")), mk(18, "rejected"), mk(19, "rejected")];
    const r = bucketReadiness(ps, items(20, 0.88), NOW);
    expect([r.approved, r.decided, r.rate]).toEqual([18, 20, 0.9]);
    expect(r.text).toBe("You approved 18 of 20 (90%) · average confidence 88%");
    expect(r.ready).toBe(true);
  });
  it("is not ready under 10 decisions even at 100%", () => {
    const r = bucketReadiness(Array.from({ length: 9 }, (_, i) => mk(i, "executed")), [], NOW);
    expect(r.ready).toBe(false);
    expect(r.text).toBe("You approved 9 of 9 (100%)");
  });
  it("is not ready under 90%", () => {
    const ps = [...Array.from({ length: 17 }, (_, i) => mk(i, "executed")), mk(17, "rejected"), mk(18, "rejected"), mk(19, "rejected")];
    expect(bucketReadiness(ps, [], NOW).ready).toBe(false);
  });
  it("skips pending, stale, undecided automatic runs, manual runs and decisions older than 30 days", () => {
    const ps = [mk(1, "pending", { decided_by: null }), mk(2, "stale", { decided_by: null }), mk(3, "executed", { decided_by: null }), mk(4, "executed", { ago: 31 * DAY }),
      { ...mk(5, "executed"), manual: true }, mk(6, "executed")];
    const r = bucketReadiness(ps, [], NOW);
    expect([r.decided, r.approved]).toEqual([1, 1]);
  });
  it("counts a failed run the user approved, and rejected as a rejection", () => {
    expect(decisionOf({ state: "failed", decided_by: "user" })).toBe("approved");
    expect(decisionOf({ state: "failed", decided_by: null })).toBeUndefined();
    expect(decisionOf({ state: "rejected", decided_by: null })).toBe("rejected");
  });
  it("a partial run is not counted as approved", () => {
    expect(decisionOf({ state: "partial", decided_by: "user" })).toBeUndefined();
    const r = bucketReadiness(Array.from({ length: 10 }, (_, i) => mk(i, "partial")), [], NOW);
    expect([r.approved, r.decided, r.ready]).toEqual([0, 0, false]);
  });
  it("asks for at least 10 when nothing is decided and omits missing confidence", () => {
    expect(bucketReadiness([], [], NOW).text).toBe("Approve at least 10 to see if it's ready");
    expect(bucketReadiness([mk(1, "executed")], items(2), NOW).text).toBe("You approved 1 of 1 (100%)");
  });
});
