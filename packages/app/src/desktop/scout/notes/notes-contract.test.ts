import { describe, expect, it } from "vitest";
import fixture from "./fixtures/host-note.json";
import { toNote, toNoteWithHistory, type RawNote } from "./notes-api";

// fixtures/host-note.json is also asserted against the Rust serializer (crates/core/src/scout_notes.rs
// `scout_notes_wire_shape_matches_the_frontend_fixture`), so the mapper cannot drift from the host shape.
describe("notes-api host contract", () => {
  it("maps the host's camelCase Note", () => {
    expect(toNote(fixture as RawNote)).toEqual({
      id: "note-bkt-1-s-1", title: "Newsletters", bucketId: "bkt-1", stepId: "s-1", workspaceId: "ws-1",
      markdown: "- 2026-11-20 · a fact", updatedAt: 1795197343023, updatedBy: "pr-2", readAt: 1795197343023,
    });
  });
  it("maps the optional threadId (absent or null leaves it out)", () => {
    expect(toNote({ ...(fixture as RawNote), threadId: "thr-7" }).threadId).toBe("thr-7");
    expect("threadId" in toNote({ ...(fixture as RawNote), threadId: null })).toBe(false);
    expect("threadId" in toNote(fixture as RawNote)).toBe(false);
  });
  it("maps history entries", () => {
    expect(toNoteWithHistory(fixture as RawNote).history).toEqual([{ at: 1795197000000, markdown: "- older", proposalId: "pr-1" }]);
  });
});
