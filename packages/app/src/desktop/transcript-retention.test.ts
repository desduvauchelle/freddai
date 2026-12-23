import { describe, expect, it } from "vitest";
import type { Session } from "@freddai/shared/agent/types";
import { createTranscriptRetention, type RetainedSession } from "./transcript-retention";

const msg = (id: string) => ({ id, role: "assistant", text: id }) as unknown as Session["messages"][number];
const loaded = (id: string, n: number, prefix = id): Session => ({ id, transcriptLoaded: true, messages: Array.from({ length: n }, (_, i) => msg(`${prefix}-${i}`)), summary: { message_count: n } }) as unknown as Session;
const stripped = (id: string, n = 3): Session => ({ id, transcriptLoaded: false, messages: [], summary: { message_count: n } }) as unknown as Session;
const ids = (s: Session) => s.messages.map(m => m.id);

describe("transcript retention", () => {
  it("keeps a held transcript on a stripped thread and marks it stale", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 3)], ["a"]);
    const [a] = r.overlay([stripped("a")]) as RetainedSession[];
    expect(ids(a)).toEqual(["a-0", "a-1", "a-2"]);
    expect(a.transcriptStale).toBe(true);
    expect(a.transcriptLoaded).toBe(false); // the raw flag is untouched: only the client flag says "last known"
  });

  it("leaves threads with nothing held, and threads the host loaded, exactly as they are", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 3)], []);
    const none = stripped("zzz"), fresh = loaded("a", 5, "new");
    const out = r.overlay([none, fresh]);
    expect(out[0]).toBe(none);
    expect(out[1]).toBe(fresh); // never overwrites a fresher host transcript
    expect(out[1] as RetainedSession).not.toHaveProperty("transcriptStale");
  });

  it("the host's loaded transcript replaces the held one wholesale (no duplicates, deleted messages stay deleted)", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 3)], ["a"]);
    const hostVersion = { ...loaded("a", 0), messages: [msg("a-1"), msg("a-new")], summary: { message_count: 2 } } as unknown as Session;
    r.record([hostVersion], ["a"]);
    const [a] = r.overlay([stripped("a")]);
    expect(ids(a)).toEqual(["a-1", "a-new"]);
    expect(r.messageCount).toBe(2);
  });

  it("the stale flag clears once the host sends the thread loaded", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 2)], ["a"]);
    expect((r.overlay([stripped("a")])[0] as RetainedSession).transcriptStale).toBe(true);
    const fresh = loaded("a", 4, "fresh");
    r.record([fresh], ["a"]);
    expect((r.overlay([fresh])[0] as RetainedSession).transcriptStale).toBeUndefined();
  });

  it("an empty loaded transcript is authoritative: nothing is resurrected", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 3)], ["a"]);
    r.record([loaded("a", 0)], ["a"]);
    expect(r.has("a")).toBe(false);
    const s = stripped("a");
    expect(r.overlay([s])[0]).toBe(s);
  });

  it("drops threads that are gone from the snapshot, or soft-deleted", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 2), loaded("b", 2)], []);
    r.record([loaded("b", 2)], []);
    expect(r.ids()).toEqual(["b"]);
    r.record([{ ...loaded("b", 2), deleted_at: 5 } as Session], []);
    expect(r.size).toBe(0);
    expect(r.messageCount).toBe(0);
  });

  it("evicts least recently viewed first once over 30 threads, never an open one", () => {
    const r = createTranscriptRetention();
    const all = Array.from({ length: 30 }, (_, i) => loaded(`t${i}`, 1));
    r.record(all, []);
    expect(r.size).toBe(30);
    r.record([...all, loaded("t30", 1)], ["t0"]); // t0 is open: protected although it is the oldest
    expect(r.size).toBe(30);
    expect(r.has("t0")).toBe(true);
    expect(r.has("t1")).toBe(false); // the oldest unprotected one went
    expect(r.has("t30")).toBe(true);
  });

  it("viewing a thread (touch) makes it the most recent", () => {
    const r = createTranscriptRetention({ maxThreads: 3 });
    const [a, b, c] = [loaded("a", 1), loaded("b", 1), loaded("c", 1)];
    r.record([a, b, c], []);
    r.touch("a");
    r.record([a, b, c, loaded("d", 1)], []);
    expect(r.ids().sort()).toEqual(["a", "c", "d"]);
  });

  it("is bounded by total messages too (20,000 by default)", () => {
    const r = createTranscriptRetention();
    r.record([loaded("big1", 9000), loaded("big2", 9000), loaded("big3", 9000)], []);
    expect(r.messageCount).toBeLessThanOrEqual(20_000);
    expect(r.has("big1")).toBe(false);
    expect(r.has("big3")).toBe(true);
  });

  it("open threads survive both bounds", () => {
    const r = createTranscriptRetention({ maxThreads: 1, maxMessages: 5 });
    r.record([loaded("a", 4), loaded("b", 4)], ["a", "b"]);
    expect(r.ids().sort()).toEqual(["a", "b"]);
  });

  it("overlay is reference-stable for the same input, so identical snapshots cause no re-render", () => {
    const r = createTranscriptRetention();
    r.record([loaded("a", 2)], []);
    const s = stripped("a");
    expect(r.overlay([s])[0]).toBe(r.overlay([s])[0]);
    const list = [loaded("x", 1)];
    expect(r.overlay(list)).toBe(list);
  });
});
