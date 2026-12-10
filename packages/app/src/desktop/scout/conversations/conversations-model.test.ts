import { describe, expect, it } from "vitest";
import { conversationRows, conversationStatus, type ConversationSession } from "./conversations-model";

const s = (id: string, over: Partial<ConversationSession> = {}): ConversationSession => ({ id, title: id, project: "p1", status: "done", updated: 1, origin: { kind: "scout_run" }, ...over });

describe("conversationRows", () => {
  it("keeps only Scout run/skill threads, drops deleted, sorts newest first", () => {
    const rows = conversationRows([
      s("old", { updated: 1 }), s("new", { updated: 9, origin: { kind: "scout_skill" } }),
      s("user", { origin: null }), s("cmd", { origin: { kind: "commander" } }), s("gone", { deleted_at: 5 }),
      s("mid", { updated: 5 }),
    ]);
    expect(rows.map(r => r.id)).toEqual(["new", "mid", "old"]);
    expect(rows[0]).toMatchObject({ kind: "scout_skill", kindLabel: "Skill" });
    expect(rows[1]).toMatchObject({ kindLabel: "Run" });
  });
  it("breaks ties by id and tolerates no sessions", () => {
    expect(conversationRows([s("b"), s("a")]).map(r => r.id)).toEqual(["a", "b"]);
    expect(conversationRows(undefined)).toEqual([]);
  });
  it("falls back to a title for untitled threads", () => {
    expect(conversationRows([s("x", { title: "  " })])[0]!.title).toBe("Untitled thread");
  });
});

describe("conversationStatus", () => {
  it("shows a pending request as waiting unless the thread already finished", () => {
    expect(conversationStatus({ status: "running", pending: { id: "r" } })).toBe("waiting");
    expect(conversationStatus({ status: "done", pending: null })).toBe("done");
    expect(conversationStatus({ status: "failed", pending: { id: "r" } })).toBe("failed");
    expect(conversationStatus({ status: "running" })).toBe("running");
  });
});
